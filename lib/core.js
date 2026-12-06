/**
 * dsh-win-tools core (v0.3.0) — unified Codex-grade Desktop CUA + Muse-grade
 * Dual-Channel Browser Agent + Sentinel Safety/Handoff routing without DSH imports.
 *
 * Backends:
 *  - UIA structure/actions: agent-desktop native CLI
 *  - Desktop CUA (pixel input, batch actions, unified coords, background PrintWindow/GDI,
 *    in-memory Set-of-Mark, native monitors/windows/clipboard): lib/cua/*
 *  - Muse Browser Agent (Chrome MV3 extension Tab Group CDP + persistent Playwright): lib/browser/*
 *  - Sentinel Safety, Privacy Redaction & Human-in-the-Loop Handoff: lib/sentinel.js
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DEFAULT_BLACKLIST,
  blacklistHit,
  checkBlockedUrl,
  clearHandoff,
  guardAction,
  handoffStatus,
  redactSensitiveTree,
  requestHandoff,
  sentinelMode,
} from './sentinel.js'
import { runComputer } from './cua/computer.js'
import { BrowserManager } from './browser/manager.js'

export {
  DEFAULT_BLACKLIST,
  blacklistHit,
  checkBlockedUrl,
  clearHandoff,
  handoffStatus,
  redactSensitiveTree,
  sentinelMode,
}

const HOME = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
  ? process.env.DSH_HOME.trim()
  : join(homedir(), '.dsh')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

export const PATHS = {
  home: HOME,
  agentBin: process.env.PC_AGENT_BIN || join(ROOT, 'bin', 'agent-desktop-win32-x64.exe'),
  cuaDir: process.env.PC_CUA_DIR || join(HERE, 'cua'),
  browserJs: process.env.PC_BROWSER_JS || join(ROOT, 'bin', 'web.js'),
  extensionDir: join(ROOT, 'extension'),
  nodeBin: process.env.PC_NODE_BIN || (process.versions.electron ? 'node' : process.execPath),
  pauseFile: join(HOME, 'cua.stop'),
  activeFile: join(HOME, 'cua.active'),
  handoffFile: join(HOME, 'cua.handoff'),
  indicatorPid: join(HOME, 'indicator.pid'),
  logFile: join(HOME, 'win-tools.log'),
  shotDir: join(HOME, 'win-tools', 'shots'),
}

export function log(entry) {
  try {
    mkdirSync(dirname(PATHS.logFile), { recursive: true })
    writeFileSync(PATHS.logFile, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n', { flag: 'a' })
  } catch {}
}

export function isPaused() {
  return existsSync(PATHS.pauseFile)
}

export function setPaused(on) {
  if (on) {
    mkdirSync(dirname(PATHS.pauseFile), { recursive: true })
    writeFileSync(PATHS.pauseFile, 'paused by operator\n')
  } else {
    try { rmSync(PATHS.pauseFile, { force: true }) } catch {}
  }
  const state = isPaused()
  log({ tool: 'pc_pause', paused: state })
  return { ok: true, paused: state, file: PATHS.pauseFile }
}

export function markActive(tool) {
  try {
    mkdirSync(dirname(PATHS.activeFile), { recursive: true })
    writeFileSync(PATHS.activeFile, new Date().toISOString() + ' ' + String(tool || '') + '\n')
  } catch {}
}

function run(file, args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let settled = false
    const child = spawn(file, args, { windowsHide: true })
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      if (!settled) { settled = true; resolve({ code: -1, stdout: out, stderr: err + '\n[timeout]', timedOut: true }) }
    }, timeoutMs)
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => {
      clearTimeout(timer)
      if (!settled) { settled = true; resolve({ code: -1, stdout: out, stderr: String(e.message) }) }
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (!settled) { settled = true; resolve({ code, stdout: out, stderr: err }) }
    })
  })
}

async function runAgent(args, opts) {
  const res = await run(PATHS.agentBin, args, opts)
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean)
  let parsed = null
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { parsed = JSON.parse(lines[i]); break } catch {}
  }
  if (parsed) return parsed
  return { ok: false, code: 'CLI_OUTPUT', exitCode: res.code, raw: res.stdout.slice(0, 1500), stderr: res.stderr.slice(0, 800) }
}

async function cuaLib(name) {
  return import(pathToFileURL(join(PATHS.cuaDir, name + '.js')).href)
}

function normalizeWindowId(v) {
  const s = String(v).trim()
  return /^\d+$/.test(s) ? 'w-' + s : s
}

async function guardAtPoint({ action, x, y, extraTexts = [] } = {}) {
  const native = await cuaLib('native')
  const fg = native.nativeReady() ? native.foregroundInfo() : null
  let at = null
  try {
    if (native.nativeReady() && x !== undefined && y !== undefined) {
      at = native.windowAtPoint(Number(x), Number(y))
    }
  } catch {}
  return guardAction({
    action: action || 'desktop write',
    windowTitle: (at && at.title) || (fg && fg.title) || '',
    texts: [at && at.title, fg && fg.title, ...extraTexts],
    onTakeControl: (on) => setPaused(on),
    log,
  })
}

// ---------------------------------------------------------------- UIA (agent-desktop)

const SNAPSHOT_FLAGS = {
  app: (v) => ['--app', String(v)],
  windowId: (v) => ['--window-id', normalizeWindowId(v)],
  maxDepth: (v) => ['--max-depth', String(v)],
  surface: (v) => ['--surface', String(v)],
  root: (v) => ['--root', String(v)],
  waitFor: (v) => ['--wait-for', String(v)],
  timeoutMs: (v) => ['--timeout-ms', String(v)],
  interactiveOnly: () => ['--interactive-only'],
  skeleton: () => ['--skeleton'],
  compact: () => ['--compact'],
  includeBounds: () => ['--include-bounds'],
}

export async function snapshot(o = {}) {
  markActive('screen:snapshot')
  const args = ['snapshot']
  for (const [key, fn] of Object.entries(SNAPSHOT_FLAGS)) {
    if (o[key] !== undefined && o[key] !== null && o[key] !== false) args.push(...fn(o[key]))
  }
  const res = await runAgent(args, { timeoutMs: Number(o.timeoutMs ?? 6000) + 15000 })
  log({ tool: 'pc_snapshot', ok: res?.ok === true, surface: o.surface ?? 'window', interactiveOnly: !!o.interactiveOnly })
  return res
}

const REF_VERBS = new Set([
  'click', 'double-click', 'right-click', 'type', 'set-value', 'clear', 'press', 'focus',
  'select', 'toggle', 'check', 'uncheck', 'expand', 'collapse', 'scroll', 'scroll-to', 'hover',
])

export async function actByRef(o = {}) {
  const action = String(o.action || '')
  if (!REF_VERBS.has(action)) return { ok: false, code: 'BAD_ACTION', message: 'unsupported ref action: ' + action }
  if (isPaused()) return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause file present: ' + PATHS.pauseFile, file: PATHS.pauseFile }
  const blocked = await guardAtPoint({ action: `pc_act(ref) ${action}`, extraTexts: [o.text] })
  if (blocked) return blocked
  markActive('act:ref')
  const args = [action]
  if (action === 'press') {
    args.push(String(o.keys || 'return'))
  } else if (action === 'scroll') {
    args.push(String(o.ref))
    args.push('--direction', String(o.direction || 'down'))
    args.push('--amount', String(o.amount ?? 3))
  } else if (['scroll-to', 'hover', 'focus', 'toggle', 'check', 'uncheck', 'expand', 'collapse', 'click', 'double-click', 'right-click', 'clear'].includes(action)) {
    args.push(String(o.ref))
    if (o.headed) args.push('--headed')
  } else {
    args.push(String(o.ref))
    if (o.text !== undefined && o.text !== null) args.push(String(o.text))
  }
  if (o.timeoutMs) args.push('--timeout-ms', String(o.timeoutMs))
  const res = await runAgent(args, { timeoutMs: Number(o.timeoutMs ?? 8000) + 20000 })
  log({ tool: 'pc_act', mode: 'ref', action, ref: o.ref ?? null, ok: res?.ok === true })
  return res
}

// ---------------------------------------------------------------- Desktop CUA (point + Codex pc_computer)

export async function actByPoint(o = {}) {
  if (isPaused()) return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause file present: ' + PATHS.pauseFile, file: PATHS.pauseFile }
  const screen = await cuaLib('screen')
  const input = await cuaLib('input')

  let px = o.x !== undefined ? Number(o.x) : undefined
  let py = o.y !== undefined ? Number(o.y) : undefined
  let mark = null
  if (o.markId !== undefined && o.markId !== null) {
    mark = screen.findMark(o.markId)
    if (!mark) return { ok: false, code: 'MARK_NOT_FOUND', message: `markId ${o.markId} not found in latest annotated screenshot` }
    px = mark.center[0]
    py = mark.center[1]
  } else if (px !== undefined && py !== undefined && o.coordSpace && o.coordSpace !== 'physical') {
    const resolved = screen.resolvePoint(px, py, { coordSpace: o.coordSpace, screenshotId: o.screenshotId })
    px = resolved.x
    py = resolved.y
  }

  const blocked = await guardAtPoint({ action: `pc_act(point) ${o.action || 'click'}`, x: px, y: py, extraTexts: [mark?.name, o.text] })
  if (blocked) return blocked

  markActive('act:point')
  const action = String(o.action || 'click').toLowerCase().replace(/_/g, '-')
  if (action === 'click' || action === 'double-click' || action === 'triple-click' || action === 'right-click' || action === 'middle-click') {
    const button = action === 'right-click' ? 'right' : action === 'middle-click' ? 'middle' : (o.button || 'left')
    const count = action === 'triple-click' ? 3 : action === 'double-click' ? 2 : 1
    const res = input.click(px, py, button, count, 40, o.modifiers || [])
    log({ tool: 'pc_act', mode: 'point', action, x: px, y: py, ok: true })
    return { ok: true, action, physical: [px, py], cursor: res?.cursor ?? null }
  }
  if (action === 'move' || action === 'hover') {
    const res = input.move(px, py)
    return { ok: true, action: 'move', physical: [px, py], cursor: res }
  }
  if (action === 'mouse-down') {
    const res = input.mouseDown(px, py, o.button || 'left')
    return { ok: true, action, cursor: res?.cursor ?? null }
  }
  if (action === 'mouse-up') {
    const res = input.mouseUp(px, py, o.button || 'left')
    return { ok: true, action, cursor: res?.cursor ?? null }
  }
  if (action === 'drag') {
    let from = o.from
    let to = o.to
    if (o.coordSpace && o.coordSpace !== 'physical') {
      const f = screen.resolvePoint(from[0], from[1], { coordSpace: o.coordSpace, screenshotId: o.screenshotId })
      const t = screen.resolvePoint(to[0], to[1], { coordSpace: o.coordSpace, screenshotId: o.screenshotId })
      from = [f.x, f.y]
      to = [t.x, t.y]
    }
    const res = await input.drag(from, to, Number(o.durationMs ?? 300), o.button || 'left')
    return { ok: true, action, from, to, cursor: res?.cursor ?? null }
  }
  if (action === 'scroll') {
    const amount = Number(o.amount ?? 3)
    const dir = String(o.direction || 'down').toLowerCase()
    const dx = o.dx !== undefined ? Number(o.dx) : (dir === 'left' ? -amount : dir === 'right' ? amount : 0)
    const dy = o.dy !== undefined ? Number(o.dy) : (dir === 'up' ? -amount : dir === 'down' ? amount : 0)
    const res = await input.scroll(dx, dy, px, py)
    return { ok: true, action: 'scroll', dx, dy, cursor: res?.cursor ?? null }
  }
  if (action === 'type') {
    if (px !== undefined && py !== undefined) input.click(px, py, 'left', 1)
    const res = await input.typeText(String(o.text ?? ''))
    return { ok: true, action, typed: String(o.text ?? '').length, result: res ?? null }
  }
  return { ok: false, code: 'BAD_ACTION', message: 'unsupported point action: ' + action }
}

export async function computer(o = {}) {
  return runComputer(o, {
    isPaused,
    markActive,
    guardAtPoint,
    screenshot,
    annotatedScreen,
    log,
  })
}

export async function keyCombo(o = {}) {
  if (isPaused()) return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause file present: ' + PATHS.pauseFile, file: PATHS.pauseFile }
  const blocked = await guardAtPoint({ action: `pc_key ${o.keys || 'enter'}` })
  if (blocked) return blocked
  markActive('key')
  const input = await cuaLib('input')
  const res = await input.keyPress(String(o.keys || 'enter'), Number(o.times ?? 1))
  log({ tool: 'pc_key', keys: o.keys, ok: true })
  return { ok: true, ...res }
}

// ---------------------------------------------------------------- windows / screen

export async function listWindows(app) {
  const native = await cuaLib('native')
  const all = native.listWindows().map((w) => ({
    id: Number(w.hwnd), cliId: 'w-' + Number(w.hwnd), title: w.title, className: w.className, process: w.process, pid: w.pid,
    rect: w.rect ? [w.rect.x, w.rect.y, w.rect.w, w.rect.h] : null, isForeground: w.isForeground, isMinimized: w.isMinimized,
  }))
  const filtered = app ? all.filter((w) => String(w.process || '').toLowerCase().includes(String(app).toLowerCase())) : all
  return { ok: true, count: filtered.length, windows: filtered, foreground: native.foregroundInfo()?.title ?? null }
}

export async function focusWindow(target) {
  if (isPaused()) return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause file present: ' + PATHS.pauseFile, file: PATHS.pauseFile }
  markActive('window:focus')
  const native = await cuaLib('native')
  const win = native.findWindow(String(target))
  if (!win) return { ok: false, code: 'WINDOW_NOT_FOUND', message: 'no window matches ' + JSON.stringify(target) }
  const res = native.setForeground(win.hwnd)
  log({ tool: 'pc_window', action: 'focus', window: win.title, ok: res?.ok === true })
  return { ok: true, window: { id: Number(win.hwnd), title: win.title }, foreground: res?.foreground ?? null }
}

export async function screenshot(o = {}) {
  markActive('screen:capture')
  const screen = await cuaLib('screen')
  const shot = screen.capture({
    target: o.target || 'screen',
    rect: o.rect,
    window: o.window,
    bringToFront: o.bringToFront,
    captureMode: o.captureMode || 'auto',
  })
  if (!shot?.ok) return shot ?? { ok: false, code: 'CAPTURE_FAILED' }
  const encoded = screen.pngForShot(shot.screenshotId, Number(o.scale ?? 1280), {
    grid: Boolean(o.grid),
    gridStep: o.gridStep,
  })
  if (!encoded?.png) return { ok: false, code: 'SHOT_EXPIRED' }
  mkdirSync(PATHS.shotDir, { recursive: true })
  const out = o.out && String(o.out).trim() !== '' ? String(o.out) : join(PATHS.shotDir, 'win-' + Date.now() + '.png')
  screen.savePng(out, encoded.png)
  log({ tool: 'pc_screen', target: o.target || 'screen', method: shot.captureMethod || 'BitBlt', path: out, width: encoded.width, height: encoded.height })
  return {
    ok: true,
    path: out,
    screenshotId: shot.screenshotId,
    captureMethod: shot.captureMethod || 'BitBlt',
    width: encoded.width,
    height: encoded.height,
    sourceWidth: shot.width,
    sourceHeight: shot.height,
    scale: encoded.scale,
    rect: shot.rect,
    foreground: shot.foreground?.title ?? null,
  }
}

function collectBoxes(node, out) {
  if (!node) return
  const b = node.bounds
  if (node.ref_id && b && Number(b.width) > 1 && Number(b.height) > 1) {
    out.push({ ref: node.ref_id, role: node.role, name: node.name || '', x: Number(b.x), y: Number(b.y), w: Number(b.width), h: Number(b.height) })
  }
  for (const child of node.children || []) collectBoxes(child, out)
}

/**
 * Capture screenshot + pure in-memory Set-of-Mark boxes (zero PowerShell!) and
 * return the full `marks[]` mapping so the caller can act directly by `markId` or `@ref`.
 */
