/**
 * Win32 native bindings for dsh-win-tools.
 *
 * One module, one koffi context, loaded lazily and at most once. Covers:
 *  - Display & per-monitor DPI layout (EnumDisplayMonitors + shcore GetDpiForMonitor)
 *  - Window discovery, focus (AttachThreadInput), MoveWindow, ShowWindow, WM_CLOSE
 *  - Screen capture: GDI BitBlt + PrintWindow(PW_RENDERFULLCONTENT) for background windows
 *  - Absolute SendInput mouse + Unicode/extended-key keyboard injection
 *  - Direct Win32 Unicode clipboard read/write (no PowerShell cold start)
 *
 * @module dsh-win-tools/lib/cua/native
 */
import koffi from 'koffi'

/** All GDI objects created by this module are deleted eagerly; leaks here hang sessions. */
let state = null

/** Win32 constants used by the wrappers. */
export const CONST = {
  SM_CXSCREEN: 0,
  SM_CYSCREEN: 1,
  SM_XVIRTUALSCREEN: 76,
  SM_YVIRTUALSCREEN: 77,
  SM_CXVIRTUALSCREEN: 78,
  SM_CYVIRTUALSCREEN: 79,
  SRCCOPY: 0x00cc0020,
  PW_RENDERFULLCONTENT: 0x00000002,
  SW_MAXIMIZE: 3,
  SW_SHOW: 5,
  SW_MINIMIZE: 6,
  SW_RESTORE: 9,
  WM_CLOSE: 0x0010,
  GA_ROOT: 2,
  PROCESS_QUERY_LIMITED_INFORMATION: 0x1000,
  MONITORINFOF_PRIMARY: 1,
  CF_UNICODETEXT: 13,
  GMEM_MOVEABLE: 0x0002,
  // mouse flags
  MOUSEEVENTF_MOVE: 0x0001,
  MOUSEEVENTF_LEFTDOWN: 0x0002,
  MOUSEEVENTF_LEFTUP: 0x0004,
  MOUSEEVENTF_RIGHTDOWN: 0x0008,
  MOUSEEVENTF_RIGHTUP: 0x0010,
  MOUSEEVENTF_MIDDLEDOWN: 0x0020,
  MOUSEEVENTF_MIDDLEUP: 0x0040,
  MOUSEEVENTF_XDOWN: 0x0080,
  MOUSEEVENTF_XUP: 0x0100,
  MOUSEEVENTF_WHEEL: 0x0800,
  MOUSEEVENTF_HWHEEL: 0x1000,
  MOUSEEVENTF_MOVE_NOCOALESCE: 0x2000,
  MOUSEEVENTF_VIRTUALDESK: 0x4000,
  MOUSEEVENTF_ABSOLUTE: 0x8000,
  // keyboard flags
  KEYEVENTF_EXTENDEDKEY: 0x0001,
  KEYEVENTF_KEYUP: 0x0002,
  KEYEVENTF_UNICODE: 0x0004,
  // input types
  INPUT_MOUSE: 0,
  INPUT_KEYBOARD: 1,
  WHEEL_DELTA: 120,
}

/** Virtual keys that require KEYEVENTF_EXTENDEDKEY for reliable Win32 delivery. */
const EXTENDED_VKS = new Set([
  0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, // pageup..down arrows
  0x2c, 0x2d, 0x2e, // printscreen, insert, delete
  0x5b, 0x5c, 0x5d, // lwin, rwin, apps
  0xa3, 0xa5, // rctrl, ralt
])

/**
 * Declare every native function once and wrap it behind plain JS.
 * @returns the native state object.
 */
