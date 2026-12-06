/**
 * Unified Dual-Channel Muse Browser Router.
 *
 * Automatically picks the strongest available browser engine:
 *  - Channel A (Preferred — Muse Chrome MV3 Extension):
 *      Connects over local authenticated WebSocket to the user's real Chrome
 *      browser (`extension/`). Reuses all existing logins/cookies, sandboxes AI
 *      tabs inside a dedicated `DSH Agent` Tab Group, and executes background
 *      CDP commands (`chrome.debugger`) without stealing mouse/keyboard focus.
 *  - Channel B (Fallback / Isolated — Persistent Playwright Session):
 *      Maintains a long-lived local Chromium session with persistent profile
 *      (or external `--cdp`), preserving multi-step SPA state across calls.
 *
 * Also bridges operator actions from the Chrome extension side panel back into
 * Sentinel (Pause/Resume, Approve/Deny L2 prompts, Handoff Resume).
 *
 * @module dsh-win-tools/lib/browser/manager
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { ExtensionBridge } from './ws-server.js'
import { PlaywrightSession } from './playwright-session.js'
import { buildResolveRefExpression, buildSelectOptionExpression, buildSnapshotExpression } from './snapshot-script.js'
import { checkBlockedUrl, clearHandoff, guardAction, redactSensitiveTree, setUiApprovalHandler, submitApprovalDecision } from '../sentinel.js'
import { drawMarksOnRgba, encodePng } from '../cua/screen.js'

export class BrowserManager {
  constructor(opts = {}) {
    this.homeDir = opts.homeDir
    this.shotDir = opts.shotDir || join(this.homeDir, 'win-tools', 'shots')
    this.isPaused = typeof opts.isPaused === 'function' ? opts.isPaused : () => false
    this.setPaused = typeof opts.setPaused === 'function' ? opts.setPaused : () => {}
    this.markActive = typeof opts.markActive === 'function' ? opts.markActive : () => {}
    this.log = typeof opts.log === 'function' ? opts.log : () => {}

    this.bridge = new ExtensionBridge({
      homeDir: this.homeDir,
      log: this.log,
      onEvent: (event, data) => this._handleExtensionEvent(event, data),
    })
    this.pw = new PlaywrightSession({ homeDir: this.homeDir, log: this.log })
    this.bridgeStarted = false
  }

  async ensureBridge() {
    if (!this.bridgeStarted) {
      this.bridgeStarted = true
      await this.bridge.start().catch((e) => {
        this.bridgeStarted = false
        this.log({ tool: 'browser-bridge', error: String(e?.message || e) })
      })
      setUiApprovalHandler((req) => {
        this.bridge.notify('approval_request', {
          id: req.id,
          title: req.title,
          summary: req.summary,
          detail: req.detail,
        })
      })
    }
    return this.bridge.status()
  }

  _handleExtensionEvent(event, data) {
    this.log({ tool: 'browser-ext-event', event, data: data || null })
    if (event === 'take_control' || event === 'pause') {
      this.setPaused(true)
    } else if (event === 'resume') {
      this.setPaused(false)
      clearHandoff()
    } else if (event === 'approval_decision' && data && data.id) {
      submitApprovalDecision(data.id, data.decision || 'deny', 'chrome-extension')
    } else if (event === 'handoff_complete') {
      clearHandoff()
    }
  }

  _pickChannel(requested = 'auto') {
    const req = String(requested || 'auto').toLowerCase()
    if (req === 'extension') return 'extension'
    if (req === 'playwright') return 'playwright'
    return this.bridge.isConnected() ? 'extension' : 'playwright'
  }

  async status() {
    const bridge = await this.ensureBridge()
    return {
      ok: true,
      activeChannel: this._pickChannel('auto'),
      extension: bridge,
      playwright: { open: this.pw.isOpen(), mode: this.pw.mode, tabs: this.pw.tabs.size, activeTabId: this.pw.activeTabId },
    }
  }

  // ---------------------------------------------------------------- tabs / session

  async tabsOp(args = {}) {
    await this.ensureBridge()
    const action = String(args.action || 'list').toLowerCase()
    if (action === 'status') return this.status()
    if (action === 'rotate_token') return this.bridge.rotateToken()

    const channel = this._pickChannel(args.channel)
    if (action !== 'list' && action !== 'status' && action !== 'take_control' && action !== 'resume_control' && this.isPaused()) {
      return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause active' }
    }

    if (channel === 'extension') {
      if (action === 'open' && args.url) {
        const b = checkBlockedUrl(args.url)
        if (b.blocked) return { ok: false, code: 'BLOCKED_URL', message: b.reason, url: args.url }
      }
      if (action === 'take_control') {
        const r = await this.bridge.call('tabs.releaseAll', {})
        this.setPaused(true)
        return { ok: true, channel: 'extension', paused: true, released: r }
      }
      if (action === 'resume_control') {
        this.setPaused(false)
        clearHandoff()
        return { ok: true, channel: 'extension', paused: false }
      }
      const methodMap = {
        list: 'tabs.list',
        open: 'tabs.open',
        switch: 'tabs.switch',
        close: 'tabs.close',
        adopt_active: 'tabs.adoptActive',
        release: 'tabs.release',
      }
      const method = methodMap[action]
      if (!method) return { ok: false, code: 'BAD_ACTION', message: `unsupported tabs action: ${action}` }
      if (action !== 'list') this.markActive(`browser:${action}`)
      const res = await this.bridge.call(method, { tabId: args.tabId, url: args.url, active: args.active })
      // Auto-attach compact @bRef snapshot on open/adopt_active to save a full LLM round-trip!
      if (res && res.ok && (action === 'open' || action === 'adopt_active') && args.returnSnapshot !== false && res.url && res.url !== 'about:blank') {
        const snap = await this.snapshot({ channel: 'extension', tabId: res.tabId, maxItems: 80, maxTextChars: 1600, includeText: true })
        if (snap && snap.ok) {
          return {
            ...res,
            count: snap.count,
            elements: snap.elements,
            textPreview: snap.textPreview,
          }
        }
      }
      return res
    }

    // Playwright persistent session
    if (action === 'list') return this.pw.listTabs(args)
    if (action === 'open') {
      const res = await this.pw.openTab(args)
      if (res && res.ok && args.returnSnapshot !== false && res.url && res.url !== 'about:blank') {
        const snap = await this.snapshot({ channel: 'playwright', tabId: res.tabId, maxItems: 80, maxTextChars: 1600, includeText: true })
        if (snap && snap.ok) return { ...res, count: snap.count, elements: snap.elements, textPreview: snap.textPreview }
      }
      return res
    }
    if (action === 'switch') return this.pw.switchTab(args)
    if (action === 'close') return this.pw.closeTab(args)
    if (action === 'close_session') return this.pw.close()
    if (action === 'take_control') {
      this.setPaused(true)
      return { ok: true, channel: 'playwright', paused: true }
    }
    if (action === 'resume_control') {
      this.setPaused(false)
      clearHandoff()
      return { ok: true, channel: 'playwright', paused: false }
    }
    return { ok: false, code: 'BAD_ACTION', message: `unsupported tabs action for playwright channel: ${action}` }
  }

  // ---------------------------------------------------------------- snapshot & screenshot

  _savePngBuffer(buf, elements, annotate, prefix = 'browser') {
    mkdirSync(this.shotDir, { recursive: true })
    let finalBuf = buf
    let marks = null
    if (annotate && Array.isArray(elements) && elements.length > 0) {
      try {
        const parsed = PNG.sync.read(buf)
        const boxes = elements.slice(0, 80).map((el, idx) => ({
          id: idx + 1,
          ref: el.ref,
          role: el.role,
          name: el.name,
          x: el.rect[0],
          y: el.rect[1],
          w: el.rect[2],
          h: el.rect[3],
          center: el.center,
        }))
        const drawn = drawMarksOnRgba(parsed.data, parsed.width, parsed.height, boxes)
        finalBuf = encodePng(drawn, parsed.width, parsed.height)
        marks = boxes.map((b) => ({ id: b.id, ref: b.ref, role: b.role, name: b.name, center: b.center }))
      } catch {}
    }
    const out = join(this.shotDir, `${prefix}-${Date.now()}.png`)
    writeFileSync(out, finalBuf)
    return { path: out, bytes: finalBuf.length, marks }
  }

  async snapshot(args = {}) {
    await this.ensureBridge()
    this.markActive('browser:observe')
    const channel = this._pickChannel(args.channel)
    const maxItems = Number(args.maxItems ?? 80)
    const includeText = args.includeText !== false
    const maxTextChars = Number(args.maxTextChars ?? 1600)
    const wantShot = Boolean(args.screenshot || args.annotate)

    if (channel === 'extension') {
      const expr = buildSnapshotExpression({ maxItems, includeText, maxTextChars })
      const res = await this.bridge.call('page.snapshot', {
        tabId: args.tabId,
        expression: expr,
        screenshot: wantShot,
      })
      if (!res || !res.ok) return res || { ok: false, code: 'SNAPSHOT_FAILED' }
      const redacted = redactSensitiveTree(res)
      let shotInfo = null
      if (redacted.screenshotBase64) {
        const buf = Buffer.from(redacted.screenshotBase64, 'base64')
        delete redacted.screenshotBase64
        shotInfo = this._savePngBuffer(buf, redacted.elements, Boolean(args.annotate), 'muse')
      }
      return {
        ...redacted,
        channel: 'extension',
        ...(shotInfo ? { path: shotInfo.path, bytes: shotInfo.bytes, ...(shotInfo.marks ? { marks: shotInfo.marks } : {}) } : {}),
      }
    }

    const snap = await this.pw.snapshot({ ...args, maxItems, includeText, maxTextChars })
    if (!snap.ok) return snap
    let shotInfo = null
    if (wantShot) {
      const s = await this.pw.screenshotBuffer({ tabId: snap.tabId, fullPage: Boolean(args.fullPage) })
      if (s.ok && s.png) {
        shotInfo = this._savePngBuffer(s.png, snap.elements, Boolean(args.annotate), 'browser')
      }
    }
    return {
      ...snap,
      ...(shotInfo ? { path: shotInfo.path, bytes: shotInfo.bytes, ...(shotInfo.marks ? { marks: shotInfo.marks } : {}) } : {}),
    }
  }

  // ---------------------------------------------------------------- act (batch + single + auto-observe)

  async act(args = {}) {
    await this.ensureBridge()
    if (this.isPaused()) return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause active' }

    const channel = this._pickChannel(args.channel)
    const steps = Array.isArray(args.actions) && args.actions.length > 0 ? args.actions : [args]
    if (steps.length > 20) return { ok: false, code: 'TOO_MANY_ACTIONS', message: 'maximum 20 browser actions per call' }

    const guardFn = (ctx) => guardAction({
      ...ctx,
      onTakeControl: (on) => this.setPaused(on),
      log: this.log,
    })

    const results = []
    let tabId = args.tabId

    for (let i = 0; i < steps.length; i += 1) {
      if (this.isPaused()) return { ok: false, code: 'PAUSED_BY_USER', step: i, results, message: 'paused mid-batch' }
      const step = steps[i] || {}
      const action = String(step.action || step.type || '').toLowerCase().replace(/_/g, '-')
      this.markActive(`browser:${action}`)

      if (action === 'navigate' || action === 'goto' || action === 'back' || action === 'forward' || action === 'reload') {
        const navAction = action === 'navigate' ? 'goto' : action
        if (step.url) {
          const b = checkBlockedUrl(step.url)
          if (b.blocked) return { ok: false, code: 'BLOCKED_URL', step: i, results, message: b.reason, url: step.url }
        }
        const r = channel === 'extension'
          ? await this.bridge.call('page.navigate', { tabId, action: navAction, url: step.url, waitMs: step.waitMs })
          : await this.pw.navigate({ tabId, action: navAction, url: step.url, waitMs: step.waitMs, cdp: args.cdp, profile: args.profile, headful: args.headful })
        if (!r || !r.ok) return { ...(r || { ok: false }), step: i, results }
        tabId = r.tabId ?? tabId
        results.push({ step: i, action: navAction, ok: true, url: r.url, title: r.title })
        continue
      }

      if (action === 'wait' && (step.selector || step.text || step.urlContains || step.networkIdle)) {
        const r = channel === 'extension'
          ? await this.bridge.call('page.wait', { tabId, selector: step.selector, text: step.text, urlContains: step.urlContains, timeoutMs: step.timeoutMs })
          : await this.pw.wait({ tabId, selector: step.selector, text: step.text, urlContains: step.urlContains, networkIdle: step.networkIdle, timeoutMs: step.timeoutMs })
        if (!r || !r.ok) return { ...(r || { ok: false }), step: i, results }
        results.push({ step: i, action: 'wait', ok: true, elapsedMs: r.elapsedMs })
        continue
      }

      if (channel === 'extension') {
        // Resolve ref first so we can run Sentinel L2 guard on the actual label + page URL/title
        let resolved = null
        if (step.ref) {
          const rr = await this.bridge.call('page.eval', { tabId, expression: buildResolveRefExpression(step.ref) })
          if (!rr || !rr.ok) return { ...(rr || { ok: false, code: 'STALE_REF' }), step: i, results }
          resolved = rr.value
          if (!resolved || !resolved.ok) return { ...(resolved || { ok: false, code: 'STALE_REF' }), step: i, results }
        }

        const meta = await this.bridge.call('tabs.info', { tabId })
        const denied = await guardFn({
          action: `browser ${action}`,
          url: meta?.url,
          windowTitle: meta?.title,
          texts: [meta?.title, meta?.url, resolved?.label, step.text].filter(Boolean),
        })
        if (denied) return { ...denied, step: i, results }

        let r
        if (action === 'select' && step.ref) {
          r = await this.bridge.call('page.eval', { tabId, expression: buildSelectOptionExpression(step.ref, step.value ?? step.text) })
          if (r && r.ok && r.value) r = r.value
        } else {
          r = await this.bridge.call('page.act', {
            tabId,
            action,
            label: resolved?.label || '',
            x: resolved ? resolved.x : step.x,
            y: resolved ? resolved.y : step.y,
            button: step.button,
            clickCount: step.clickCount,
            text: step.text,
            clear: step.clear,
            enter: step.enter,
            keys: step.keys,
            dx: step.dx,
            dy: step.dy,
            direction: step.direction,
            ms: step.ms,
          })
        }
        if (!r || !r.ok) return { ...(r || { ok: false }), step: i, results }
        tabId = r.tabId ?? tabId
        results.push({ step: i, action, ok: true, ...(resolved ? { ref: step.ref, label: resolved.label } : {}) })
      } else {
        const r = await this.pw.act({ tabId, step, guardFn, cdp: args.cdp, profile: args.profile, headful: args.headful })
        if (!r || !r.ok) return { ...(r || { ok: false }), step: i, results }
        results.push({ step: i, ...r })
      }
    }

    // Notify extension side panel of completed steps
    this.bridge.notify('activity', { tool: 'pc_browser_act', steps: results.length, tabId })

    // Post-action observation (default: compact snapshot so the model immediately sees the new page state)
    let observation = null
    if (args.returnSnapshot !== false || args.returnScreen) {
      observation = await this.snapshot({
        channel,
        tabId,
        maxItems: Number(args.maxItems ?? 80),
        maxTextChars: Number(args.maxTextChars ?? 1600),
        includeText: args.includeText !== false,
        screenshot: Boolean(args.returnScreen || args.annotate),
        annotate: Boolean(args.annotate),
      })
    }

    return {
      ok: true,
      channel,
      tabId,
      steps: results,
      ...(observation && observation.ok ? {
        url: observation.url,
        title: observation.title,
        count: observation.count,
        elements: observation.elements,
        ...(observation.textPreview !== undefined ? { textPreview: observation.textPreview } : {}),
        ...(observation.path ? { path: observation.path, bytes: observation.bytes } : {}),
        ...(observation.marks ? { marks: observation.marks } : {}),
      } : {}),
    }
  }

  // ---------------------------------------------------------------- legacy `pc_browser` compatibility (now session-backed!)

  async legacyBrowserOp(args = {}) {
    await this.ensureBridge()
    const op = String(args.op || 'title').toLowerCase()
    const url = String(args.url || '')
    if (!url) return { ok: false, code: 'BAD_ARGS', message: 'url is required' }

    const b = checkBlockedUrl(url)
    if (b.blocked) return { ok: false, code: 'BLOCKED_URL', message: b.reason, url }

    const channel = args.cdp || args.profile ? 'playwright' : this._pickChannel(args.channel)
    if (channel === 'extension') {
      const opened = await this.bridge.call('tabs.open', { url })
      if (!opened || !opened.ok) return opened || { ok: false, code: 'OPEN_FAILED' }
      const tabId = opened.tabId
      if (op === 'title') return { ok: true, cmd: 'title', channel: 'extension', tabId, url: opened.url, title: opened.title }
      if (op === 'text' || op === 'links' || op === 'table') {
        const snap = await this.snapshot({ channel: 'extension', tabId, maxItems: 100, includeText: true, maxTextChars: Number(args.arg || 4000) })
        return { ok: true, cmd: op, channel: 'extension', tabId, url: snap.url, title: snap.title, text: snap.textPreview, elements: snap.elements }
      }
      if (op === 'shot') {
        const snap = await this.snapshot({ channel: 'extension', tabId, screenshot: true, includeText: false })
        return { ok: true, cmd: 'shot', channel: 'extension', tabId, url: snap.url, title: snap.title, path: snap.path }
      }
      if (op === 'click') {
        return this.act({ channel: 'extension', tabId, action: 'click', selector: args.arg, returnSnapshot: true })
      }
      if (op === 'type') {
        return this.act({ channel: 'extension', tabId, action: 'type', selector: args.arg, text: args.text, enter: true, returnSnapshot: true })
      }
    }

    // Persistent Playwright session (reuses tab instead of cold launching & destroying!)
    const nav = await this.pw.navigate({
      url,
      waitMs: Number(args.wait || 0),
      cdp: args.cdp,
      profile: args.profile,
      headful: Boolean(args.headful),
      timeoutMs: Number(args.timeoutMs ?? 60000),
    })
    if (!nav.ok) return nav
    const tabId = nav.tabId

    if (op === 'title' || op === 'text' || op === 'table' || op === 'links') {
      return this.pw.extract({
        tabId,
        mode: op,
        selector: op === 'table' ? args.arg : undefined,
        maxChars: op === 'text' ? Number(args.arg || 4000) : undefined,
        maxLinks: op === 'links' ? Number(args.arg || 40) : undefined,
      })
    }
    if (op === 'click') {
      return this.act({ channel: 'playwright', tabId, action: 'click', selector: args.arg, returnSnapshot: true })
    }
    if (op === 'type') {
      return this.act({ channel: 'playwright', tabId, action: 'type', selector: args.arg, text: args.text, enter: true, returnSnapshot: true })
    }
    if (op === 'shot') {
      const s = await this.pw.screenshotBuffer({ tabId })
      if (!s.ok) return s
      const saved = this._savePngBuffer(s.png, null, false, 'web')
      return { ok: true, cmd: 'shot', channel: 'playwright', tabId, url: s.url, title: s.title, saved: args.arg || saved.path, path: saved.path, bytes: saved.bytes }
    }
    return { ok: false, code: 'BAD_ACTION', message: `unsupported op: ${op}` }
  }

  async dispose() {
    await this.pw.close().catch(() => {})
    await this.bridge.stop().catch(() => {})
  }
}
