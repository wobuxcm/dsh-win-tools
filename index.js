/**
 * dsh-win-tools (v0.3.0) — Codex-grade Windows Computer Use + Muse-grade
 * Dual-Channel Browser Agent + Sentinel Safety & Human-in-the-Loop Handoff.
 *
 * Tool surface (20 pc_* tools):
 *  - Codex Desktop CUA: pc_computer, pc_screen, pc_act, pc_key, pc_snapshot,
 *    pc_find, pc_read, pc_window, pc_app, pc_display, pc_wait, pc_clipboard, pc_notify
 *  - Muse Browser Agent: pc_browser_tabs, pc_browser_snapshot, pc_browser_act, pc_browser
 *  - Safety & Control: pc_handoff, pc_pause, pc_status
 *
 * apply() never throws: a broken backend degrades gracefully.
 */
import { pathToFileURL, fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { basename, dirname, join } from 'node:path'

import * as core from './lib/core.js'

async function loadDefineTool() {
  const errors = []
  const candidates = ['@deepseek-ai/dsh-tools']
  const asarParts = ['app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js']
  try {
    const resources = process.resourcesPath
    if (typeof resources === 'string' && resources !== '') candidates.push(pathToFileURL(join(resources, ...asarParts)).href)
  } catch {}
  try {
    const exe = process.execPath
    if (typeof exe === 'string' && exe !== '') {
      let dir = dirname(exe)
      for (let depth = 0; depth < 7; depth += 1) {
        candidates.push(pathToFileURL(join(dir, 'resources', ...asarParts)).href)
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
  } catch {}
  for (const candidate of candidates) {
    try {
      const mod = await import(candidate)
      if (typeof mod.defineTool === 'function') return mod.defineTool
      errors.push(candidate + ': no defineTool export')
    } catch (error) {
      errors.push(candidate + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  throw new Error(errors.join(' | '))
}

export const name = 'win-tools'
export const inject = ['tools']

let defineTool = null
let defineToolError = null
try { defineTool = await loadDefineTool() } catch (error) { defineToolError = error instanceof Error ? error.message : String(error) }

const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true }
const render = (_a, value) => [{ type: 'text', text: JSON.stringify(value) }]

function makeImageRenderer(refStore) {
  return (_a, value) => {
    const blocks = [{ type: 'text', text: JSON.stringify(value) }]
    const img = value && value.image
    if (img) {
      const ref = refStore.get(img.attachment_id)
      if (ref) blocks.push({ type: 'image', attachment: ref })
    }
    return blocks
  }
}

async function maybeAttachImage(result, state, refStore) {
  if (!result || !result.ok || !state.saveImage) return result
  const imgPath = result.annotatedPath || result.path
  if (!imgPath || typeof imgPath !== 'string' || !imgPath.toLowerCase().endsWith('.png')) return result
  try {
    const png = readFileSync(imgPath)
    const refs = await state.saveImage([{ data: new Uint8Array(png), mediaType: 'image/png', name: basename(imgPath) }])
    const ref = refs && refs[0]
    if (!ref) return result
    refStore.set(String(ref.attachmentId), ref)
    return {
      ...result,
      image: {
        attachment_id: String(ref.attachmentId),
        media_type: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
        ...(ref.name !== undefined ? { name: ref.name } : {}),
      },
    }
  } catch (error) {
    return { ...result, imageError: String(error && error.message ? error.message : error) }
  }
}

function startIndicator() {
  if (String(process.env.PC_INDICATOR ?? '') === '0') return () => {}
  let child = null
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const script = join(here, 'bin', 'indicator.ps1')
    child = spawn('cmd.exe', ['/c', 'start', '', '/b', 'powershell.exe', '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', script], {
      stdio: 'ignore',
      windowsHide: true,
    })
    child.on('error', (e) => core.log({ tool: 'indicator', error: String(e && e.message ? e.message : e) }))
    child.unref()
  } catch (error) {
    core.log({ tool: 'indicator', error: String(error && error.message ? error.message : error) })
  }
  return () => {
    try { if (child && child.pid) process.kill(child.pid) } catch {}
    try {
      const pidFile = join(core.PATHS.home, 'indicator.pid')
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      if (Number.isFinite(pid) && pid > 0) process.kill(pid)
    } catch {}
  }
}

export function apply(ctx) {
  if (!defineTool) {
    try { ctx?.logger?.warn?.('win-tools unavailable: ' + defineToolError) } catch {}
    return
  }
  try {
    const state = { saveImage: null }
    const refStore = new Map()
    const renderWithImage = makeImageRenderer(refStore)
    const stopIndicator = startIndicator()
    // Start Muse Chrome Extension WebSocket bridge on 127.0.0.1
    core.startBrowserBridge().catch(() => {})

    ctx.inject(['attachments'], (actx) => {
      actx.effect(() => {
        const attachments = actx.get('attachments')
        state.saveImage = attachments && typeof attachments.saveImages === 'function'
          ? (images) => attachments.saveImages(images).catch(() => null)
          : null
        return () => { state.saveImage = null }
      }, 'win-tools: attachments')
    })

    ctx.effect(() => {
      const disposers = []
      const tools = [
        // ---------------------------------------------------------------- Codex Computer Use
        defineTool({
          name: 'pc_computer',
          description: 'Codex-style Computer Use loop: execute a batch of desktop actions (click, double-click, triple-click, right-click, move, mouse-down, mouse-up, drag, scroll, type, key, wait, zoom, screenshot) and automatically return the updated screenshot. FAST TIP: Always batch multi-step interactions (e.g. [click, type, key("enter")]) into ONE actions[] call instead of 1 action per turn. Supports screenshot-space coords (default, 1:1 with the shown PNG), normalized 0..1000 coords, physical coords, or markId.',
          parameters: {
            actions: {
              type: 'array',
              description: 'Ordered list of actions to run in one round-trip (max 25). Each item has { action, x, y, markId, text, keys, direction, amount, dx, dy, from, to, modifiers, clear, enter, ms, rect, grid }.',
              items: { type: 'object', additionalProperties: true },
            },
            action: { type: 'string', description: 'Single-action shorthand when actions[] is omitted.' },
            x: { type: 'number', description: 'Target x in coordSpace.' },
            y: { type: 'number', description: 'Target y in coordSpace.' },
            markId: { type: 'integer', description: 'Numbered mark ID from the latest pc_screen(annotate:true).' },
            text: { type: 'string', description: 'Text for type action.' },
            keys: { type: 'string', description: 'Key combo for key action (e.g. "ctrl+s", "enter").' },
            direction: { type: 'string', description: 'Scroll direction: up|down|left|right.' },
            amount: { type: 'integer', description: 'Scroll units (default 3).' },
            dx: { type: 'integer', description: 'Horizontal scroll delta.' },
            dy: { type: 'integer', description: 'Vertical scroll delta (>0 down, <0 up).' },
            from: { type: 'array', items: { type: 'number' }, description: 'Drag start [x,y].' },
            to: { type: 'array', items: { type: 'number' }, description: 'Drag end [x,y].' },
            modifiers: { type: 'array', items: { type: 'string' }, description: 'Modifier keys held during click, e.g. ["ctrl"].' },
            clear: { type: 'boolean', description: 'Clear input (ctrl+a, backspace) before typing.' },
            enter: { type: 'boolean', description: 'Press Enter after typing.' },
            rect: { type: 'array', items: { type: 'number' }, description: 'Region [x,y,w,h] for zoom or capture.' },
            coordSpace: { type: 'string', enum: ['screenshot', 'normalized', 'physical'], description: 'Coordinate system (default "screenshot" when a shot exists).' },
            screenshotId: { type: 'string', description: 'Optional screenshotId to map coordinates against.' },
            targetWindow: { type: 'string', description: 'Optional window title or hwnd to focus/capture.' },
            stopOnWindowChange: { type: 'boolean', description: 'Abort remaining batch steps immediately if the foreground window switches mid-batch (default true when targetWindow is set). Batch execution is always fail-fast on pause, Sentinel block, or invalid step.' },
            captureMode: { type: 'string', enum: ['auto', 'background', 'foreground'], description: 'Capture mode for returned screenshot.' },
            returnScreen: { type: 'boolean', description: 'Return a fresh screenshot after actions (default true).' },
            annotate: { type: 'boolean', description: 'Annotate returned screenshot with Set-of-Mark boxes + marks[] table.' },
            grid: { type: 'boolean', description: 'Overlay pixel coordinate grid on returned screenshot.' },
            scale: { type: 'integer', description: 'Longest edge of returned PNG (default 1280 for fast vision latency; raise to 1600 or use zoom for tiny UI).' },
            settleMs: { type: 'integer', description: 'Settle wait after actions before screenshot (default 100).' },
            waitStable: { type: 'boolean', description: 'Wait for frame stability after actions (default false for speed; set true for slow animations).' },
          },
          output: { schema: OUTPUT_SCHEMA, render: renderWithImage },
          async execute(args) {
            const res = await core.computer(args)
            return maybeAttachImage(res, state, refStore)
          },
        }),

        // ---------------------------------------------------------------- Muse Browser Agent
        defineTool({
          name: 'pc_browser_tabs',
          description: 'Muse-style browser session & tab manager. Uses the connected Chrome MV3 extension (reusing real logged-in Chrome inside a dedicated "DSH Agent" Tab Group) or falls back to persistent Chromium. FAST TIP: action="open" and "adopt_active" automatically return the initial @bRef snapshot (no separate pc_browser_snapshot call needed!). Actions: status, list, open, switch, close, adopt_active, release, take_control, resume_control, close_session, rotate_token.',
          parameters: {
            action: { type: 'string', required: true, enum: ['status', 'list', 'open', 'switch', 'close', 'adopt_active', 'release', 'take_control', 'resume_control', 'close_session', 'rotate_token'] },
            channel: { type: 'string', enum: ['auto', 'extension', 'playwright'], description: 'auto prefers connected Chrome extension.' },
            tabId: { type: 'string', description: 'Target tab id (number or pw-* string).' },
            url: { type: 'string', description: 'URL for action=open.' },
            active: { type: 'boolean', description: 'Whether to visually focus the tab in Chrome (default false for background Muse mode).' },
            returnSnapshot: { type: 'boolean', description: 'Auto-return initial @bRef snapshot on open/adopt_active (default true).' },
            cdp: { type: 'string', description: 'Optional CDP endpoint for playwright channel.' },
            profile: { type: 'string', description: 'Optional persistent profile directory.' },
            headful: { type: 'boolean', description: 'Show browser window for playwright channel (default true).' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.browserTabs(args) },
        }),

        defineTool({
          name: 'pc_browser_snapshot',
          description: 'Muse-style browser page snapshot: pierces Shadow DOM & same-origin iframes, strips password/payment field values for privacy, and returns compact interactive @b1..@bN element refs (role, name, value, rect, center) plus optional annotated tab screenshot without stealing focus.',
          parameters: {
            channel: { type: 'string', enum: ['auto', 'extension', 'playwright'] },
            tabId: { type: 'string', description: 'Target tab id (defaults to active controlled tab).' },
            maxItems: { type: 'integer', description: 'Maximum interactive elements to return (default 120).' },
            includeText: { type: 'boolean', description: 'Include readable innerText preview (default true).' },
            maxTextChars: { type: 'integer', description: 'Max preview chars (default 2500).' },
            screenshot: { type: 'boolean', description: 'Attach a PNG screenshot of the tab.' },
            annotate: { type: 'boolean', description: 'Draw numbered Set-of-Mark boxes onto the tab screenshot and return marks[].' },
            fullPage: { type: 'boolean', description: 'Full-page screenshot (playwright channel).' },
          },
          output: { schema: OUTPUT_SCHEMA, render: renderWithImage },
          async execute(args) {
            const res = await core.browserSnapshot(args)
            return maybeAttachImage(res, state, refStore)
          },
        }),

        defineTool({
          name: 'pc_browser_act',
          description: 'Muse-style multi-step browser actions using @bRef from pc_browser_snapshot/pc_browser_tabs (or viewport x/y) with trusted native CDP input. FAST TIP: Batch related actions (e.g. [type(enter:true), wait] or [click, scroll]) into one actions[] array to cut round-trips. Enforces Sentinel L2 approval and returns the refreshed compact @bRef snapshot.',
          parameters: {
            actions: {
              type: 'array',
              description: 'Batch of actions (max 20): navigate/goto/back/forward/reload, click, double-click, right-click, hover, type, fill, select, press, scroll, wait.',
              items: { type: 'object', additionalProperties: true },
            },
            action: { type: 'string', description: 'Single-action shorthand.' },
            ref: { type: 'string', description: '@bN ref from pc_browser_snapshot.' },
            selector: { type: 'string', description: 'Optional CSS selector fallback.' },
            x: { type: 'number', description: 'Viewport x coordinate.' },
            y: { type: 'number', description: 'Viewport y coordinate.' },
            url: { type: 'string', description: 'URL for navigate/goto.' },
            text: { type: 'string', description: 'Text for type/fill/wait.' },
            value: { type: 'string', description: 'Option value or label for select.' },
            keys: { type: 'string', description: 'Key combo for press (e.g. "Enter", "Control+A").' },
            clear: { type: 'boolean', description: 'Clear input before typing.' },
            enter: { type: 'boolean', description: 'Press Enter after typing.' },
            direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
            dx: { type: 'number' },
            dy: { type: 'number' },
            ms: { type: 'integer', description: 'Wait duration in ms.' },
            channel: { type: 'string', enum: ['auto', 'extension', 'playwright'] },
            tabId: { type: 'string' },
            returnSnapshot: { type: 'boolean', description: 'Return updated @bRef snapshot after acting (default true).' },
            returnScreen: { type: 'boolean', description: 'Attach updated tab screenshot.' },
            annotate: { type: 'boolean', description: 'Annotate returned screenshot with Set-of-Mark boxes.' },
          },
          output: { schema: OUTPUT_SCHEMA, render: renderWithImage },
          async execute(args) {
            const res = await core.browserAct(args)
            return maybeAttachImage(res, state, refStore)
          },
        }),

        // ---------------------------------------------------------------- Human-in-the-Loop Handoff
        defineTool({
          name: 'pc_handoff',
          description: 'Pause and hand control to the human operator (for CAPTCHAs, 2FA, QR code login, or manual review) while keeping all desktop windows and browser tabs open. Blocks until the human clicks Resume (or wait=false to return immediately).',
          parameters: {
            action: { type: 'string', enum: ['request', 'status', 'resume', 'clear'], description: 'Default: request.' },
            reason: { type: 'string', description: 'Why human help is needed (e.g. "Scan WeChat QR code to log in").' },
            instructions: { type: 'string', description: 'Clear instructions shown to the operator.' },
            wait: { type: 'boolean', description: 'Wait until operator resumes (default true).' },
            timeoutMs: { type: 'integer', description: 'Wait ceiling (default 300000).' },
          },
          timeoutMs: 1800000,
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.handoff(args) },
        }),

        // ---------------------------------------------------------------- Existing 15 tools (upgraded, 100% backwards-compatible)
        defineTool({
          name: 'pc_display',
          description: 'Report the display layout natively via Win32 EnumDisplayMonitors: per-monitor physical bounds, work area, primary flag, and per-monitor DPI scale.',
          parameters: {},
          output: { schema: OUTPUT_SCHEMA, render },
          async execute() { return core.display() },
        }),

        defineTool({
          name: 'pc_status',
          description: 'Show full plugin health: agent-desktop CLI status, Win32 native readiness, Sentinel mode, pause/handoff state, and Muse Chrome extension / Playwright browser status.',
          parameters: {},
          output: { schema: OUTPUT_SCHEMA, render },
          async execute() { return core.status() },
        }),

        defineTool({
          name: 'pc_clipboard',
          description: 'Read or write the Windows text clipboard natively via Win32 Unicode API (instant, CJK/emoji safe).',
          parameters: {
            mode: { type: 'string', required: true, enum: ['get', 'set'] },
            text: { type: 'string', description: 'Text to write when mode=set.' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.clipboard(args) },
        }),

        defineTool({
          name: 'pc_notify',
          description: 'Show a Windows tray balloon notification with a title and message.',
          parameters: {
            title: { type: 'string', description: 'Balloon title (default DSH).' },
            message: { type: 'string', description: 'Balloon body.' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.notify(args) },
        }),

        defineTool({
          name: 'pc_pause',
          description: 'Operator switch for desktop & browser control. pause creates %DSH_HOME%/cua.stop and every write action is refused until resume. status reports the current state. Global hotkey Ctrl+Alt+Shift+F12 toggles the same file.',
          parameters: {
            action: { type: 'string', required: true, enum: ['pause', 'resume', 'status'] },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) {
            if (args.action === 'status') return { ok: true, paused: core.isPaused(), file: core.PATHS.pauseFile }
            return core.setPaused(args.action === 'pause')
          },
        }),

        defineTool({
          name: 'pc_snapshot',
          description: 'Read the Windows accessibility tree and return @ref ids for pc_act. Prefer this over screenshots for standard native apps.',
          parameters: {
            app: { type: 'string', description: 'Filter to an application by name.' },
            windowId: { type: 'string', description: 'Scope to one window: hwnd from pc_window or "w-<hwnd>".' },
            surface: { type: 'string', description: 'window | focused | menu | taskbar | start-menu | system-tray | action-center ...' },
            root: { type: 'string', description: 'Start traversal from this @ref.' },
            maxDepth: { type: 'integer', description: 'Tree depth ceiling (default 10).' },
            interactiveOnly: { type: 'boolean', description: 'Only interactive elements.' },
            skeleton: { type: 'boolean', description: 'Shallow overview with children_count.' },
            compact: { type: 'boolean', description: 'Collapse single-child unnamed nodes.' },
            includeBounds: { type: 'boolean', description: 'Include x/y/width/height for every element.' },
            waitFor: { type: 'string', description: 'Poll until a "role:text" element appears.' },
            timeoutMs: { type: 'integer', description: 'Observation deadline (default 6000).' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.snapshot(args) },
        }),

        defineTool({
          name: 'pc_act',
          description: 'Act on a snapshot @ref (accessibility action), a Set-of-Mark markId, or screen coordinates (click, double-click, triple-click, right-click, move, mouse-down, mouse-up, drag, scroll, type). Supports coordSpace="screenshot"|"normalized"|"physical".',
          parameters: {
            action: { type: 'string', required: true, description: 'Ref or point action verb.' },
            ref: { type: 'string', description: 'Qualified @ref from pc_snapshot.' },
            markId: { type: 'integer', description: 'Numbered markId from pc_screen(annotate:true).' },
            x: { type: 'number', description: 'Screen or screenshot x coordinate.' },
            y: { type: 'number', description: 'Screen or screenshot y coordinate.' },
            coordSpace: { type: 'string', enum: ['physical', 'screenshot', 'normalized'], description: 'Coordinate space for x/y (default physical for backwards compatibility; use screenshot or normalized with pc_screen/pc_computer).' },
            screenshotId: { type: 'string', description: 'Optional screenshotId for coordSpace mapping.' },
            button: { type: 'string', enum: ['left', 'right', 'middle'] },
            modifiers: { type: 'array', items: { type: 'string' }, description: 'Modifier keys held during point click.' },
            text: { type: 'string', description: 'Text for type / set-value.' },
            keys: { type: 'string', description: 'Key combo for press.' },
            direction: { type: 'string', description: 'scroll direction: up|down|left|right.' },
            amount: { type: 'integer', description: 'scroll units (default 3).' },
            dx: { type: 'integer' },
            dy: { type: 'integer' },
            from: { type: 'array', items: { type: 'number' }, description: 'Drag start [x,y].' },
            to: { type: 'array', items: { type: 'number' }, description: 'Drag end [x,y].' },
            durationMs: { type: 'integer', description: 'Drag duration (default 300).' },
            headed: { type: 'boolean', description: 'Prefer physical delivery for a ref action.' },
            timeoutMs: { type: 'integer', description: 'Action deadline.' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) {
            if (args.ref || args.action === 'press') return core.actByRef(args)
            if (args.markId !== undefined || (args.x !== undefined && args.y !== undefined) || ['scroll', 'drag', 'type'].includes(String(args.action || ''))) {
              return core.actByPoint(args)
            }
            return { ok: false, code: 'BAD_ARGS', message: 'provide ref, markId, or x/y for point mode' }
          },
        }),

        defineTool({
          name: 'pc_key',
          description: 'Press a key combo through SendInput (layout-independent, extended-key aware), e.g. "enter", "ctrl+shift+tab", "win".',
          parameters: {
            keys: { type: 'string', required: true, description: 'Combo like "ctrl+s".' },
            times: { type: 'integer', description: 'Repeat count (1..20).' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.keyCombo(args) },
        }),

        defineTool({
          name: 'pc_screen',
          description: 'Capture a screenshot (GDI BitBlt or background PrintWindow without stealing focus), save PNG, and attach it to the response. annotate:true draws fast in-memory Set-of-Mark boxes and returns the full marks[] index map; grid:true overlays pixel coordinates.',
          parameters: {
            target: { type: 'string', enum: ['screen', 'window', 'rect'], description: 'Capture target (default screen).' },
            window: { type: 'string', description: 'Window title substring or hwnd (target=window).' },
            rect: { type: 'array', items: { type: 'integer' }, description: '[x,y,w,h] physical pixels (target=rect).' },
            captureMode: { type: 'string', enum: ['auto', 'background', 'foreground'], description: 'background uses PrintWindow(PW_RENDERFULLCONTENT) without stealing focus.' },
            bringToFront: { type: 'boolean', description: 'Bring target window to front (default true unless captureMode=background).' },
            scale: { type: 'integer', description: 'Longest edge of the saved PNG (default 1600).' },
            out: { type: 'string', description: 'Absolute output path.' },
            annotate: { type: 'boolean', description: 'Draw in-memory Set-of-Mark boxes + return marks[] table.' },
            maxMarks: { type: 'integer', description: 'Maximum annotated boxes (default 80).' },
            grid: { type: 'boolean', description: 'Overlay a coordinate grid onto the PNG.' },
            gridStep: { type: 'integer', description: 'Grid spacing in pixels (default 100).' },
          },
          output: { schema: OUTPUT_SCHEMA, render: renderWithImage },
          async execute(args) {
            const shot = args.annotate ? await core.annotatedScreen(args) : await core.screenshot(args)
            return maybeAttachImage(shot, state, refStore)
          },
        }),

        defineTool({
          name: 'pc_find',
          description: 'Search the Windows accessibility tree by role/name/value/text without a full snapshot.',
          parameters: {
            app: { type: 'string' },
            windowId: { type: 'string' },
            role: { type: 'string' },
            name: { type: 'string' },
            value: { type: 'string' },
            text: { type: 'string' },
            timeoutMs: { type: 'integer' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.findElements(args) },
        }),

        defineTool({
          name: 'pc_read',
          description: 'Read one property or state of an accessibility element by @ref.',
          parameters: {
            what: { type: 'string', required: true },
            ref: { type: 'string', required: true },
            timeoutMs: { type: 'integer' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.readElement(args) },
        }),

        defineTool({
          name: 'pc_window',
          description: 'List visible titled windows or bring one to the foreground.',
          parameters: {
            action: { type: 'string', required: true, enum: ['list', 'focus'] },
            app: { type: 'string' },
            target: { type: 'string' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) {
            if (args.action === 'list') return core.listWindows(args.app)
            return core.focusWindow(args.target)
          },
        }),

        defineTool({
          name: 'pc_browser',
          description: 'Backwards-compatible browser DOM helper (title, text, table, links, click, type, shot), now powered by the persistent Muse BrowserManager (no cold browser relaunch on every call). For full multi-step workflows prefer pc_browser_tabs + pc_browser_snapshot + pc_browser_act.',
          parameters: {
            op: { type: 'string', required: true, enum: ['title', 'text', 'table', 'links', 'click', 'type', 'shot'] },
            url: { type: 'string', required: true },
            arg: { type: 'string' },
            text: { type: 'string' },
            profile: { type: 'string' },
            cdp: { type: 'string' },
            headful: { type: 'boolean' },
            wait: { type: 'integer' },
            timeoutMs: { type: 'integer' },
            channel: { type: 'string', enum: ['auto', 'extension', 'playwright'] },
            legacyCli: { type: 'boolean', description: 'Force legacy one-shot bin/web.js CLI.' },
          },
          output: { schema: OUTPUT_SCHEMA, render: renderWithImage },
          async execute(args) {
            const res = await core.browser(args)
            return maybeAttachImage(res, state, refStore)
          },
        }),

        defineTool({
          name: 'pc_wait',
          description: 'Poll a screen condition in-process (window_title_contains, pixel_matches, region_ratio, image_changed) and optionally act once matched.',
          parameters: {
            condition: {
              type: 'object',
              additionalProperties: false,
              required: true,
              properties: {
                window_title_contains: { type: 'object', additionalProperties: false, properties: { pattern: { type: 'string', required: true } } },
                pixel_matches: { type: 'object', additionalProperties: false, properties: { x: { type: 'number', required: true }, y: { type: 'number', required: true }, color: { type: 'string', required: true }, tolerance: { type: 'integer' } } },
                region_ratio: { type: 'object', additionalProperties: false, properties: { rect: { type: 'array', items: { type: 'integer' }, required: true }, color: { type: 'string', required: true }, tolerance: { type: 'integer' }, minRatio: { type: 'number' } } },
                image_changed: { type: 'object', additionalProperties: false, properties: { rect: { type: 'array', items: { type: 'integer' }, required: true }, tolerance: { type: 'integer' }, minChangeRatio: { type: 'number' } } },
              },
            },
            action: {
              type: 'object',
              additionalProperties: false,
              properties: {
                type: { type: 'string', enum: ['click', 'double_click', 'move', 'type_text', 'key_press'] },
                x: { type: 'number' },
                y: { type: 'number' },
                button: { type: 'string', enum: ['left', 'right', 'middle'] },
                text: { type: 'string' },
                keys: { type: 'string' },
                times: { type: 'integer' },
              },
            },
            timeoutMs: { type: 'integer' },
            pollMs: { type: 'integer' },
          },
          timeoutMs: 600000,
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.waitFor(args) },
        }),

        defineTool({
          name: 'pc_app',
          description: 'List, launch, close, resize, minimize, maximize or restore applications (window verbs execute natively via Win32 MoveWindow/ShowWindow/WM_CLOSE).',
          parameters: {
            action: { type: 'string', required: true, enum: ['list', 'launch', 'close', 'resize', 'minimize', 'maximize', 'restore'] },
            app: { type: 'string' },
            args: { type: 'array', items: { type: 'string' } },
            target: { type: 'string' },
            width: { type: 'integer' },
            height: { type: 'integer' },
            x: { type: 'integer' },
            y: { type: 'integer' },
            activate: { type: 'boolean' },
          },
          output: { schema: OUTPUT_SCHEMA, render },
          async execute(args) { return core.appControl(args) },
        }),
      ]

      for (const tool of tools) {
        try {
          disposers.push(ctx.tools.register(tool))
        } catch (error) {
          core.log({ tool: 'register', name: tool && tool.name, error: String(error && error.message ? error.message : error) })
        }
      }
      return () => {
        for (const d of disposers) { try { d() } catch {} }
        try { stopIndicator() } catch {}
        core.dispose().catch(() => {})
      }
    }, 'win-tools: tools')
  } catch (error) {
    core.log({ tool: 'registration-failed', error: String(error && error.message ? error.message : error) })
    try { ctx?.logger?.warn?.('win-tools registration failed: ' + (error instanceof Error ? error.message : String(error))) } catch {}
  }
}