function init() {
  const user32 = koffi.load('user32.dll')
  const gdi32 = koffi.load('gdi32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  let shcore = null
  try { shcore = koffi.load('shcore.dll') } catch {}

  const RECT = koffi.struct('CUA_RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' })
  const POINT = koffi.struct('CUA_POINT', { x: 'long', y: 'long' })
  const MOUSEINPUT = koffi.struct('CUA_MOUSEINPUT', { dx: 'long', dy: 'long', mouseData: 'uint32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr' })
  const KEYBDINPUT = koffi.struct('CUA_KEYBDINPUT', { wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr' })
  const HARDWAREINPUT = koffi.struct('CUA_HARDWAREINPUT', { uMsg: 'uint32', wParamL: 'uint16', wParamH: 'uint16' })
  const INPUT_UNION = koffi.union('CUA_INPUT_UNION', { mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT })
  const INPUT = koffi.struct('CUA_INPUT', { type: 'uint32', u: INPUT_UNION })
  const BITMAPINFOHEADER = koffi.struct('CUA_BITMAPINFOHEADER', {
    biSize: 'uint32', biWidth: 'long', biHeight: 'long', biPlanes: 'uint16', biBitCount: 'uint16',
    biCompression: 'uint32', biSizeImage: 'uint32', biXPelsPerMeter: 'long', biYPelsPerMeter: 'long',
    biClrUsed: 'uint32', biClrImportant: 'uint32',
  })
  const MONITORINFOEXW = koffi.struct('CUA_MONITORINFOEXW', {
    cbSize: 'uint32',
    rcMonitor: RECT,
    rcWork: RECT,
    dwFlags: 'uint32',
    szDevice: koffi.array('uint16', 32),
  })
  const EnumWindowsCb = koffi.proto('bool __stdcall CUA_EnumWindowsCb(intptr hwnd, intptr lparam)')
  const MonitorEnumCb = koffi.proto('bool __stdcall CUA_MonitorEnumCb(intptr hMonitor, intptr hdcMonitor, CUA_RECT *lprcMonitor, intptr dwData)')

  // ---- DPI awareness: must happen before any coordinate API is trusted.
  let dpiAware = false
  try {
    const SetProcessDpiAwarenessContext = user32.func('bool __stdcall SetProcessDpiAwarenessContext(intptr value)')
    dpiAware = SetProcessDpiAwarenessContext(-4) // PER_MONITOR_AWARE_V2
  } catch {
    dpiAware = false
  }
  if (!dpiAware) {
    try {
      user32.func('bool __stdcall SetProcessDPIAware()')()
      dpiAware = true
    } catch {
      dpiAware = false
    }
  }

  let GetDpiForMonitor = null
  if (shcore) {
    try {
      GetDpiForMonitor = shcore.func('long __stdcall GetDpiForMonitor(intptr hmonitor, int dpiType, _Out_ uint32 *dpiX, _Out_ uint32 *dpiY)')
    } catch {}
  }

  const fn = {
    GetSystemMetrics: user32.func('int __stdcall GetSystemMetrics(int index)'),
    GetDpiForSystem: user32.func('uint32 __stdcall GetDpiForSystem()'),
    GetDpiForMonitor,
    EnumDisplayMonitors: user32.func('bool __stdcall EnumDisplayMonitors(intptr hdc, void *lprcClip, CUA_MonitorEnumCb *lpfnEnum, intptr dwData)'),
    GetMonitorInfoW: user32.func('bool __stdcall GetMonitorInfoW(intptr hMonitor, _Inout_ CUA_MONITORINFOEXW *lpmi)'),
    GetForegroundWindow: user32.func('intptr __stdcall GetForegroundWindow()'),
    GetWindowTextW: user32.func('int __stdcall GetWindowTextW(intptr hWnd, _Out_ uint16_t *buf, int max)'),
    GetWindowTextLengthW: user32.func('int __stdcall GetWindowTextLengthW(intptr hWnd)'),
    GetClassNameW: user32.func('int __stdcall GetClassNameW(intptr hWnd, _Out_ uint16_t *buf, int max)'),
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(intptr hWnd, _Out_ CUA_RECT *rect)'),
    GetClientRect: user32.func('bool __stdcall GetClientRect(intptr hWnd, _Out_ CUA_RECT *rect)'),
    ClientToScreen: user32.func('bool __stdcall ClientToScreen(intptr hWnd, _Inout_ CUA_POINT *pt)'),
    IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr)'),
    IsIconic: user32.func('bool __stdcall IsIconic(intptr)'),
    IsWindow: user32.func('bool __stdcall IsWindow(intptr)'),
    EnumWindows: user32.func('bool __stdcall EnumWindows(CUA_EnumWindowsCb *cb, intptr lparam)'),
    GetWindowThreadProcessId: user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr hWnd, _Out_ uint32 *pid)'),
    GetAncestor: user32.func('intptr __stdcall GetAncestor(intptr hwnd, uint32 gaFlags)'),
    GetCursorPos: user32.func('bool __stdcall GetCursorPos(_Out_ CUA_POINT *pt)'),
    WindowFromPoint: user32.func('intptr __stdcall WindowFromPoint(CUA_POINT pt)'),
    SetCursorPos: user32.func('bool __stdcall SetCursorPos(int x, int y)'),
    SendInput: user32.func('uint32 __stdcall SendInput(uint32 n, CUA_INPUT *inputs, int size)'),
    SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(intptr)'),
    BringWindowToTop: user32.func('bool __stdcall BringWindowToTop(intptr)'),
    ShowWindow: user32.func('bool __stdcall ShowWindow(intptr, int)'),
    MoveWindow: user32.func('bool __stdcall MoveWindow(intptr hWnd, int x, int y, int w, int h, bool repaint)'),
    PostMessageW: user32.func('bool __stdcall PostMessageW(intptr hWnd, uint32 msg, uintptr wParam, intptr lParam)'),
    AttachThreadInput: user32.func('bool __stdcall AttachThreadInput(uint32 from, uint32 to, bool attach)'),
    PrintWindow: user32.func('bool __stdcall PrintWindow(intptr hWnd, intptr hdcBlt, uint32 nFlags)'),
    GetDC: user32.func('intptr __stdcall GetDC(intptr)'),
    ReleaseDC: user32.func('intptr __stdcall ReleaseDC(intptr, intptr)'),
    CreateCompatibleDC: gdi32.func('intptr __stdcall CreateCompatibleDC(intptr)'),
    CreateCompatibleBitmap: gdi32.func('intptr __stdcall CreateCompatibleBitmap(intptr, int, int)'),
    SelectObject: gdi32.func('intptr __stdcall SelectObject(intptr, intptr)'),
    DeleteDC: gdi32.func('bool __stdcall DeleteDC(intptr)'),
    DeleteObject: gdi32.func('bool __stdcall DeleteObject(intptr)'),
    BitBlt: gdi32.func('bool __stdcall BitBlt(intptr, int, int, int, int, intptr, int, int, uint32)'),
    GetDIBits: gdi32.func('int __stdcall GetDIBits(intptr hdc, intptr hbm, uint32 start, uint32 lines, _Out_ uint8_t *bits, _Inout_ CUA_BITMAPINFOHEADER *bmi, uint32 usage)'),
    OpenClipboard: user32.func('bool __stdcall OpenClipboard(intptr hWndNewOwner)'),
    CloseClipboard: user32.func('bool __stdcall CloseClipboard()'),
    EmptyClipboard: user32.func('bool __stdcall EmptyClipboard()'),
    IsClipboardFormatAvailable: user32.func('bool __stdcall IsClipboardFormatAvailable(uint32 format)'),
    GetClipboardData: user32.func('intptr __stdcall GetClipboardData(uint32 format)'),
    SetClipboardData: user32.func('intptr __stdcall SetClipboardData(uint32 format, intptr hMem)'),
    GlobalAlloc: kernel32.func('intptr __stdcall GlobalAlloc(uint32 uFlags, size_t dwBytes)'),
    GlobalFree: kernel32.func('intptr __stdcall GlobalFree(intptr hMem)'),
    GlobalSize: kernel32.func('size_t __stdcall GlobalSize(intptr hMem)'),
    GlobalLock: kernel32.func('void* __stdcall GlobalLock(intptr hMem)'),
    GlobalUnlock: kernel32.func('bool __stdcall GlobalUnlock(intptr hMem)'),
    RtlMoveMemory: kernel32.func('void __stdcall RtlMoveMemory(void *dest, const uint8_t *src, size_t length)'),
    GetCurrentThreadId: kernel32.func('uint32 __stdcall GetCurrentThreadId()'),
    OpenProcess: kernel32.func('intptr __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)'),
    CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr h)'),
    QueryFullProcessImageNameW: kernel32.func('bool __stdcall QueryFullProcessImageNameW(intptr h, uint32 flags, _Out_ uint16_t *name, _Inout_ uint32 *size)'),
  }

  return {
    koffi,
    RECT,
    POINT,
    INPUT,
    BITMAPINFOHEADER,
    MONITORINFOEXW,
    fn,
    dpiAware,
    INPUT_SIZE: koffi.sizeof(INPUT),
    MONITORINFOEXW_SIZE: koffi.sizeof(MONITORINFOEXW),
  }
}

