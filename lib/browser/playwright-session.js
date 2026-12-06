/**
 * Channel B: Persistent Playwright/CDP browser session engine.
 *
 * Replaces the one-shot `bin/web.js` spawn-per-call model with a long-lived
 * Chromium context (`msedge` or `chrome`) and multi-tab Map, preserving cookies,
 * SPA state, modals, and form progress across tool calls.
 *
 * Implements the exact same contract as the Chrome MV3 extension channel:
 *  - Multi-tab management (`tabs`, `openTab`, `switchTab`, `closeTab`)
 *  - Semantic DOM + Shadow DOM + iframe `@b1..@bN` snapshots with password stripping
 *  - Real trusted mouse/keyboard input (`page.mouse`, `page.keyboard`)
 *  - Hard privileged URL blocklist + Sentinel L2 approval guard
 *
 * @module dsh-win-tools/lib/browser/playwright-session
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { buildResolveRefExpression, buildSelectOptionExpression, buildSnapshotExpression } from './snapshot-script.js'
import { checkBlockedUrl, redactSensitiveTree } from '../sentinel.js'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

async function loadPlaywright() {
  try {
    const mod = await import('playwright-core')
    return mod.chromium || mod.default?.chromium
  } catch {
    return null
  }
}

export class PlaywrightSession {
  constructor(opts = {}) {
    this.homeDir = opts.homeDir
    this.profileDir = opts.profileDir || join(this.homeDir, 'browser-profile')
    this.log = typeof opts.log === 'function' ? opts.log : () => {}
    this.browser = null
    this.context = null
    this.mode = null // 'cdp' | 'persistent' | 'ephemeral'
    this.cdpUrl = null
    this.tabs = new Map() // tabId -> Page
    this.tabSeq = 0
    this.activeTabId = null
  }

  isOpen() {
    if (!this.context) return false
    try {
      const b = typeof this.context.browser === 'function' ? this.context.browser() : this.browser
      if (b && typeof b.isConnected === 'function' && !b.isConnected()) return false
      const pages = this.context.pages()
      if (!Array.isArray(pages)) return false
      return true
    } catch {
      return false
    }
  }

  _resetClosed() {
    this.tabs.clear()
    this.activeTabId = null
    this.context = null
    this.browser = null
    this.mode = null
    this.cdpUrl = null
  }

  _registerPage(page) {
    for (const [id, p] of this.tabs) {
      if (p === page) return id
    }
    this.tabSeq += 1
    const id = `pw-${this.tabSeq}`
    this.tabs.set(id, page)
    page.on('close', () => {
      this.tabs.delete(id)
      if (this.activeTabId === id) {
        this.activeTabId = this.tabs.keys().next().value || null
      }
    })
    return id
  }

  async ensureOpen({ cdp, profile, headful = true } = {}) {
    if (this.isOpen() && (!cdp || this.cdpUrl === cdp)) {
      // Sync any pages opened externally or via target=_blank
      for (const p of this.context.pages()) this._registerPage(p)
      if (!this.activeTabId && this.tabs.size > 0) {
        this.activeTabId = this.tabs.keys().next().value
      }
      return { ok: true, mode: this.mode }
    }

    const chromium = await loadPlaywright()
    if (!chromium) {
      return {
        ok: false,
        code: 'PLAYWRIGHT_MISSING',
        message: 'playwright-core is not installed (run `npm i playwright-core` or connect the Muse Chrome extension)',
      }
    }

    await this.close().catch(() => {})

    if (cdp) {
      this.browser = await chromium.connectOverCDP(String(cdp))
      this.context = this.browser.contexts()[0] || (await this.browser.newContext())
      this.mode = 'cdp'
      this.cdpUrl = String(cdp)
    } else {
      const dir = profile ? String(profile) : this.profileDir
      mkdirSync(dir, { recursive: true })
      const launchOpts = {
        headless: !headful,
        viewport: { width: 1366, height: 860 },
        args: ['--disable-blink-features=AutomationControlled'],
      }
      let lastErr = null
      for (const extra of [{ channel: 'chrome' }, { channel: 'msedge' }, { executablePath: CHROME }, { executablePath: EDGE }]) {
        try {
          this.context = await chromium.launchPersistentContext(dir, { ...launchOpts, ...extra })
          this.mode = 'persistent'
          break
        } catch (e) {
          lastErr = e
        }
      }
      if (!this.context) {
        return { ok: false, code: 'BROWSER_LAUNCH_FAILED', message: String(lastErr?.message || 'no Chrome/Edge executable found') }
      }
    }

    this.context.on('close', () => this._resetClosed())
    if (this.browser) this.browser.on('disconnected', () => this._resetClosed())
    this.context.on('page', (page) => {
      const id = this._registerPage(page)
      this.activeTabId = id
    })

    for (const p of this.context.pages()) this._registerPage(p)
    if (this.tabs.size === 0) {
      const p = await this.context.newPage()
      this.activeTabId = this._registerPage(p)
    } else {
      this.activeTabId = this.tabs.keys().next().value
    }

    this.log({ tool: 'browser-playwright', event: 'opened', mode: this.mode, tabs: this.tabs.size })
    return { ok: true, mode: this.mode }
  }

  _getPage(tabId) {
    if (tabId && this.tabs.has(tabId)) return { tabId, page: this.tabs.get(tabId) }
    if (this.activeTabId && this.tabs.has(this.activeTabId)) return { tabId: this.activeTabId, page: this.tabs.get(this.activeTabId) }
    const first = this.tabs.entries().next().value
    if (first) {
      this.activeTabId = first[0]
      return { tabId: first[0], page: first[1] }
    }
    return null
  }

  async listTabs(opts = {}) {
    const ready = await this.ensureOpen(opts)
    if (!ready.ok) return ready
    const list = []
    for (const [id, page] of this.tabs) {
      let title = ''
      try { title = await page.title() } catch {}
      list.push({ tabId: id, url: page.url(), title, active: id === this.activeTabId })
    }
    return { ok: true, channel: 'playwright', mode: this.mode, activeTabId: this.activeTabId, count: list.length, tabs: list }
  }

  async openTab({ url, ...opts } = {}) {
    if (url) {
      const blocked = checkBlockedUrl(url)
      if (blocked.blocked) return { ok: false, code: 'BLOCKED_URL', message: blocked.reason, url }
    }
    const ready = await this.ensureOpen(opts)
    if (!ready.ok) return ready
    let page
    try {
      page = await this.context.newPage()
    } catch {
      this._resetClosed()
      const retry = await this.ensureOpen(opts)
      if (!retry.ok) return retry
      page = await this.context.newPage()
    }
    const tabId = this._registerPage(page)
    this.activeTabId = tabId
    if (url) {
      await page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: Number(opts.timeoutMs ?? 45000) })
    }
    return { ok: true, channel: 'playwright', tabId, url: page.url(), title: await page.title().catch(() => '') }
  }

  async switchTab({ tabId }) {
    if (!this.tabs.has(tabId)) return { ok: false, code: 'TAB_NOT_FOUND', message: `tab ${tabId} not found` }
    const page = this.tabs.get(tabId)
    this.activeTabId = tabId
    await page.bringToFront().catch(() => {})
    return { ok: true, channel: 'playwright', tabId, url: page.url(), title: await page.title().catch(() => '') }
  }

  async closeTab({ tabId }) {
    const target = this._getPage(tabId)
    if (!target) return { ok: false, code: 'TAB_NOT_FOUND', message: 'no open tab' }
    await target.page.close().catch(() => {})
    this.tabs.delete(target.tabId)
    if (this.activeTabId === target.tabId) {
      this.activeTabId = this.tabs.keys().next().value || null
    }
    return { ok: true, channel: 'playwright', closedTabId: target.tabId, activeTabId: this.activeTabId }
  }

  async navigate({ tabId, url, action = 'goto', waitMs = 0, timeoutMs = 45000, ...opts } = {}) {
    if (url) {
      const blocked = checkBlockedUrl(url)
      if (blocked.blocked) return { ok: false, code: 'BLOCKED_URL', message: blocked.reason, url }
    }
    const ready = await this.ensureOpen(opts)
    if (!ready.ok) return ready
    const target = this._getPage(tabId)
    if (!target) return { ok: false, code: 'TAB_NOT_FOUND', message: 'no open tab' }
    const { page } = target

    if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {})
    else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {})
    else if (action === 'reload') await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs })
    else {
      if (!url) return { ok: false, code: 'BAD_ARGS', message: 'url is required for navigate' }
      await page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    }
    if (waitMs > 0) await page.waitForTimeout(Math.min(10000, Number(waitMs)))
    return { ok: true, channel: 'playwright', tabId: target.tabId, url: page.url(), title: await page.title().catch(() => '') }
  }

  async snapshot({ tabId, maxItems = 140, includeText = true, maxTextChars = 2500, ...opts } = {}) {
    const ready = await this.ensureOpen(opts)
    if (!ready.ok) return ready
    const target = this._getPage(tabId)
    if (!target) return { ok: false, code: 'TAB_NOT_FOUND', message: 'no open tab' }
    const { page } = target

    const blocked = checkBlockedUrl(page.url())
    if (blocked.blocked) return { ok: false, code: 'BLOCKED_URL', message: blocked.reason, url: page.url() }

    const expr = buildSnapshotExpression({ maxItems, includeText, maxTextChars })
    const snap = await page.evaluate(expr)
    const redacted = redactSensitiveTree(snap)
    return { ok: true, channel: 'playwright', tabId: target.tabId, ...redacted }
  }

  async screenshotBuffer({ tabId, fullPage = false, ...opts } = {}) {
    const ready = await this.ensureOpen(opts)
    if (!ready.ok) return ready
    const target = this._getPage(tabId)
    if (!target) return { ok: false, code: 'TAB_NOT_FOUND', message: 'no open tab' }
    const png = await target.page.screenshot({ fullPage: Boolean(fullPage), type: 'png' })
    return { ok: true, channel: 'playwright', tabId: target.tabId, url: target.page.url(), title: await target.page.title().catch(() => ''), png }
  }

  async act({ tabId, step, guardFn, ...opts } = {}) {
    const ready = await this.ensureOpen(opts)
    if (!ready.ok) return ready
    const target = this._getPage(tabId)
    if (!target) return { ok: false, code: 'TAB_NOT_FOUND', message: 'no open tab' }
    const { page } = target

    const url = page.url()
    const title = await page.title().catch(() => '')
    const blocked = checkBlockedUrl(url)
    if (blocked.blocked) return { ok: false, code: 'BLOCKED_URL', message: blocked.reason, url }

    const action = String(step.action || step.type || '').toLowerCase().replace(/_/g, '-')
    let resolved = null
    if (step.ref) {
      resolved = await page.evaluate(buildResolveRefExpression(step.ref))
      if (!resolved || !resolved.ok) return resolved || { ok: false, code: 'STALE_REF' }
    } else if (step.selector) {
      const loc = page.locator(String(step.selector)).first()
      const box = await loc.boundingBox({ timeout: 10000 }).catch(() => null)
      if (box) {
        resolved = { ok: true, x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), label: String(step.selector) }
      }
    }

    if (typeof guardFn === 'function') {
      const denied = await guardFn({
        action: `browser ${action}`,
        url,
        windowTitle: title,
        texts: [title, url, resolved?.label, step.text].filter(Boolean),
      })
      if (denied) return denied
    }

    const px = resolved ? resolved.x : (step.x !== undefined ? Number(step.x) : undefined)
    const py = resolved ? resolved.y : (step.y !== undefined ? Number(step.y) : undefined)

    if (action === 'click' || action === 'double-click' || action === 'right-click') {
      if (px === undefined || py === undefined) return { ok: false, code: 'BAD_ARGS', message: `${action} requires ref, selector, or x/y` }
      const button = action === 'right-click' ? 'right' : (step.button || 'left')
      const clickCount = action === 'double-click' ? 2 : Number(step.clickCount || 1)
      await page.mouse.click(px, py, { button, clickCount })
      return { ok: true, action, point: [px, py], label: resolved?.label || null }
    }
    if (action === 'hover' || action === 'move') {
      if (px === undefined || py === undefined) return { ok: false, code: 'BAD_ARGS', message: 'hover requires ref or x/y' }
      await page.mouse.move(px, py)
      return { ok: true, action: 'hover', point: [px, py] }
    }
    if (action === 'type' || action === 'fill') {
      if (px !== undefined && py !== undefined) {
        await page.mouse.click(px, py)
      }
      if (step.clear || action === 'fill') {
        await page.keyboard.press('Control+A')
        await page.keyboard.press('Backspace')
      }
      await page.keyboard.type(String(step.text ?? ''), { delay: Number(step.delayMs ?? 15) })
      if (step.enter) await page.keyboard.press('Enter')
      return { ok: true, action, typed: String(step.text ?? '').length, enter: !!step.enter }
    }
    if (action === 'select') {
      if (!step.ref && !step.selector) return { ok: false, code: 'BAD_ARGS', message: 'select requires ref or selector' }
      if (step.ref) {
        return await page.evaluate(buildSelectOptionExpression(step.ref, step.value ?? step.text))
      }
      await page.locator(String(step.selector)).first().selectOption(String(step.value ?? step.text))
      return { ok: true, action: 'select', value: step.value ?? step.text }
    }
    if (action === 'press' || action === 'key') {
      await page.keyboard.press(String(step.keys || 'Enter'))
      return { ok: true, action: 'press', keys: step.keys || 'Enter' }
    }
    if (action === 'scroll') {
      const dx = Number(step.dx ?? 0)
      const dy = Number(step.dy ?? (step.direction === 'up' ? -500 : step.direction === 'down' ? 500 : 500))
      if (px !== undefined && py !== undefined) await page.mouse.move(px, py)
      await page.mouse.wheel(dx, dy)
      return { ok: true, action: 'scroll', dx, dy }
    }
    if (action === 'wait') {
      await page.waitForTimeout(Math.max(10, Math.min(15000, Number(step.ms ?? 500))))
      return { ok: true, action: 'wait' }
    }
    return { ok: false, code: 'BAD_ACTION', message: `unsupported browser action: ${action}` }
  }

  async extract({ tabId, mode = 'text', selector, maxChars = 6000, maxLinks = 60, ...opts } = {}) {
    const ready = await this.ensureOpen(opts)
    if (!ready.ok) return ready
    const target = this._getPage(tabId)
    if (!target) return { ok: false, code: 'TAB_NOT_FOUND', message: 'no open tab' }
    const { page } = target
    const url = page.url()
    const title = await page.title().catch(() => '')

    if (mode === 'title') return { ok: true, channel: 'playwright', tabId: target.tabId, url, title }
    if (mode === 'text') {
      const text = await page.evaluate((m) => (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, m), Number(maxChars))
      return { ok: true, channel: 'playwright', tabId: target.tabId, url, title, text }
    }
    if (mode === 'links') {
      const links = await page.evaluate((m) => Array.from(document.querySelectorAll('a[href]')).slice(0, m).map((a) => ({
        text: (a.textContent || '').trim().slice(0, 80),
        href: a.href,
      })), Number(maxLinks))
      return { ok: true, channel: 'playwright', tabId: target.tabId, url, title, count: links.length, links }
    }
    if (mode === 'table') {
      const sel = String(selector || 'table tr')
      const rows = await page.evaluate((s) => Array.from(document.querySelectorAll(s)).slice(0, 500).map((tr) =>
        Array.from(tr.querySelectorAll('th,td')).map((c) => (c.textContent || '').trim()),
      ), sel)
      return { ok: true, channel: 'playwright', tabId: target.tabId, url, title, count: rows.length, rows }
    }
    return { ok: false, code: 'BAD_ARGS', message: `unsupported extract mode: ${mode}` }
  }

  async wait({ tabId, selector, text, urlContains, networkIdle, timeoutMs = 15000, ...opts } = {}) {
    const ready = await this.ensureOpen(opts)
    if (!ready.ok) return ready
    const target = this._getPage(tabId)
    if (!target) return { ok: false, code: 'TAB_NOT_FOUND', message: 'no open tab' }
    const { page } = target
    const started = Date.now()
    try {
      if (selector) await page.locator(String(selector)).first().waitFor({ timeout: timeoutMs })
      else if (text) await page.getByText(String(text)).first().waitFor({ timeout: timeoutMs })
      else if (urlContains) await page.waitForURL((u) => String(u).includes(String(urlContains)), { timeout: timeoutMs })
      else if (networkIdle) await page.waitForLoadState('networkidle', { timeout: timeoutMs })
      else await page.waitForTimeout(Math.min(5000, timeoutMs))
      return { ok: true, channel: 'playwright', tabId: target.tabId, elapsedMs: Date.now() - started, url: page.url(), title: await page.title().catch(() => '') }
    } catch (e) {
      return { ok: false, code: 'TIMEOUT', elapsedMs: Date.now() - started, message: String(e?.message || e) }
    }
  }

  async close() {
    this.tabs.clear()
    this.activeTabId = null
    if (this.mode === 'cdp' && this.browser) {
      await this.browser.close().catch(() => {})
    } else if (this.context) {
      await this.context.close().catch(() => {})
    }
    this.browser = null
    this.context = null
    this.mode = null
    this.cdpUrl = null
    return { ok: true, closed: true }
  }
}
