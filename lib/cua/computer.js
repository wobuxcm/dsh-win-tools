/**
 * Codex-grade Computer Use engine (`pc_computer`):
 *  - Unified coordinate space: `screenshot` (1:1 with the PNG shown to the model),
 *    `normalized` (0..1000), `physical`, or `markId` from Set-of-Mark annotations.
 *  - Action batching: execute `[click, type, key, scroll, drag, wait, ...]` in a
 *    single tool round-trip with emergency-stop checks between every step.
 *  - Act-then-Observe loop: settles briefly after the batch and returns a fresh
 *    screenshot (attached by index.js) + foreground metadata in the same response.
 *  - Zoom-in crop (`action: 'zoom'`) with optional pixel grid for tiny UI targets.
 *
 * @module dsh-win-tools/lib/cua/computer
 */
import * as native from './native.js'
import * as input from './input.js'
import * as screen from './screen.js'

function resolveTarget(step, defaults) {
  if (step.markId !== undefined && step.markId !== null) {
    const mark = screen.findMark(step.markId)
    if (!mark) return { error: { ok: false, code: 'MARK_NOT_FOUND', message: `markId ${step.markId} not found in latest annotated screenshot` } }
    return { x: mark.center[0], y: mark.center[1], coordSpace: 'mark', mark }
  }
  if (step.x === undefined || step.y === undefined) return { x: undefined, y: undefined, coordSpace: defaults.coordSpace }
  const space = step.coordSpace || defaults.coordSpace
  const resolved = screen.resolvePoint(step.x, step.y, {
    coordSpace: space,
    screenshotId: step.screenshotId || defaults.screenshotId,
  })
  return { x: resolved.x, y: resolved.y, coordSpace: resolved.coordSpace, screenshotId: resolved.screenshotId }
}

function resolveScrollDelta(step) {
  if (step.dx !== undefined || step.dy !== undefined) {
    return { dx: Number(step.dx || 0), dy: Number(step.dy || 0) }
  }
  const amount = Math.max(1, Math.min(20, Number(step.amount ?? 3)))
  const dir = String(step.direction || 'down').toLowerCase()
  if (dir === 'up') return { dx: 0, dy: -amount }
  if (dir === 'down') return { dx: 0, dy: amount }
  if (dir === 'left') return { dx: -amount, dy: 0 }
  if (dir === 'right') return { dx: amount, dy: 0 }
  return { dx: 0, dy: amount }
}

/**
 * Execute one or more Codex-style computer-use actions and optionally return a
 * post-action screenshot.
 *
 * @param {object} args
 * @param {object} deps - `{ isPaused, markActive, guardAtPoint, screenshot, annotatedScreen, log }`
 */
