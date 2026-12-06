/**
 * Input injection for dsh-win-tools: SendInput only, absolute virtual-desktop coordinates.
 *
 * Full Codex Computer Use action primitives:
 *  - move, click (1x / 2x / 3x + optional modifier keys), mouseDown, mouseUp
 *  - drag (ease-in-out interpolated motion)
 *  - scroll (vertical & horizontal wheel at optional (x, y))
 *  - keyPress, keyDown, keyUp (extended-key aware)
 *  - typeText (KEYEVENTF_UNICODE with real VK_RETURN newlines)
 *
 * @module dsh-win-tools/lib/cua/input
 */
import {
  CONST,
  cursorPos,
  keyInput,
  mouseButtonInput,
  mouseMoveInput,
  sendInput,
  sleep,
  unicodeInput,
} from './native.js'

/** Map of key names to virtual-key codes. */
const VK = {
  backspace: 0x08, tab: 0x09, enter: 0x0d, return: 0x0d, shift: 0x10, ctrl: 0x11, control: 0x11,
  alt: 0x12, menu: 0x12, pause: 0x13, capslock: 0x14, esc: 0x1b, escape: 0x1b, space: 0x20,
  pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24, left: 0x25, up: 0x26, right: 0x27, down: 0x28,
  printscreen: 0x2c, insert: 0x2d, delete: 0x2e, del: 0x2e, win: 0x5b, super: 0x5b, cmd: 0x5b, meta: 0x5b, apps: 0x5d,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75, f7: 0x76, f8: 0x77, f9: 0x78,
  f10: 0x79, f11: 0x7a, f12: 0x7b, f13: 0x7c, f14: 0x7d, f15: 0x7e, f16: 0x7f, f17: 0x80,
  f18: 0x81, f19: 0x82, f20: 0x83, f21: 0x84, f22: 0x85, f23: 0x86, f24: 0x87,
  numlock: 0x90, scrolllock: 0x91,
  semicolon: 0xba, equal: 0xbb, equals: 0xbb, plus: 0xbb, comma: 0xbc, minus: 0xbd,
  period: 0xbe, dot: 0xbe, slash: 0xbf, backquote: 0xc0, grave: 0xc0,
  bracketleft: 0xdb, backslash: 0xdc, bracketright: 0xdd, quote: 0xde,
}

const BUTTONS = {
  left: { down: CONST.MOUSEEVENTF_LEFTDOWN, up: CONST.MOUSEEVENTF_LEFTUP },
  right: { down: CONST.MOUSEEVENTF_RIGHTDOWN, up: CONST.MOUSEEVENTF_RIGHTUP },
  middle: { down: CONST.MOUSEEVENTF_MIDDLEDOWN, up: CONST.MOUSEEVENTF_MIDDLEUP },
}

/**
 * Parse a key combo string ("ctrl+shift+tab", "enter", "a") to VK codes.
 * @param {string} keys
 * @returns {Array<number>} in modifier-first order.
 */
export function parseKeys(keys) {
  if (typeof keys !== 'string' || keys.trim() === '') throw new Error('keys must be a non-empty string')
  const parts = keys.split('+').map((part) => part.trim().toLowerCase()).filter((part) => part !== '')
  if (parts.length === 0) throw new Error('keys parsed to nothing')
  const out = []
  for (const part of parts) {
    if (part.length === 1 && /[a-z0-9]/i.test(part)) {
      out.push(part.toUpperCase().charCodeAt(0))
    } else if (VK[part] !== undefined) {
      out.push(VK[part])
    } else {
      throw new Error(`unknown key "${part}"`)
    }
  }
  return out
}

/** Move the cursor to a physical point (absolute SendInput). */
export function move(x, y) {
  sendInput([mouseMoveInput(x, y)])
  return cursorPos()
}

/** Press and hold a mouse button at a physical point (optional x/y moves first). */
export function mouseDown(x, y, button = 'left') {
  const b = BUTTONS[button] ?? BUTTONS.left
  if (Number.isFinite(x) && Number.isFinite(y)) move(x, y)
  const sent = sendInput([mouseButtonInput(b.down)])
  return { cursor: cursorPos(), sent }
}

/** Release a mouse button at a physical point (optional x/y moves first). */
export function mouseUp(x, y, button = 'left') {
  const b = BUTTONS[button] ?? BUTTONS.left
  if (Number.isFinite(x) && Number.isFinite(y)) move(x, y)
  const sent = sendInput([mouseButtonInput(b.up)])
  return { cursor: cursorPos(), sent }
}

/**
 * Click at a physical point (1x / 2x / 3x), optionally holding modifier keys (e.g. ['ctrl']).
 * @param {number} x
 * @param {number} y
 * @param {string} [button='left']
 * @param {number} [clickCount=1]
 * @param {number} [delayMs=40]
 * @param {string[]} [modifiers]
 */