/**
 * Get (and lazily create) the native binding state.
 * @returns the state object, or a `{ failed }` sentinel when koffi is unusable.
 */
export function native() {
  if (state !== null) return state
  try {
    state = init()
  } catch (error) {
    console.warn(`[dsh-win-tools] native init failed: ${error?.message ?? error}`)
    state = { failed: String(error?.message ?? error) }
  }
  return state
}

/** @returns {boolean} whether the native layer loaded. */
export function nativeReady() {
  const s = native()
  return s !== null && s.failed === undefined
}

// ---------------------------------------------------------------- display / monitors

/**
 * Enumerate physical monitors and per-monitor DPI natively (no PowerShell).
 * @returns {{dpi:number, scaleFactor:number, virtualScreen:object, monitors:Array<object>}}
 */
export function listMonitors() {
  const { fn, MONITORINFOEXW_SIZE } = native()
  const sysDpi = fn.GetDpiForSystem() || 96
  const monitors = []

  fn.EnumDisplayMonitors(0, null, (hMon) => {
    const info = { cbSize: MONITORINFOEXW_SIZE }
    if (!fn.GetMonitorInfoW(hMon, info)) return true
    let monDpi = sysDpi
    if (fn.GetDpiForMonitor) {
      const dx = [0]
      const dy = [0]
      try {
        if (fn.GetDpiForMonitor(hMon, 0, dx, dy) === 0 && dx[0] > 0) monDpi = dx[0]
      } catch {}
    }
    const chars = []
    for (const c of info.szDevice || []) {
      if (c === 0) break
      chars.push(c)
    }
    const device = String.fromCharCode(...chars)
    const r = info.rcMonitor
    const w = info.rcWork
    monitors.push({
      device,
      primary: (info.dwFlags & CONST.MONITORINFOF_PRIMARY) !== 0,
      x: r.left,
      y: r.top,
      width: r.right - r.left,
      height: r.bottom - r.top,
      workArea: { x: w.left, y: w.top, width: w.right - w.left, height: w.bottom - w.top },
      dpi: monDpi,
      scaleFactor: Number((monDpi / 96).toFixed(2)),
    })
    return true
  }, 0)

  return {
    dpi: sysDpi,
    scaleFactor: Number((sysDpi / 96).toFixed(2)),
    virtualScreen: virtualScreen(),
    monitors,
  }
}

