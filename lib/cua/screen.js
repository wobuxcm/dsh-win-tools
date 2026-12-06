/**
 * Screen capture, unified coordinate mapping, in-memory Set-of-Mark annotation,
 * zoom-in coordinate grid, PNG encoding, and frame stability detection.
 *
 * Key upgrades over v0.2.3:
 *  - Every shot remembers `{ rect, width, height, displayWidth, displayHeight, scale }`
 *    so `resolvePoint(x, y, { coordSpace, screenshotId })` translates model-seen
 *    screenshot pixels OR normalized 0..1000 coordinates directly to exact physical
 *    desktop coordinates (handling DPI scaling & multi-monitor offsets).
 *  - Background window capture via `PrintWindow(PW_RENDERFULLCONTENT)` avoids
 *    stealing foreground focus when `captureMode: 'background'`.
 *  - Pure in-memory RGBA drawing (`drawMarksOnRgba` + `drawGridOnRgba`) replaces
 *    the ~3 s PowerShell `System.Drawing` call and returns the full `marks[]` table.
 *
 * @module dsh-win-tools/lib/cua/screen
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { PNG } from 'pngjs'
import {
  captureRegion,
  captureWindowBackground,
  findWindow,
  foregroundInfo,
  setForeground,
  sleep,
  virtualScreen,
  windowRect,
} from './native.js'

/** In-memory shot store: id -> full-res frame + coordinate mapping metadata. */
const SHOT_LIMIT = 12
const shots = new Map()
let shotSeq = 0
let latestShotId = null
let latestMarks = []

export function rememberShot(frame) {
  shotSeq += 1
  const id = `shot-${shotSeq}`
  shots.set(id, { ...frame, id, createdAt: Date.now() })
  latestShotId = id
  while (shots.size > SHOT_LIMIT) {
    const oldest = shots.keys().next().value
    shots.delete(oldest)
  }
  return id
}

export function getShot(id) {
  if (typeof id === 'string' && shots.has(id)) return shots.get(id)
  if (!id && latestShotId && shots.has(latestShotId)) return shots.get(latestShotId)
  return null
}

export function getLatestShotId() {
  return latestShotId
}

export function setLatestMarks(marks) {
  latestMarks = Array.isArray(marks) ? marks : []
}

export function getLatestMarks() {
  return latestMarks
}

export function findMark(markId) {
  const num = Number(markId)
  if (!Number.isFinite(num)) return null
  return latestMarks.find((m) => m.id === num) || null
}

/**
 * Translate coordinates from `screenshot` (pixels in the scaled PNG shown to the model),
 * `normalized` (0..1000 relative to the captured rect), or `physical` into exact
 * physical virtual-desktop coordinates for SendInput.
 *
 * @param {number} x
 * @param {number} y
 * @param {object} [opts]
 * @param {'screenshot'|'normalized'|'physical'} [opts.coordSpace='physical']
 * @param {string} [opts.screenshotId]
 * @returns {{x:number, y:number, coordSpace:string, screenshotId:string|null}}
 */
export function resolvePoint(x, y, opts = {}) {
  const space = String(opts.coordSpace || 'physical').toLowerCase()
  const nx = Number(x)
  const ny = Number(y)
  if (space === 'physical') {
    return { x: Math.round(nx), y: Math.round(ny), coordSpace: 'physical', screenshotId: null }
  }
  const shot = getShot(opts.screenshotId)
  if (!shot) {
    if (space === 'normalized') {
      const vs = virtualScreen()
      return {
        x: Math.round(vs.left + (nx / 1000) * vs.width),
        y: Math.round(vs.top + (ny / 1000) * vs.height),
        coordSpace: 'normalized',
        screenshotId: null,
      }
    }
    return { x: Math.round(nx), y: Math.round(ny), coordSpace: 'physical', screenshotId: null }
  }
  if (space === 'normalized') {
    return {
      x: Math.round(shot.rect.x + (nx / 1000) * shot.rect.w),
      y: Math.round(shot.rect.y + (ny / 1000) * shot.rect.h),
      coordSpace: 'normalized',
      screenshotId: shot.id,
    }
  }
  // 'screenshot' space: model saw an image scaled by `shot.scale` from `shot.rect`
  const scale = Number(shot.scale || 1)
  return {
    x: Math.round(shot.rect.x + nx / scale),
    y: Math.round(shot.rect.y + ny / scale),
    coordSpace: 'screenshot',
    screenshotId: shot.id,
  }
}