export async function runComputer(args = {}, deps = {}) {
  const {
    isPaused = () => false,
    markActive = () => {},
    guardAtPoint = async () => null,
    screenshot,
    annotatedScreen,
    log = () => {},
  } = deps

  // Normalize single-action shorthand or batch array
  const rawActions = Array.isArray(args.actions) && args.actions.length > 0
    ? args.actions
    : (args.action ? [args] : [{ action: 'screenshot' }])

  if (rawActions.length > 25) {
    return { ok: false, code: 'TOO_MANY_ACTIONS', message: 'maximum 25 actions per pc_computer call' }
  }

  // Default to 'screenshot' coordinate space if a screenshot exists, matching Codex UX
  const defaultCoordSpace = args.coordSpace || (screen.getLatestShotId() ? 'screenshot' : 'physical')
  const defaults = { coordSpace: defaultCoordSpace, screenshotId: args.screenshotId || null }

  // Optional targetWindow focus before running write actions
  let expectedFgPid = null
  let expectedFgTitle = null
  const stopOnWindowChange = args.stopOnWindowChange !== undefined
    ? Boolean(args.stopOnWindowChange)
    : Boolean(args.targetWindow)

  if (args.targetWindow && rawActions.some((a) => !['screenshot', 'zoom', 'wait'].includes(String(a.action || '').toLowerCase()))) {
    if (isPaused()) return { ok: false, code: 'PAUSED_BY_USER', message: 'operator pause active' }
    const win = native.findWindow(String(args.targetWindow))
    if (win) {
      native.setForeground(win.hwnd)
      await native.sleep(100)
      expectedFgPid = win.pid
      expectedFgTitle = win.title
    }
  } else if (stopOnWindowChange) {
    const initialFg = typeof deps.getForeground === 'function'
      ? deps.getForeground()
      : (native.nativeReady() ? native.foregroundInfo() : null)
    if (initialFg) {
      expectedFgPid = initialFg.pid
      expectedFgTitle = initialFg.title
    }
  }

  const results = []
  let didWrite = false
  let zoomShot = null

  for (let i = 0; i < rawActions.length; i += 1) {
    const step = rawActions[i] || {}
    const action = String(step.action || step.type || 'screenshot').toLowerCase().replace(/_/g, '-')

    if (action === 'screenshot') {
      results.push({ step: i, action: 'screenshot', ok: true })
      continue
    }

    if (action === 'zoom') {
      const r = Array.isArray(step.rect) && step.rect.length === 4 ? step.rect : null
      if (!r) return { ok: false, code: 'BAD_ARGS', step: i, message: 'zoom requires rect [x, y, w, h]' }
      const p1 = resolveTarget({ x: r[0], y: r[1], coordSpace: step.coordSpace, screenshotId: step.screenshotId }, defaults)
      const p2 = resolveTarget({ x: r[0] + r[2], y: r[1] + r[3], coordSpace: step.coordSpace, screenshotId: step.screenshotId }, defaults)
      const physRect = [p1.x, p1.y, Math.max(16, p2.x - p1.x), Math.max(16, p2.y - p1.y)]
      zoomShot = await screenshot({
        target: 'rect',
        rect: physRect,
        scale: Number(step.scale ?? args.scale ?? 1600),
        grid: step.grid !== false,
        gridStep: Number(step.gridStep ?? 80),
      })
      results.push({ step: i, action: 'zoom', ok: zoomShot?.ok === true, rect: physRect })
      continue
    }

    if (action === 'wait') {
      const ms = Math.max(10, Math.min(15000, Number(step.ms ?? step.durationMs ?? 500)))
      const chunks = Math.ceil(ms / 150)
      for (let c = 0; c < chunks; c += 1) {
        if (isPaused()) return { ok: false, code: 'PAUSED_BY_USER', step: i, results, message: 'paused during wait' }
        await native.sleep(Math.min(150, ms - c * 150))
      }
      results.push({ step: i, action: 'wait', ms, ok: true })
      continue
    }

    // All remaining actions mutate desktop state -> pause + window-drift + Sentinel guard
    if (isPaused()) {
      return { ok: false, code: 'PAUSED_BY_USER', step: i, results, message: 'operator pause active' }
    }

    if (stopOnWindowChange && i > 0 && expectedFgPid !== null) {
      const curFg = typeof deps.getForeground === 'function'
        ? deps.getForeground()
        : (native.nativeReady() ? native.foregroundInfo() : null)
      if (curFg && curFg.pid !== expectedFgPid) {
        return {
          ok: false,
          code: 'FOREGROUND_WINDOW_CHANGED',
          step: i,
          results,
          expectedWindow: { pid: expectedFgPid, title: expectedFgTitle },
          actualWindow: { pid: curFg.pid, title: curFg.title, process: curFg.process },
          message: `aborted remaining batch steps: foreground window switched from "${expectedFgTitle}" to "${curFg.title}"`,
        }
      }
    }

    const pt = resolveTarget(step, defaults)
    if (pt.error) return { ...pt.error, step: i, results }

    const guard = await guardAtPoint({
      action: `pc_computer ${action}`,
      x: pt.x,
      y: pt.y,
      extraTexts: [pt.mark?.name, step.text].filter(Boolean),
    })
    if (guard) return { ...guard, step: i, results }

    markActive(`computer:${action}`)
    didWrite = true

    if (action === 'click' || action === 'double-click' || action === 'triple-click' || action === 'right-click' || action === 'middle-click') {
      if (pt.x === undefined || pt.y === undefined) {
        return { ok: false, code: 'BAD_ARGS', step: i, results, message: `${action} requires x/y or markId` }
      }
      const button = action === 'right-click' ? 'right' : action === 'middle-click' ? 'middle' : (step.button || 'left')
      const count = action === 'triple-click' ? 3 : action === 'double-click' ? 2 : Number(step.clickCount || 1)
      const res = input.click(pt.x, pt.y, button, count, 40, step.modifiers || [])
      results.push({ step: i, action, ok: true, physical: [pt.x, pt.y], coordSpace: pt.coordSpace, cursor: res.cursor })
    } else if (action === 'move' || action === 'hover') {
      if (pt.x === undefined || pt.y === undefined) {
        return { ok: false, code: 'BAD_ARGS', step: i, results, message: `${action} requires x/y or markId` }
      }
      const cursor = input.move(pt.x, pt.y)
      results.push({ step: i, action: 'move', ok: true, physical: [pt.x, pt.y], cursor })
    } else if (action === 'mouse-down') {
      const res = input.mouseDown(pt.x, pt.y, step.button || 'left')
      results.push({ step: i, action, ok: true, cursor: res.cursor })
    } else if (action === 'mouse-up') {
      const res = input.mouseUp(pt.x, pt.y, step.button || 'left')
      results.push({ step: i, action, ok: true, cursor: res.cursor })
    } else if (action === 'drag') {
      const fromArr = Array.isArray(step.from) ? step.from : (pt.x !== undefined ? [pt.x, pt.y] : null)
      const toArr = Array.isArray(step.to) ? step.to : null
      if (!fromArr || !toArr) {
        return { ok: false, code: 'BAD_ARGS', step: i, results, message: 'drag requires from [x,y] and to [x,y]' }
      }
      const pf = Array.isArray(step.from)
        ? resolveTarget({ x: fromArr[0], y: fromArr[1], coordSpace: step.coordSpace, screenshotId: step.screenshotId }, defaults)
        : pt
      const pt2 = resolveTarget({ x: toArr[0], y: toArr[1], coordSpace: step.coordSpace, screenshotId: step.screenshotId }, defaults)
      const res = await input.drag([pf.x, pf.y], [pt2.x, pt2.y], Number(step.durationMs ?? 300), step.button || 'left')
      results.push({ step: i, action: 'drag', ok: true, from: [pf.x, pf.y], to: [pt2.x, pt2.y], cursor: res.cursor })
    } else if (action === 'scroll') {
      const { dx, dy } = resolveScrollDelta(step)
      const res = await input.scroll(dx, dy, pt.x, pt.y)
      results.push({ step: i, action: 'scroll', ok: true, dx, dy, physical: pt.x !== undefined ? [pt.x, pt.y] : null, cursor: res.cursor })
    } else if (action === 'type') {
      if (pt.x !== undefined && pt.y !== undefined) {
        input.click(pt.x, pt.y, 'left', 1)
        await native.sleep(60)
      }
      if (step.clear) {
        await input.keyPress('ctrl+a', 1)
        await native.sleep(30)
        await input.keyPress('backspace', 1)
        await native.sleep(30)
      }
      const res = await input.typeText(String(step.text ?? ''))
      if (step.enter) {
        await native.sleep(30)
        await input.keyPress('enter', 1)
      }
      results.push({ step: i, action: 'type', ok: true, typed: res.typed, enter: !!step.enter })
    } else if (action === 'key' || action === 'keypress' || action === 'press') {
      const res = await input.keyPress(String(step.keys || 'enter'), Number(step.times ?? 1))
      results.push({ step: i, action: 'key', ok: true, ...res })
    } else if (action === 'key-down') {
      const res = input.keyDown(String(step.keys || ''))
      results.push({ step: i, action: 'key-down', ok: true, ...res })
    } else if (action === 'key-up') {
      const res = input.keyUp(String(step.keys || ''))
      results.push({ step: i, action: 'key-up', ok: true, ...res })
    } else {
      return { ok: false, code: 'BAD_ACTION', step: i, results, message: `unsupported pc_computer action: ${action}` }
    }

    // Small human-like pacing between batched steps
    if (i + 1 < rawActions.length) {
      await native.sleep(Number(step.delayAfterMs ?? 60))
    }
  }

  // Settle briefly after write actions before observing updated screen
  let settleInfo = null
  if (didWrite && args.returnScreen !== false) {
    const settleMs = Number(args.settleMs ?? 250)
    if (settleMs > 0) await native.sleep(Math.min(2000, settleMs))
    if (args.waitStable !== false) {
      settleInfo = await screen.waitForStableFrame({ maxWaitMs: 700, intervalMs: 120 })
    }
  }

  let shot = zoomShot
  if (!shot && args.returnScreen !== false) {
    const shotOpts = {
      target: args.targetWindow ? 'window' : (args.target || 'screen'),
      window: args.targetWindow || args.window,
      rect: args.rect,
      scale: Number(args.scale ?? 1600),
      captureMode: args.captureMode || 'auto',
      bringToFront: args.bringToFront,
      grid: !!args.grid,
    }
    shot = args.annotate ? await annotatedScreen(shotOpts) : await screenshot(shotOpts)
  }

  const fg = native.foregroundInfo()
  log({
    tool: 'pc_computer',
    steps: results.length,
    ok: true,
    returnedScreen: Boolean(shot && shot.ok),
    foreground: fg?.title ?? null,
  })

  return {
    ok: true,
    steps: results,
    settle: settleInfo,
    foreground: fg ? { title: fg.title, pid: fg.pid, process: fg.process } : null,
    cursor: native.cursorPos(),
    ...(shot && shot.ok ? {
      path: shot.annotatedPath || shot.path,
      screenshotId: shot.screenshotId,
      width: shot.width,
      height: shot.height,
      sourceWidth: shot.sourceWidth,
      sourceHeight: shot.sourceHeight,
      scale: shot.scale,
      rect: shot.rect,
      coordHint: 'Pass coordinates in this screenshot pixel space (0..width, 0..height) with coordSpace="screenshot", or 0..1000 with coordSpace="normalized".',
      ...(shot.marks ? { marks: shot.marks } : {}),
    } : {}),
  }
}