// ---------------------------------------------------------------- window wrappers

/** Read one window title (UTF-16 safe). */
export function windowTitle(hwnd) {
  const { fn } = native()
  const len = fn.GetWindowTextLengthW(hwnd)
  if (len <= 0) return ''
  const buf = Buffer.alloc((len + 1) * 2)
  const n = fn.GetWindowTextW(hwnd, buf, len + 1)
  return buf.toString('utf16le', 0, n * 2)
}

/** Read one window class name. */
export function windowClass(hwnd) {
  const { fn } = native()
  const buf = Buffer.alloc(512)
  const n = fn.GetClassNameW(hwnd, buf, 256)
  return buf.toString('utf16le', 0, n * 2)
}

/** Physical window rect. */
export function windowRect(hwnd) {
  const { fn } = native()
  const rect = {}
  if (!fn.GetWindowRect(hwnd, rect)) return null
  return { x: rect.left, y: rect.top, w: rect.right - rect.left, h: rect.bottom - rect.top }
}

/** @returns {number} pid, or 0. */
export function windowPid(hwnd) {
  const { fn } = native()
  const pid = [0]
  fn.GetWindowThreadProcessId(hwnd, pid)
  return pid[0]
}

/** Executable path of a pid. */
export function processPath(pid) {
  const { fn } = native()
  if (!pid) return null
  const h = fn.OpenProcess(CONST.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
  if (!h) return null
  try {
    const buf = Buffer.alloc(2048)
    const size = [1024]
    if (!fn.QueryFullProcessImageNameW(h, 0, buf, size)) return null
    return buf.toString('utf16le', 0, size[0] * 2)
  } finally {
    fn.CloseHandle(h)
  }
}

/** Executable base name, lowercase. */
export function processName(pid) {
  const path = processPath(pid)
  if (!path) return ''
  const base = path.slice(Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1)
  return base.toLowerCase()
}

/** @returns {{left:number,top:number,width:number,height:number,dpi:number}} virtual desktop geometry. */
export function virtualScreen() {
  const { fn } = native()
  return {
    left: fn.GetSystemMetrics(CONST.SM_XVIRTUALSCREEN),
    top: fn.GetSystemMetrics(CONST.SM_YVIRTUALSCREEN),
    width: fn.GetSystemMetrics(CONST.SM_CXVIRTUALSCREEN),
    height: fn.GetSystemMetrics(CONST.SM_CYVIRTUALSCREEN),
    dpi: fn.GetDpiForSystem(),
  }
}

/** Foreground window info. */
export function foregroundInfo() {
  const { fn } = native()
  const hwnd = fn.GetForegroundWindow()
  if (!hwnd) return null
  const pid = windowPid(hwnd)
  return { hwnd, title: windowTitle(hwnd), pid, process: processName(pid) }
}

/** Enumerate visible, titled, top-level windows. */
export function listWindows() {
  const { fn } = native()
  const fg = fn.GetForegroundWindow()
  const out = []
  fn.EnumWindows((hwnd) => {
    if (!fn.IsWindowVisible(hwnd)) return true
    const title = windowTitle(hwnd)
    if (title === '') return true
    const pid = windowPid(hwnd)
    out.push({
      hwnd,
      title,
      className: windowClass(hwnd),
      rect: windowRect(hwnd),
      pid,
      process: processName(pid),
      isForeground: hwnd === fg,
      isMinimized: fn.IsIconic(hwnd),
    })
    return true
  }, 0)
  return out
}

/** Find a window by decimal hwnd id or by title substring (case-insensitive). */
export function findWindow(value) {
  const windows = listWindows()
  const raw = String(value ?? '').trim()
  const stripped = raw.startsWith('w-') && /^\d+$/.test(raw.slice(2)) ? raw.slice(2) : raw
  const numeric = typeof value === 'number' || /^\d+$/.test(stripped)
  if (numeric) {
    const id = typeof value === 'number' ? value : parseInt(stripped, 10)
    return windows.find((w) => Number(w.hwnd) === id) ?? null
  }
  const needle = raw.toLowerCase()
  if (needle === '') return null
  return (
    windows.find((w) => w.title.toLowerCase() === needle)
    ?? windows.find((w) => w.title.toLowerCase().includes(needle))
    ?? windows.find((w) => w.process.toLowerCase().includes(needle))
    ?? null
  )
}

/** Root window at a screen point. */
export function windowAtPoint(x, y) {
  const { fn } = native()
  const hwnd = fn.WindowFromPoint({ x: Math.round(x), y: Math.round(y) })
  if (!hwnd) return null
  const root = fn.GetAncestor(hwnd, CONST.GA_ROOT) || hwnd
  const pid = windowPid(root)
  return { hwnd: root, title: windowTitle(root), pid, process: processName(pid) }
}

/** Bring a window to the foreground — the full AttachThreadInput dance. */
export function setForeground(hwnd) {
  const { fn } = native()
  if (!fn.IsWindow(hwnd)) return { ok: false, foreground: false, title: '' }
  let attached = false
  let foreignThread = 0
  try {
    const fg = fn.GetForegroundWindow()
    if (fg && fg !== hwnd) {
      const pid = [0]
      foreignThread = fn.GetWindowThreadProcessId(fg, pid)
      const me = fn.GetCurrentThreadId()
      if (foreignThread && foreignThread !== me) {
        attached = fn.AttachThreadInput(foreignThread, me, true)
      }
    }
    if (fn.IsIconic(hwnd)) fn.ShowWindow(hwnd, CONST.SW_RESTORE)
    else fn.ShowWindow(hwnd, CONST.SW_SHOW)
    fn.BringWindowToTop(hwnd)
    const ok = fn.SetForegroundWindow(hwnd)
    const nowFg = fn.GetForegroundWindow() === hwnd
    return { ok: ok || nowFg, foreground: nowFg, title: windowTitle(hwnd) }
  } finally {
    if (attached && foreignThread) {
      try {
        fn.AttachThreadInput(foreignThread, fn.GetCurrentThreadId(), false)
      } catch {}
    }
  }
}

/** Native MoveWindow (replaces PowerShell Add-Type). */
export function moveWindow(hwnd, x, y, w, h) {
  const { fn } = native()
  if (!fn.IsWindow(hwnd)) return false
  return Boolean(fn.MoveWindow(hwnd, Math.round(x), Math.round(y), Math.round(w), Math.round(h), true))
}

/** Native ShowWindow (minimize=6, maximize=3, restore=9, show=5). */
export function showWindow(hwnd, cmd) {
  const { fn } = native()
  if (!fn.IsWindow(hwnd)) return false
  return Boolean(fn.ShowWindow(hwnd, cmd))
}

/** Native WM_CLOSE via PostMessageW. */
export function closeWindow(hwnd) {
  const { fn } = native()
  if (!fn.IsWindow(hwnd)) return false
  return Boolean(fn.PostMessageW(hwnd, CONST.WM_CLOSE, 0, 0))
}

// ---------------------------------------------------------------- capture

function bgraToRgba(bgra, w, h) {
  const rgba = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i += 1) {
    rgba[i * 4] = bgra[i * 4 + 2]
    rgba[i * 4 + 1] = bgra[i * 4 + 1]
    rgba[i * 4 + 2] = bgra[i * 4]
    rgba[i * 4 + 3] = 255
  }
  return rgba
}