/**
 * Bilinear-rescale an RGBA frame to a target long edge.
 */
export function rescale(rgba, w, h, longEdge) {
  const target = Number.isFinite(longEdge) && longEdge > 0 ? Math.round(longEdge) : 0
  if (!target || (w <= target && h <= target)) return { rgba, width: w, height: h, scale: 1 }
  const ratio = Math.min(target / w, target / h)
  const nw = Math.max(1, Math.round(w * ratio))
  const nh = Math.max(1, Math.round(h * ratio))
  const out = new Uint8Array(nw * nh * 4)
  for (let y = 0; y < nh; y += 1) {
    const sy = Math.min(h - 1, (y + 0.5) / ratio - 0.5)
    const y0 = Math.max(0, Math.floor(sy))
    const y1 = Math.min(h - 1, y0 + 1)
    const fy = sy - y0
    for (let x = 0; x < nw; x += 1) {
      const sx = Math.min(w - 1, (x + 0.5) / ratio - 0.5)
      const x0 = Math.max(0, Math.floor(sx))
      const x1 = Math.min(w - 1, x0 + 1)
      const fx = sx - x0
      const i = (y * nw + x) * 4
      for (let c = 0; c < 3; c += 1) {
        const p00 = rgba[(y0 * w + x0) * 4 + c]
        const p01 = rgba[(y0 * w + x1) * 4 + c]
        const p10 = rgba[(y1 * w + x0) * 4 + c]
        const p11 = rgba[(y1 * w + x1) * 4 + c]
        out[i + c] = (p00 * (1 - fx) + p01 * fx) * (1 - fy) + (p10 * (1 - fx) + p11 * fx) * fy
      }
      out[i + 3] = 255
    }
  }
  return { rgba: out, width: nw, height: nh, scale: ratio }
}

/** Encode an RGBA frame as PNG (fast deflateLevel=3 for low latency). */
export function encodePng(rgba, w, h, deflateLevel = 3) {
  const png = new PNG({ width: w, height: h })
  png.data.set(rgba)
  return PNG.sync.write(png, { deflateLevel })
}

// ---------------------------------------------------------------- in-memory RGBA drawing (Set-of-Mark + Grid)

/** Compact 5x7 bitmap font for digits and basic punctuation (zero external dependencies). */
const FONT_5X7 = {
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  ',': [0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x08],
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
}

function setPixel(rgba, w, h, x, y, r, g, b, alpha = 1) {
  const ix = Math.round(x)
  const iy = Math.round(y)
  if (ix < 0 || iy < 0 || ix >= w || iy >= h) return
  const o = (iy * w + ix) * 4
  if (alpha >= 0.999) {
    rgba[o] = r
    rgba[o + 1] = g
    rgba[o + 2] = b
    rgba[o + 3] = 255
  } else {
    rgba[o] = Math.round(rgba[o] * (1 - alpha) + r * alpha)
    rgba[o + 1] = Math.round(rgba[o + 1] * (1 - alpha) + g * alpha)
    rgba[o + 2] = Math.round(rgba[o + 2] * (1 - alpha) + b * alpha)
    rgba[o + 3] = 255
  }
}

function fillRect(rgba, w, h, rx, ry, rw, rh, rgb, alpha = 1) {
  const x0 = Math.max(0, Math.round(rx))
  const y0 = Math.max(0, Math.round(ry))
  const x1 = Math.min(w, Math.round(rx + rw))
  const y1 = Math.min(h, Math.round(ry + rh))
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) setPixel(rgba, w, h, x, y, rgb[0], rgb[1], rgb[2], alpha)
  }
}

function strokeRect(rgba, w, h, rx, ry, rw, rh, thickness, rgb, alpha = 1) {
  const t = Math.max(1, thickness)
  fillRect(rgba, w, h, rx, ry, rw, t, rgb, alpha)
  fillRect(rgba, w, h, rx, ry + rh - t, rw, t, rgb, alpha)
  fillRect(rgba, w, h, rx, ry, t, rh, rgb, alpha)
  fillRect(rgba, w, h, rx + rw - t, ry, t, rh, rgb, alpha)
}