export function click(x, y, button = 'left', clickCount = 1, delayMs = 40, modifiers = []) {
  const b = BUTTONS[button] ?? BUTTONS.left
  const modCodes = []
  if (Array.isArray(modifiers)) {
    for (const m of modifiers) {
      for (const vk of parseKeys(String(m))) modCodes.push(vk)
    }
  }

  move(x, y)
  for (const vk of modCodes) sendInput([keyInput(vk, false)])

  const count = Math.max(1, Math.min(3, Math.round(clickCount) || 1))
  let sent = 0
  try {
    for (let i = 0; i < count; i += 1) {
      sent += sendInput([mouseButtonInput(b.down), mouseButtonInput(b.up)])
      if (i + 1 < count && delayMs > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
      }
    }
  } finally {
    for (const vk of [...modCodes].reverse()) sendInput([keyInput(vk, true)])
  }
  return { cursor: cursorPos(), sent }
}

/** Drag from one point to another with ease-in-out interpolated motion. */
export async function drag(from, to, durationMs = 300, button = 'left') {
  const b = BUTTONS[button] ?? BUTTONS.left
  const fx = from[0], fy = from[1], tx = to[0], ty = to[1]
  move(fx, fy)
  await sleep(60)
  sendInput([mouseButtonInput(b.down)])
  const steps = Math.max(2, Math.min(60, Math.round(durationMs / 10)))
  const dt = durationMs / steps
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    const eased = t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t)
    move(fx + (tx - fx) * eased, fy + (ty - fy) * eased)
    await sleep(Math.max(1, Math.round(dt)))
  }
  move(tx, ty)
  await sleep(40)
  sendInput([mouseButtonInput(b.up)])
  return { cursor: cursorPos() }
}

/** Hold down a key or combo without releasing. */
export function keyDown(keys) {
  const codes = parseKeys(keys)
  for (const vk of codes) sendInput([keyInput(vk, false)])
  return { keys, state: 'down' }
}

/** Release a held key or combo. */
export function keyUp(keys) {
  const codes = parseKeys(keys)
  for (const vk of [...codes].reverse()) sendInput([keyInput(vk, true)])
  return { keys, state: 'up' }
}

/** Press a key combo n times. */
export async function keyPress(keys, times = 1) {
  const codes = parseKeys(keys)
  const count = Math.min(20, Math.max(1, Math.round(times) || 1))
  for (let n = 0; n < count; n += 1) {
    for (const vk of codes) sendInput([keyInput(vk, false)])
    for (const vk of [...codes].reverse()) sendInput([keyInput(vk, true)])
    if (n + 1 < count) await sleep(60)
  }
  return { keys, times: count }
}

/**
 * Type text through KEYEVENTF_UNICODE (layout-independent).
 * "\n" (and "\r\n") is emitted as a real VK_RETURN keystroke.
 */
export async function typeText(text) {
  const value = typeof text === 'string' ? text : String(text)
  if (value.length === 0) return { typed: 0 }
  const VK_RETURN = 0x0d
  const CHUNK = 64
  let events = []
  let typed = 0
  const flush = () => {
    if (events.length > 0) {
      sendInput(events)
      events = []
    }
  }
  for (const ch of value) {
    if (ch === '\r') continue
    if (ch === '\n') {
      flush()
      sendInput([keyInput(VK_RETURN, false)])
      sendInput([keyInput(VK_RETURN, true)])
      await sleep(25)
      typed += 1
      continue
    }
    const code = ch.codePointAt(0)
    if (code > 0xffff) {
      const lead = 0xd800 + Math.floor((code - 0x10000) / 0x400)
      const trail = 0xdc00 + ((code - 0x10000) % 0x400)
      events.push(unicodeInput(lead, false), unicodeInput(lead, true), unicodeInput(trail, false), unicodeInput(trail, true))
    } else {
      events.push(unicodeInput(code, false), unicodeInput(code, true))
    }
    typed += 1
    if (events.length >= CHUNK * 2) {
      flush()
      await sleep(8)
    }
  }
  flush()
  return { typed }
}

/**
 * Scroll wheel vertically (dy > 0 scrolls down, dy < 0 scrolls up) and/or horizontally (dx).
 * If physical (x, y) is given, moves the cursor there first.
 */
export async function scroll(dx = 0, dy = 0, x, y) {
  if (Number.isFinite(x) && Number.isFinite(y)) {
    move(x, y)
    await sleep(15)
  }
  const sy = Number(dy || 0)
  const sx = Number(dx || 0)
  if (sy) {
    // Win32 positive wheel delta scrolls UP, so negate dy (positive dy = scroll down, matching browser/Codex convention)
    const ticks = Math.max(1, Math.min(20, Math.abs(Math.round(sy))))
    const dir = sy > 0 ? -1 : 1
    for (let i = 0; i < ticks; i += 1) {
      sendInput([mouseButtonInput(CONST.MOUSEEVENTF_WHEEL, dir * CONST.WHEEL_DELTA)])
      if (ticks > 1) await sleep(12)
    }
  }
  if (sx) {
    const ticks = Math.max(1, Math.min(20, Math.abs(Math.round(sx))))
    const dir = sx > 0 ? 1 : -1
    for (let i = 0; i < ticks; i += 1) {
      sendInput([mouseButtonInput(CONST.MOUSEEVENTF_HWHEEL, dir * CONST.WHEEL_DELTA)])
      if (ticks > 1) await sleep(12)
    }
  }
  return { dx: sx, dy: sy, cursor: cursorPos() }
}