/** Quick heuristic check: true if all sampled pixels are pure black (0,0,0). */
function isBlankBlack(rgba, w, h) {
  const total = w * h
  if (total === 0) return true
  const step = Math.max(1, Math.floor(total / 256))
  for (let i = 0; i < total; i += step) {
    const o = i * 4
    if (rgba[o] !== 0 || rgba[o + 1] !== 0 || rgba[o + 2] !== 0) return false
  }
  return true
}

/** Capture a screen region as raw RGBA (top-down) using GDI BitBlt. */
export function captureRegion(x, y, w, h) {
  const { fn, BITMAPINFOHEADER, koffi: k } = native()
  if (w <= 0 || h <= 0) throw new Error(`invalid capture size ${w}x${h}`)
  const hdc = fn.GetDC(0)
  if (!hdc) throw new Error('GetDC(NULL) failed')
  let mem = 0
  let bm = 0
  try {
    mem = fn.CreateCompatibleDC(hdc)
    bm = fn.CreateCompatibleBitmap(hdc, w, h)
    if (!bm) throw new Error('CreateCompatibleBitmap failed')
    fn.SelectObject(mem, bm)
    if (!fn.BitBlt(mem, 0, 0, w, h, hdc, x, y, CONST.SRCCOPY)) {
      throw new Error(`BitBlt failed (region ${x},${y} ${w}x${h})`)
    }
    const bgra = Buffer.alloc(w * h * 4)
    const bmi = {
      biSize: k.sizeof(BITMAPINFOHEADER), biWidth: w, biHeight: -h, biPlanes: 1,
      biBitCount: 32, biCompression: 0, biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0,
      biClrUsed: 0, biClrImportant: 0,
    }
    const lines = fn.GetDIBits(mem, bm, 0, h, bgra, bmi, 0)
    if (lines !== h) throw new Error(`GetDIBits returned ${lines}/${h} lines`)
    return { rgba: bgraToRgba(bgra, w, h), width: w, height: h }
  } finally {
    if (bm) fn.DeleteObject(bm)
    if (mem) fn.DeleteDC(mem)
    fn.ReleaseDC(0, hdc)
  }
}