function drawText(rgba, w, h, text, x, y, rgb, scale = 1) {
  const s = String(text)
  let cx = Math.round(x)
  const cy = Math.round(y)
  for (const ch of s) {
    const glyph = FONT_5X7[ch]
    if (glyph) {
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row]
        for (let col = 0; col < 5; col += 1) {
          if (bits & (1 << (4 - col))) {
            fillRect(rgba, w, h, cx + col * scale, cy + row * scale, scale, scale, rgb, 1)
          }
        }
      }
    }
    cx += 6 * scale
  }
}

/**
 * Draw crisp Set-of-Mark bounding boxes and numbered badges onto an RGBA buffer copy.
 * Zero PowerShell, executes in <15ms on 1600px frames.
 */
export function drawMarksOnRgba(rgba, w, h, boxes) {
  const copy = new Uint8Array(rgba)
  const palette = [
    [255, 59, 48],   // red
    [0, 122, 255],   // blue
    [52, 199, 89],   // green
    [255, 149, 0],   // orange
    [175, 82, 222],  // purple
  ]
  for (let idx = 0; idx < boxes.length; idx += 1) {
    const b = boxes[idx]
    const color = palette[idx % palette.length]
    strokeRect(copy, w, h, b.x, b.y, b.w, b.h, 2, color, 0.92)
    const label = String(b.id)
    const bw = label.length * 6 + 6
    const bh = 11
    const bx = Math.max(0, Math.min(w - bw, b.x))
    const by = b.y >= bh ? b.y - bh : Math.max(0, Math.min(h - bh, b.y))
    fillRect(copy, w, h, bx, by, bw, bh, color, 0.95)
    drawText(copy, w, h, label, bx + 3, by + 2, [255, 255, 255], 1)
  }
  return copy
}

/**
 * Overlay a light pixel coordinate grid on an RGBA buffer copy (ideal for zoom-in crops).
 */
export function drawGridOnRgba(rgba, w, h, step = 100) {
  const copy = new Uint8Array(rgba)
  const gridStep = Math.max(40, Math.round(step))
  const lineRgb = [0, 210, 255]
  for (let x = gridStep; x < w; x += gridStep) {
    fillRect(copy, w, h, x, 0, 1, h, lineRgb, 0.35)
    fillRect(copy, w, h, x + 2, 2, String(x).length * 6 + 4, 11, [15, 20, 30], 0.78)
    drawText(copy, w, h, String(x), x + 4, 4, [255, 255, 255], 1)
  }
  for (let y = gridStep; y < h; y += gridStep) {
    fillRect(copy, w, h, 0, y, w, 1, lineRgb, 0.35)
    fillRect(copy, w, h, 2, y + 2, String(y).length * 6 + 4, 11, [15, 20, 30], 0.78)
    drawText(copy, w, h, String(y), 4, y + 4, [255, 255, 255], 1)
  }
  return copy
}

// ---------------------------------------------------------------- capture

/**
 * Capture the screen (or a window, or a rect) at full resolution.
 *
 * @param {object} options
 * @param {'screen'|'window'|'rect'} [options.target='screen']
 * @param {string|number} [options.window]
 * @param {number[]} [options.rect]
 * @param {boolean} [options.bringToFront=true]
 * @param {'auto'|'background'|'foreground'} [options.captureMode='auto']
 */