export async function annotatedScreen(o = {}) {
  markActive('screen:annotate')
  const screen = await cuaLib('screen')
  const shot = screen.capture({
    target: o.target || 'screen',
    rect: o.rect,
    window: o.window,
    bringToFront: o.bringToFront,
    captureMode: o.captureMode || 'auto',
  })
  if (!shot || !shot.ok) return shot ?? { ok: false, code: 'CAPTURE_FAILED' }

  const snapArgs = ['snapshot', '--interactive-only', '--include-bounds', '--timeout-ms', String(o.timeoutMs ?? 6000)]
  if (shot.window?.id) snapArgs.push('--window-id', 'w-' + shot.window.id)
  const snap = await runAgent(snapArgs, { timeoutMs: Number(o.timeoutMs ?? 6000) + 15000 })
  const rawBoxes = []
  collectBoxes(snap && snap.data && snap.data.tree, rawBoxes)

  const longEdge = Number(o.scale ?? 1280)
  const ratio = longEdge > 0 && (shot.width > longEdge || shot.height > longEdge)
    ? Math.min(longEdge / shot.width, longEdge / shot.height)
    : 1

  const rectX = shot.rect?.x ?? 0
  const rectY = shot.rect?.y ?? 0
  const maxMarks = Math.max(10, Math.min(120, Number(o.maxMarks ?? 80)))

  const marks = []
  const drawBoxes = []
  for (const b of rawBoxes) {
    if (marks.length >= maxMarks) break
    const relX = b.x - rectX
    const relY = b.y - rectY
    if (relX + b.w < 0 || relY + b.h < 0 || relX > shot.width || relY > shot.height) continue
    const id = marks.length + 1
    const sx = Math.round(relX * ratio)
    const sy = Math.round(relY * ratio)
    const sw = Math.max(2, Math.round(b.w * ratio))
    const sh = Math.max(2, Math.round(b.h * ratio))
    drawBoxes.push({ id, x: sx, y: sy, w: sw, h: sh })
    marks.push({
      id,
      ref: b.ref,
      role: b.role,
      name: String(b.name || '').slice(0, 80),
      center: [Math.round(b.x + b.w / 2), Math.round(b.y + b.h / 2)],
      shotCenter: [Math.round(sx + sw / 2), Math.round(sy + sh / 2)],
    })
  }

  screen.setLatestMarks(marks)
  const encoded = screen.pngForShot(shot.screenshotId, longEdge, { grid: Boolean(o.grid), marks: drawBoxes })
  if (!encoded?.png) return { ok: false, code: 'SHOT_EXPIRED' }
  mkdirSync(PATHS.shotDir, { recursive: true })
  const out = o.out && String(o.out).trim() !== '' ? String(o.out) : join(PATHS.shotDir, 'win-' + Date.now() + '-annotated.png')
  screen.savePng(out, encoded.png)

  log({ tool: 'pc_screen', annotate: true, marks: marks.length, ok: true })
  return {
    ok: true,
    path: out,
    annotatedPath: out,
    screenshotId: shot.screenshotId,
    captureMethod: shot.captureMethod || 'BitBlt',
    width: encoded.width,
    height: encoded.height,
    sourceWidth: shot.width,
    sourceHeight: shot.height,
    scale: encoded.scale,
    rect: shot.rect,
    foreground: shot.foreground?.title ?? null,
    boxes: marks.length,
    marks,
  }
}