/**
 * Capture a specific window WITHOUT bringing it to the foreground using
 * PrintWindow(hwnd, memDC, PW_RENDERFULLCONTENT).
 * Works on Win10/11 even for occluded DWM / Chromium / Electron windows.
 *
 * @param {bigint|number} hwnd
 * @returns {{rgba:Uint8Array,width:number,height:number,rect:object,blank:boolean}|null}
 */
export function captureWindowBackground(hwnd) {
  const { fn, BITMAPINFOHEADER, koffi: k } = native()
  if (!fn.IsWindow(hwnd) || fn.IsIconic(hwnd)) return null
  const rect = windowRect(hwnd)
  if (!rect || rect.w <= 0 || rect.h <= 0) return null
  const w = Math.round(rect.w)
  const h = Math.round(rect.h)

  const hdc = fn.GetDC(0)
  if (!hdc) return null
  let mem = 0
  let bm = 0
  try {
    mem = fn.CreateCompatibleDC(hdc)
    bm = fn.CreateCompatibleBitmap(hdc, w, h)
    if (!bm) return null
    fn.SelectObject(mem, bm)
    const ok = fn.PrintWindow(hwnd, mem, CONST.PW_RENDERFULLCONTENT)
    if (!ok) return null
    const bgra = Buffer.alloc(w * h * 4)
    const bmi = {
      biSize: k.sizeof(BITMAPINFOHEADER), biWidth: w, biHeight: -h, biPlanes: 1,
      biBitCount: 32, biCompression: 0, biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0,
      biClrUsed: 0, biClrImportant: 0,
    }
    const lines = fn.GetDIBits(mem, bm, 0, h, bgra, bmi, 0)
    if (lines !== h) return null
    const rgba = bgraToRgba(bgra, w, h)
    return { rgba, width: w, height: h, rect, blank: isBlankBlack(rgba, w, h) }
  } finally {
    if (bm) fn.DeleteObject(bm)
    if (mem) fn.DeleteDC(mem)
    fn.ReleaseDC(0, hdc)
  }
}