export function capture(options = {}) {
  const target = options.target === 'window' || options.target === 'rect' ? options.target : 'screen'
  const captureMode = String(options.captureMode || 'auto').toLowerCase()
  const vs = virtualScreen()
  let rect
  let foreground = foregroundInfo()
  const bringToFront = options.bringToFront !== false && captureMode !== 'background'

  if (target === 'window') {
    const win = findWindow(options.window)
    if (!win) return { ok: false, code: 'WINDOW_NOT_FOUND', message: `no window matches ${JSON.stringify(options.window)}` }

    // Background capture via PrintWindow(PW_RENDERFULLCONTENT) — no focus steal!
    if (captureMode === 'background' || (captureMode === 'auto' && options.bringToFront === false)) {
      const bg = captureWindowBackground(win.hwnd)
      if (bg && !bg.blank) {
        const screenshotId = rememberShot({ rgba: bg.rgba, width: bg.width, height: bg.height, rect: bg.rect, scale: 1 })
        return {
          ok: true,
          screenshotId,
          captureMethod: 'PrintWindow',
          width: bg.width,
          height: bg.height,
          rect: bg.rect,
          window: { id: Number(win.hwnd), title: win.title, process: win.process },
          foreground: foreground ? { title: foreground.title, pid: foreground.pid, process: foreground.process } : null,
        }
      }
      if (captureMode === 'background') {
        return {
          ok: false,
          code: 'BACKGROUND_CAPTURE_UNAVAILABLE',
          message: `PrintWindow returned blank/unavailable for "${win.title}" (minimized or protected); retry with captureMode="foreground"`,
        }
      }
    }

    const wr = windowRect(win.hwnd)
    if (!wr) return { ok: false, code: 'WINDOW_NOT_FOUND', message: 'window rect unavailable' }
    rect = wr
    if (bringToFront) {
      const fg = setForeground(win.hwnd)
      foreground = foregroundInfo()
      if (!fg.foreground) {
        // Fallback to PrintWindow instead of failing hard!
        const bg = captureWindowBackground(win.hwnd)
        if (bg && !bg.blank) {
          const screenshotId = rememberShot({ rgba: bg.rgba, width: bg.width, height: bg.height, rect: bg.rect, scale: 1 })
          return {
            ok: true,
            screenshotId,
            captureMethod: 'PrintWindow-fallback',
            width: bg.width,
            height: bg.height,
            rect: bg.rect,
            window: { id: Number(win.hwnd), title: win.title, process: win.process },
            foreground: foreground ? { title: foreground.title, pid: foreground.pid, process: foreground.process } : null,
          }
        }
        return {
          ok: false,
          code: 'FOREGROUND_FAILED',
          message: `could not bring "${win.title}" to foreground (current: "${foreground?.title ?? 'unknown'}")`,
        }
      }
    }
  } else if (target === 'rect') {
    const r = Array.isArray(options.rect) ? options.rect.map(Number) : null
    if (!r || r.length !== 4 || r.some((v) => !Number.isFinite(v))) {
      return { ok: false, code: 'INVALID_ARGS', message: 'rect must be [x, y, w, h] in physical pixels' }
    }
    rect = { x: r[0], y: r[1], w: Math.round(r[2]), h: Math.round(r[3]) }
    if (rect.w <= 0 || rect.h <= 0) return { ok: false, code: 'INVALID_ARGS', message: 'rect w/h must be positive' }
  } else {
    rect = { x: vs.left, y: vs.top, w: vs.width, h: vs.height }
  }

  const x1 = Math.max(vs.left, rect.x)
  const y1 = Math.max(vs.top, rect.y)
  const x2 = Math.min(vs.left + vs.width, rect.x + rect.w)
  const y2 = Math.min(vs.top + vs.height, rect.y + rect.h)
  const w = Math.max(1, Math.round(x2 - x1))
  const h = Math.max(1, Math.round(y2 - y1))

  let frame
  try {
    frame = captureRegion(x1, y1, w, h)
  } catch (error) {
    return { ok: false, code: 'CAPTURE_FAILED', message: String(error?.message ?? error) }
  }
  const screenshotId = rememberShot({ ...frame, rect: { x: x1, y: y1, w, h }, scale: 1 })
  return {
    ok: true,
    screenshotId,
    captureMethod: 'BitBlt',
    width: w,
    height: h,
    rect: { x: x1, y: y1, w, h },
    foreground: foreground ? { title: foreground.title, pid: foreground.pid, process: foreground.process } : null,
  }
}

/**
 * Produce the model-facing PNG for a capture result and record its scale factor
 * on the stored shot so `resolvePoint(..., { coordSpace: 'screenshot' })` matches 1:1.
 */
export function pngForShot(screenshotId, longEdge, opts = {}) {
  const shot = getShot(screenshotId)
  if (!shot) return null
  const scaled = rescale(shot.rgba, shot.width, shot.height, longEdge)
  shot.scale = scaled.scale
  shot.displayWidth = scaled.width
  shot.displayHeight = scaled.height

  let rgba = scaled.rgba
  if (opts.grid) {
    rgba = drawGridOnRgba(rgba, scaled.width, scaled.height, Number(opts.gridStep || 100))
  }
  if (Array.isArray(opts.marks) && opts.marks.length > 0) {
    rgba = drawMarksOnRgba(rgba, scaled.width, scaled.height, opts.marks)
  }
  return {
    png: encodePng(rgba, scaled.width, scaled.height),
    width: scaled.width,
    height: scaled.height,
    scale: scaled.scale,
  }
}

/**
 * Wait briefly until two consecutive screen frames settle (UI animation finished).
 */