// ---------------------------------------------------------------- Muse Dual-Channel Browser

let browserManager = null

export function getBrowserManager() {
  if (!browserManager) {
    browserManager = new BrowserManager({
      homeDir: PATHS.home,
      shotDir: PATHS.shotDir,
      isPaused,
      setPaused,
      markActive,
      log,
    })
  }
  return browserManager
}

export async function startBrowserBridge() {
  return getBrowserManager().ensureBridge()
}

export async function browserTabs(o = {}) {
  return getBrowserManager().tabsOp(o)
}

export async function browserSnapshot(o = {}) {
  return getBrowserManager().snapshot(o)
}

export async function browserAct(o = {}) {
  return getBrowserManager().act(o)
}

export async function browser(o = {}) {
  if (o.legacyCli) {
    const op = String(o.op || 'title')
    const url = String(o.url || '')
    if (!url) return { ok: false, code: 'BAD_ARGS', message: 'url is required' }
    const args = [PATHS.browserJs, op, url]
    if (o.arg !== undefined && o.arg !== null && String(o.arg) !== '') args.push(String(o.arg))
    if (o.profile) args.push('--profile', String(o.profile))
    if (o.cdp) args.push('--cdp', String(o.cdp))
    if (o.headful) args.push('--headful')
    if (o.wait != null) args.push('--wait', String(o.wait))
    const res = await run(PATHS.nodeBin, args, { timeoutMs: Number(o.timeoutMs ?? 60000) })
    const text = res.stdout.trim()
    try { return JSON.parse(text) } catch {}
    return { ok: res.code === 0, exitCode: res.code, stdout: text.slice(0, 3000), stderr: res.stderr.slice(0, 800) }
  }
  return getBrowserManager().legacyBrowserOp(o)
}