// ---------------------------------------------------------------- native clipboard

function openClipboardWithRetry(fn, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    if (fn.OpenClipboard(0)) return true
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
  return false
}

/** Read UTF-16 text directly from the Windows clipboard (~1ms, no PowerShell). */
export function getClipboardText() {
  const { fn, koffi: k } = native()
  if (!fn.IsClipboardFormatAvailable(CONST.CF_UNICODETEXT)) return ''
  if (!openClipboardWithRetry(fn)) throw new Error('OpenClipboard failed')
  try {
    const hMem = fn.GetClipboardData(CONST.CF_UNICODETEXT)
    if (!hMem) return ''
    const bytes = Number(fn.GlobalSize(hMem))
    if (!Number.isFinite(bytes) || bytes < 2) return ''
    const ptr = fn.GlobalLock(hMem)
    if (!ptr) return ''
    try {
      const units = Math.floor(bytes / 2)
      const arr = k.decode(ptr, 'uint16', units)
      const end = arr.indexOf(0)
      const slice = end >= 0 ? arr.subarray(0, end) : arr
      return Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('utf16le')
    } finally {
      fn.GlobalUnlock(hMem)
    }
  } finally {
    fn.CloseClipboard()
  }
}

/** Write UTF-16 text directly to the Windows clipboard (~1ms, no PowerShell). */
export function setClipboardText(text) {
  const { fn } = native()
  const buf = Buffer.from(String(text ?? '') + '\0', 'utf16le')
  const hMem = fn.GlobalAlloc(CONST.GMEM_MOVEABLE, buf.length)
  if (!hMem) throw new Error('GlobalAlloc failed')
  const ptr = fn.GlobalLock(hMem)
  if (!ptr) {
    fn.GlobalFree(hMem)
    throw new Error('GlobalLock failed')
  }
  try {
    fn.RtlMoveMemory(ptr, buf, buf.length)
  } finally {
    fn.GlobalUnlock(hMem)
  }
  if (!openClipboardWithRetry(fn)) {
    fn.GlobalFree(hMem)
    throw new Error('OpenClipboard failed')
  }
  try {
    fn.EmptyClipboard()
    if (!fn.SetClipboardData(CONST.CF_UNICODETEXT, hMem)) {
      fn.GlobalFree(hMem)
      throw new Error('SetClipboardData failed')
    }
  } finally {
    fn.CloseClipboard()
  }
  return true
}