export async function waitForStableFrame({ rect, maxWaitMs = 1000, intervalMs = 140, threshold = 0.005 } = {}) {
  const vs = virtualScreen()
  const r = rect || { x: vs.left, y: vs.top, w: vs.width, h: vs.height }
  const started = Date.now()
  let prev = null
  while (Date.now() - started < maxWaitMs) {
    let cur
    try {
      cur = captureRegion(r.x, r.y, Math.max(1, Math.min(r.w, vs.width)), Math.max(1, Math.min(r.h, vs.height)))
    } catch {
      return { settled: false, elapsedMs: Date.now() - started }
    }
    if (prev) {
      const diff = imageChangeRatio(cur, prev)
      if (diff >= 0 && diff <= threshold) {
        return { settled: true, elapsedMs: Date.now() - started, diff }
      }
    }
    prev = cur
    await sleep(intervalMs)
  }
  return { settled: false, elapsedMs: Date.now() - started }
}

// ---------------------------------------------------------------- probes

export function parseColor(color) {
  if (typeof color !== 'string') return null
  const hex = color.startsWith('#') ? color.slice(1) : color
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]
}

export function pixelMatches(frame, x, y, rgb, tolerance) {
  if (!frame) return false
  const { rgba, width, height, rect } = frame
  const px = Math.round(x) - rect.x
  const py = Math.round(y) - rect.y
  if (px < 0 || py < 0 || px >= width || py >= height) return false
  const i = (py * width + px) * 4
  const t = Number.isFinite(tolerance) ? Math.abs(tolerance) : 0
  return (
    Math.abs(rgba[i] - rgb[0]) <= t
    && Math.abs(rgba[i + 1] - rgb[1]) <= t
    && Math.abs(rgba[i + 2] - rgb[2]) <= t
  )
}

export function regionRatio(frame, region, rgb, tolerance) {
  if (!frame) return -1
  const { rgba, width, height, rect } = frame
  const [rx, ry, rw, rh] = region
  const x1 = Math.max(0, Math.round(rx) - rect.x)
  const y1 = Math.max(0, Math.round(ry) - rect.y)
  const x2 = Math.min(width, Math.round(rx + rw) - rect.x)
  const y2 = Math.min(height, Math.round(ry + rh) - rect.y)
  if (x2 <= x1 || y2 <= y1) return -1
  const t = Number.isFinite(tolerance) ? Math.abs(tolerance) : 0
  let hits = 0
  const total = (x2 - x1) * (y2 - y1)
  for (let y = y1; y < y2; y += 1) {
    for (let x = x1; x < x2; x += 1) {
      const i = (y * width + x) * 4
      if (
        Math.abs(rgba[i] - rgb[0]) <= t
        && Math.abs(rgba[i + 1] - rgb[1]) <= t
        && Math.abs(rgba[i + 2] - rgb[2]) <= t
      ) hits += 1
    }
  }
  return hits / total
}

export function imageChangeRatio(frame, baseline, region) {
  if (!frame || !baseline) return -1
  const { rgba, width, height } = frame
  const rect = frame.rect || { x: 0, y: 0 }
  const b = baseline
  if (b.width !== width || b.height !== height) return -1
  const x1 = Math.max(0, region ? Math.round(region[0]) - rect.x : 0)
  const y1 = Math.max(0, region ? Math.round(region[1]) - rect.y : 0)
  const x2 = Math.min(width, region ? Math.round(region[0] + region[2]) - rect.x : width)
  const y2 = Math.min(height, region ? Math.round(region[1] + region[3]) - rect.y : height)
  if (x2 <= x1 || y2 <= y1) return -1
  // Subsample large frames by 2x for fast settle checks
  const step = (x2 - x1) * (y2 - y1) > 400000 ? 2 : 1
  let diff = 0
  let total = 0
  for (let y = y1; y < y2; y += step) {
    for (let x = x1; x < x2; x += step) {
      total += 1
      const i = (y * width + x) * 4
      if (
        Math.abs(rgba[i] - b.rgba[i]) > 12
        || Math.abs(rgba[i + 1] - b.rgba[i + 1]) > 12
        || Math.abs(rgba[i + 2] - b.rgba[i + 2]) > 12
      ) diff += 1
    }
  }
  return total > 0 ? diff / total : 0
}

export function savePng(path, png) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, png)
  return path
}