export async function handoff(o = {}) {
  const action = String(o.action || 'request').toLowerCase()
  if (action === 'status') return handoffStatus()
  if (action === 'clear' || action === 'resume') return clearHandoff()
  return requestHandoff({
    reason: o.reason,
    instructions: o.instructions,
    timeoutMs: o.timeoutMs,
    wait: o.wait !== false,
    log,
  })
}

export async function dispose() {
  if (browserManager) {
    await browserManager.dispose().catch(() => {})
    browserManager = null
  }
}

// ---------------------------------------------------------------- wait / app

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function parseColor(input) {
  const m = String(input || '').trim().replace(/^#/, '')
  if (!/^[0-9a-fA-F]{6}$/.test(m)) return null
  return { r: parseInt(m.slice(0, 2), 16), g: parseInt(m.slice(2, 4), 16), b: parseInt(m.slice(4, 6), 16) }
}

function colorNear(rgba, offset, color, tol) {
  return Math.abs(rgba[offset] - color.r) <= tol && Math.abs(rgba[offset + 1] - color.g) <= tol && Math.abs(rgba[offset + 2] - color.b) <= tol
}

async function checkCondition(cond) {
  if (!cond || typeof cond !== 'object') return false
  const native = await cuaLib('native')
  if (cond.window_title_contains && cond.window_title_contains.pattern) {
    const pattern = String(cond.window_title_contains.pattern).toLowerCase()
    return native.listWindows().some((w) => String(w.title || '').toLowerCase().includes(pattern))
  }
  if (cond.pixel_matches) {
    const p = cond.pixel_matches
    const color = parseColor(p.color)
    if (!color || p.x === undefined || p.y === undefined) return false
    const frame = native.captureRegion(Number(p.x), Number(p.y), 1, 1)
    return colorNear(frame.rgba, 0, color, Number(p.tolerance ?? 16))
  }
  if (cond.region_ratio) {
    const r = cond.region_ratio
    const color = parseColor(r.color)
    if (!color || !Array.isArray(r.rect) || r.rect.length !== 4) return false
    const [x, y, w, h] = r.rect.map(Number)
    const frame = native.captureRegion(x, y, w, h)
    let hits = 0
    for (let i = 0; i < frame.width * frame.height; i += 1) if (colorNear(frame.rgba, i * 4, color, Number(r.tolerance ?? 16))) hits += 1
    return hits / (frame.width * frame.height) >= Number(r.minRatio ?? 0.5)
  }
  return false
}

export async function waitFor(o = {}) {
  if (isPaused()) return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause file present', file: PATHS.pauseFile }
  if (o.action) markActive('wait:armed')
  const timeoutMs = Math.max(1, Math.min(Number(o.timeoutMs ?? 30000), 600000))
  const pollMs = Math.max(30, Math.min(Number(o.pollMs ?? 120), 5000))
  const started = Date.now()
  let baseline = null
  try {
    while (Date.now() - started < timeoutMs) {
      if (isPaused()) return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause file present', file: PATHS.pauseFile }
      const ic = o.condition && o.condition.image_changed
      if (ic) {
        const rect = Array.isArray(ic.rect) && ic.rect.length === 4 ? ic.rect.map(Number) : null
        if (!rect) return { ok: false, code: 'BAD_ARGS', message: 'image_changed requires rect [x,y,w,h]' }
        const nativeMod = await cuaLib('native')
        const frame = nativeMod.captureRegion(rect[0], rect[1], rect[2], rect[3])
        if (!baseline) { baseline = frame; await sleep(pollMs); continue }
        const ratio = frameDiff(baseline, frame, Number(ic.tolerance ?? 24))
        if (ratio >= Number(ic.minChangeRatio ?? 0.02)) {
          const acted = o.action ? await actByPoint({ ...o.action, action: o.action.action || o.action.type }) : null
          log({ tool: 'pc_wait', matched: true, changeRatio: ratio })
          return { ok: true, matched: true, changeRatio: ratio, elapsedMs: Date.now() - started, ...(acted ? { action: acted } : {}) }
        }
        await sleep(pollMs)
        continue
      }
      if (await checkCondition(o.condition)) {
        if (!o.action) return { ok: true, matched: true, elapsedMs: Date.now() - started }
        const acted = await actByPoint({ ...o.action, action: o.action.action || o.action.type })
        log({ tool: 'pc_wait', matched: true, action: o.action?.action ?? o.action?.type ?? null, elapsedMs: Date.now() - started })
        return { ok: true, matched: true, elapsedMs: Date.now() - started, action: acted }
      }
      await sleep(pollMs)
    }
  } catch (error) {
    return { ok: false, code: 'WAIT_ERROR', message: String(error?.message ?? error) }
  }
  log({ tool: 'pc_wait', matched: false, timeoutMs })
  return { ok: false, code: 'TIMEOUT', elapsedMs: Date.now() - started, condition: o.condition ?? null }
}

const PS_UTF8 = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;'

async function runPowerShell(script, timeoutMs = 20000) {
  const res = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', PS_UTF8 + script], { timeoutMs })
  return { code: res.code, out: String(res.stdout || '').trim(), err: String(res.stderr || '').trim() }
}

export async function appControl(o = {}) {
  const action = String(o.action || 'list')
  if (action !== 'list' && isPaused()) return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause file present', file: PATHS.pauseFile }
  if (action !== 'list') markActive('app:' + action)
  const app = o.app ? String(o.app) : ''
  try {
    const native = await cuaLib('native')
    if (action === 'list') {
      if (native.nativeReady()) {
        const wins = native.listWindows()
        return { ok: true, count: wins.length, apps: wins.map((w) => ({ process: w.process, pid: w.pid, title: w.title, id: Number(w.hwnd) })) }
      }
      const ps = "Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object ProcessName,Id,MainWindowTitle | ConvertTo-Json -Compress"
      const r = await runPowerShell(ps)
      let list = []
      try { list = JSON.parse(r.out || '[]') } catch {}
      if (!Array.isArray(list)) list = [list]
      return { ok: true, count: list.length, apps: list.map((x) => ({ process: x.ProcessName, pid: x.Id, title: x.MainWindowTitle })) }
    }
    if (action === 'launch') {
      if (!app) return { ok: false, code: 'BAD_ARGS', message: 'app is required' }
      const args = Array.isArray(o.args) ? o.args : []
      const argLine = args.map((a) => '"' + String(a).replace(/"/g, '') + '"').join(' ')
      const ps = '$p = Start-Process -FilePath ' + JSON.stringify(app) + (argLine ? ' -ArgumentList ' + argLine : '') + ' -PassThru; $p.Id'
      const r = await runPowerShell(ps, 30000)
      const pid = Number(String(r.out || '').trim().split(/\s+/).pop())
      let window = null
      for (let i = 0; i < 40 && o.activate !== false; i += 1) {
        await sleep(250)
        const base = app.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase()
        const wins = native.listWindows().filter((w) => w.pid === pid || (base !== '' && (String(w.process || '').toLowerCase().includes(base) || String(w.title || '').toLowerCase().includes(base))))
        if (wins.length > 0) { window = wins[0]; break }
      }
      log({ tool: 'pc_app', action: 'launch', app, pid })
      return { ok: true, action: 'launch', pid: Number.isFinite(pid) ? pid : null, window: window ? { id: Number(window.hwnd), title: window.title } : null }
    }
    const win = o.target ? native.findWindow(String(o.target)) : null
    if (action === 'close') {
      if (win) {
        const ok = native.closeWindow(win.hwnd)
        return { ok, action: 'close', window: { id: Number(win.hwnd), title: win.title } }
      }
      if (!app) return { ok: false, code: 'BAD_ARGS', message: 'target or app is required' }
      const r = await runPowerShell('Stop-Process -Name ' + JSON.stringify(app.replace(/\.exe$/i, '')) + ' -Force -ErrorAction SilentlyContinue; "done"')
      return { ok: r.code === 0, action: 'close', app, detail: r.out }
    }
    if (action === 'minimize' || action === 'maximize' || action === 'restore' || action === 'resize') {
      if (!win) return { ok: false, code: 'WINDOW_NOT_FOUND', message: 'no window matches ' + JSON.stringify(o.target) }
      if (action === 'resize') {
        const w = Math.max(100, Number(o.width ?? 800))
        const h = Math.max(100, Number(o.height ?? 600))
        const x = o.x !== undefined && o.x !== null ? Number(o.x) : Number(win.rect?.x ?? 100)
        const y = o.y !== undefined && o.y !== null ? Number(o.y) : Number(win.rect?.y ?? 100)
        const ok = native.moveWindow(win.hwnd, x, y, w, h)
        return { ok, action: 'resize', window: { id: Number(win.hwnd), title: win.title }, rect: [x, y, w, h] }
      }
      const cmd = action === 'minimize' ? 6 : action === 'maximize' ? 3 : 9
      const ok = native.showWindow(win.hwnd, cmd)
      log({ tool: 'pc_app', action, window: win.title })
      return { ok, action, window: { id: Number(win.hwnd), title: win.title } }
    }
    return { ok: false, code: 'BAD_ACTION', message: 'unsupported action: ' + action }
  } catch (error) {
    return { ok: false, code: 'APP_ERROR', message: String(error?.message ?? error) }
  }
}

export async function status() {
  const [agent, browserState] = await Promise.all([
    runAgent(['status'], { timeoutMs: 15000 }),
    getBrowserManager().status().catch(() => null),
  ])
  const native = await cuaLib('native')
  return {
    ...agent,
    pluginVersion: '0.3.3',
    nativeReady: native.nativeReady(),
    sentinelMode: sentinelMode(),
    paused: isPaused(),
    handoff: handoffStatus(),
    browser: browserState,
  }
}

function frameDiff(a, b, tol) {
  if (!a || !b || a.width !== b.width || a.height !== b.height) return 1
  const n = a.width * a.height
  let diff = 0
  for (let i = 0; i < n; i += 1) {
    const o = i * 4
    if (Math.abs(a.rgba[o] - b.rgba[o]) > tol || Math.abs(a.rgba[o + 1] - b.rgba[o + 1]) > tol || Math.abs(a.rgba[o + 2] - b.rgba[o + 2]) > tol) diff += 1
  }
  return diff / n
}

// ---------------------------------------------------------------- native clipboard / display / notify

export async function clipboard(o = {}) {
  const mode = String(o.mode || 'get')
  const native = await cuaLib('native')
  if (native.nativeReady()) {
    try {
      if (mode === 'get') {
        return { ok: true, mode: 'get', text: native.getClipboardText(), native: true }
      }
      const text = String(o.text ?? '')
      native.setClipboardText(text)
      log({ tool: 'pc_clipboard', mode: 'set', length: text.length, native: true })
      return { ok: true, mode: 'set', length: text.length, native: true }
    } catch {}
  }
  // PowerShell fallback
  if (mode === 'get') {
    const r = await runPowerShell("$t = Get-Clipboard -Raw; if ($null -eq $t) { '' } else { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t)) }")
    let text = ''
    try { text = Buffer.from(String(r.out || '').trim(), 'base64').toString('utf8') } catch {}
    return { ok: r.code === 0, mode: 'get', text, ...(r.err ? { detail: r.err } : {}) }
  }
  const text = String(o.text ?? '')
  const b64 = Buffer.from(text, 'utf8').toString('base64')
  const ps = "Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "'))); 'ok'"
  const r = await runPowerShell(ps)
  log({ tool: 'pc_clipboard', mode: 'set', length: text.length })
  return { ok: r.code === 0, mode: 'set', length: text.length, detail: r.out || r.err }
}

export async function display() {
  const native = await cuaLib('native')
  if (native.nativeReady()) {
    try {
      const info = native.listMonitors()
      return { ok: true, native: true, ...info }
    } catch {}
  }
  const ps = [
    "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class WIN_TOOLS_DPI { [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); }'",
    '[WIN_TOOLS_DPI]::SetProcessDPIAware() | Out-Null',
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$g=[System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)',
    '$dpi=[double]$g.DpiX',
    '$screens=[System.Windows.Forms.Screen]::AllScreens | ForEach-Object { [pscustomobject]@{ device=$_.DeviceName; primary=$_.Primary; x=$_.Bounds.X; y=$_.Bounds.Y; width=$_.Bounds.Width; height=$_.Bounds.Height } }',
    '[pscustomobject]@{ dpi=$dpi; monitors=@($screens) } | ConvertTo-Json -Compress -Depth 4',
  ].join('; ')
  const r = await runPowerShell(ps)
  try {
    const data = JSON.parse(r.out)
    return { ok: true, dpi: data.dpi, monitors: Array.isArray(data.monitors) ? data.monitors : [data.monitors] }
  } catch {
    return { ok: false, code: 'DISPLAY_ERROR', detail: r.err || r.out }
  }
}

export async function notify(o = {}) {
  const title = String(o.title || 'DSH')
  const message = String(o.message || '')
  const b64t = Buffer.from(title, 'utf8').toString('base64')
  const b64m = Buffer.from(message, 'utf8').toString('base64')
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    "$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64t + "'))",
    "$m=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64m + "'))",
    '$n=New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon=[System.Drawing.SystemIcons]::Information',
    '$n.Visible=$true',
    '$n.BalloonTipTitle=$t',
    '$n.BalloonTipText=$m',
    '$n.ShowBalloonTip(3000)',
    'Start-Sleep -Seconds 4',
    '$n.Visible=$false',
    '$n.Dispose()',
    "'ok'",
  ].join('; ')
  const r = await runPowerShell(ps, 15000)
  log({ tool: 'pc_notify', ok: r.code === 0 })
  return { ok: r.code === 0, title, detail: r.out || r.err }
}

// ---------------------------------------------------------------- find / read

export async function findElements(o = {}) {
  const a = ['find']
  if (o.app) a.push('--app', String(o.app))
  if (o.windowId) a.push('--window-id', normalizeWindowId(o.windowId))
  if (o.role) a.push('--role', String(o.role))
  if (o.name) a.push('--name', String(o.name))
  if (o.value) a.push('--value', String(o.value))
  if (o.text) a.push('--text', String(o.text))
  if (o.timeoutMs) a.push('--timeout-ms', String(o.timeoutMs))
  const res = await runAgent(a, { timeoutMs: Number(o.timeoutMs ?? 15000) + 15000 })
  log({ tool: 'pc_find', role: o.role ?? null, name: o.name ?? null, ok: res?.ok === true })
  return res
}

export async function readElement(o = {}) {
  const ref = String(o.ref || '')
  if (!ref) return { ok: false, code: 'BAD_ARGS', message: 'ref is required' }
  const what = String(o.what || 'text')
  const states = ['visible', 'enabled', 'checked', 'focused', 'expanded', 'selected']
  const a = states.includes(what) ? ['is', ref, '--property', what] : ['get', ref, '--property', what]
  const res = await runAgent(a, { timeoutMs: Number(o.timeoutMs ?? 8000) + 12000 })
  log({ tool: 'pc_read', ref, what, ok: res?.ok === true })
  return res
}