// ---------------------------------------------------------------- SendInput

/** Normalize one SendInput mouse struct with absolute virtual-desktop coords. */
export function mouseMoveInput(x, y) {
  const { left, top, width, height } = virtualScreen()
  const nx = Math.round(((x - left) * 65535) / Math.max(1, width - 1))
  const ny = Math.round(((y - top) * 65535) / Math.max(1, height - 1))
  return {
    type: CONST.INPUT_MOUSE,
    u: { mi: { dx: nx, dy: ny, mouseData: 0, dwFlags: CONST.MOUSEEVENTF_MOVE | CONST.MOUSEEVENTF_ABSOLUTE | CONST.MOUSEEVENTF_VIRTUALDESK, time: 0, dwExtraInfo: 0n } },
  }
}

export function mouseButtonInput(flags, data = 0) {
  return { type: CONST.INPUT_MOUSE, u: { mi: { dx: 0, dy: 0, mouseData: data >>> 0, dwFlags: flags, time: 0, dwExtraInfo: 0n } } }
}

export function keyInput(vk, up) {
  let flags = up ? CONST.KEYEVENTF_KEYUP : 0
  if (EXTENDED_VKS.has(vk)) flags |= CONST.KEYEVENTF_EXTENDEDKEY
  return { type: CONST.INPUT_KEYBOARD, u: { ki: { wVk: vk, wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: 0n } } }
}

export function unicodeInput(codePoint, up) {
  return { type: CONST.INPUT_KEYBOARD, u: { ki: { wVk: 0, wScan: codePoint, dwFlags: CONST.KEYEVENTF_UNICODE | (up ? CONST.KEYEVENTF_KEYUP : 0), time: 0, dwExtraInfo: 0n } } }
}

export function sendInput(inputs) {
  const { fn, INPUT_SIZE } = native()
  if (inputs.length === 0) return 0
  return fn.SendInput(inputs.length, inputs, INPUT_SIZE)
}

export function cursorPos() {
  const { fn } = native()
  const pt = {}
  if (!fn.GetCursorPos(pt)) return null
  return { x: pt.x, y: pt.y }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
