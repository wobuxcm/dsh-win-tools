/**
 * DSH Muse Browser Bridge (v0.3.2) — Chrome MV3 Service Worker.
 *
 * Implements Muse / WorkBuddy-grade local browser automation:
 *  - Sandboxes all AI-controlled tabs inside a dedicated cyan "DSH Agent" Tab Group.
 *  - Uses `chrome.debugger` (CDP 1.3) for Shadow-DOM-aware DOM/AX inspection,
 *    trusted native input dispatch, and background tab screenshots without
 *    stealing desktop mouse/keyboard focus.
 *  - Injects a sleek Shadow-DOM visual overlay into controlled tabs:
 *      * Glowing cyan breathing rim around the viewport
 *      * Smooth animated virtual AI cursor + click ripple
 *      * Floating in-page "DSH AI · 接管 (Take Control) / 停止" bar wired via
 *        CDP `Runtime.addBinding` (works even under strict CSP!)
 *  - Bulletproof MV3 auto-reconnect (always awaits loadConfig() before checking token).
 *  - Hard-blocks privileged browser URLs (chrome://, edge://, settings, passwords).
 *  - Instantly detaches & removes overlay if the user drags a tab out of the group
 *    or clicks "接管 / Take Control".
 */

const GROUP_TITLE = 'DSH Agent'
const GROUP_COLOR = 'cyan'
const OVERLAY_BINDING = '__dshOverlayAction'
const BLOCKED_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'chrome-search://',
  'edge://',
  'about:config',
  'about:preferences',
  'about:logins',
  'view-source:',
  'devtools://',
]

const state = {
  ws: null,
  connected: false,
  connecting: false,
  port: 19222,
  token: '',
  groupId: null,
  controlledTabs: new Set(),
  attachedTabs: new Set(),
  activeControlledTabId: null,
  pendingApprovals: [],
  logs: [],
  reconnectTimer: null,
}

function pushLog(kind, text) {
  state.logs.unshift({ t: new Date().toLocaleTimeString(), kind, text })
  if (state.logs.length > 60) state.logs.length = 60
  broadcastState()
}

function isBlockedUrl(url) {
  if (!url) return false
  const lower = String(url).trim().toLowerCase()
  return BLOCKED_PREFIXES.some((p) => lower.startsWith(p))
}

function broadcastState() {
  chrome.runtime.sendMessage({
    type: 'state_update',
    state: {
      connected: state.connected,
      port: state.port,
      hasToken: Boolean(state.token),
      groupId: state.groupId,
      controlledTabs: Array.from(state.controlledTabs),
      activeControlledTabId: state.activeControlledTabId,
      pendingApprovals: state.pendingApprovals,
      logs: state.logs,
    },
  }).catch(() => {})
}

// ---------------------------------------------------------------- WebSocket bridge (MV3 bulletproof reconnect)

async function loadConfig() {
  const data = await chrome.storage.local.get(['port', 'token'])
  if (data.port) state.port = Number(data.port)
  if (data.token) state.token = String(data.token)
}

function sendWs(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj))
    return true
  }
  return false
}

async function connect() {
  if (state.connecting) return
  await loadConfig()
  if (!state.token) {
    state.connected = false
    broadcastState()
    return
  }
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return
  }
  state.connecting = true
  const url = `ws://127.0.0.1:${state.port}?token=${encodeURIComponent(state.token)}`
  try {
    const ws = new WebSocket(url)
    state.ws = ws
    ws.onopen = () => {
      state.connecting = false
      state.connected = true
      sendWs({ event: 'hello', data: { name: 'dsh-muse-extension', version: '0.3.3' } })
      pushLog('system', `Connected to ws://127.0.0.1:${state.port}`)
    }
    ws.onmessage = (ev) => {
      let msg
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      if (msg.id && msg.method) {
        handleRpc(msg.id, msg.method, msg.params || {})
      } else if (msg.event === 'approval_request' && msg.data) {
        state.pendingApprovals.unshift(msg.data)
        pushLog('approval', `Approval needed: ${msg.data.summary || msg.data.id}`)
        broadcastState()
      } else if (msg.event === 'activity' && msg.data) {
        pushLog('agent', `${msg.data.tool || 'browser'} (${msg.data.steps || 1} steps)`)
      }
    }
    ws.onclose = () => {
      state.connecting = false
      if (state.ws === ws) state.ws = null
      state.connected = false
      broadcastState()
      scheduleReconnect()
    }
    ws.onerror = () => {
      state.connecting = false
      try { ws.close() } catch {}
    }
  } catch {
    state.connecting = false
    scheduleReconnect()
  }
}

function scheduleReconnect() {
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer)
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null
    connect()
  }, 2500)
}

// Keep MV3 service worker awake and ALWAYS load config before deciding to reconnect
chrome.alarms.create('dsh-keepalive', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'dsh-keepalive') {
    if (!state.connected) {
      await connect()
    } else {
      sendWs({ event: 'heartbeat', data: { tabs: state.controlledTabs.size } })
    }
  }
})

chrome.runtime.onStartup.addListener(() => { connect() })
chrome.runtime.onInstalled.addListener(() => { connect() })
chrome.tabs.onActivated.addListener(() => { if (!state.connected) connect() })

// ---------------------------------------------------------------- Muse In-Page Visual Overlay (Glow + Cursor + Take Control)

function buildOverlayInstallScript(statusText = 'DSH AI 正在操作此标签页') {
  const safeStatus = JSON.stringify(String(statusText))
  return `(() => {
    if (window.__dshOverlayCtrl) {
      window.__dshOverlayCtrl.setStatus(${safeStatus});
      return true;
    }
    const host = document.createElement('div');
    host.id = '__dsh_muse_overlay__';
    host.setAttribute('data-dsh-overlay', '1');
    host.style.cssText = 'position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;margin:0!important;padding:0!important;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = \`
      @keyframes dshGlow {
        0%, 100% { box-shadow: inset 0 0 18px 4px rgba(16, 212, 180, 0.58), inset 0 0 4px 2px rgba(56, 189, 248, 0.72); }
        50% { box-shadow: inset 0 0 30px 7px rgba(16, 212, 180, 0.82), inset 0 0 6px 2px rgba(56, 189, 248, 0.95); }
      }
      @keyframes dshPulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(0.82); }
      }
      @keyframes dshRipple {
        0% { transform: translate(-50%, -50%) scale(0.2); opacity: 0.95; }
        100% { transform: translate(-50%, -50%) scale(2.4); opacity: 0; }
      }
      .frame {
        position: fixed; inset: 0; pointer-events: none;
        animation: dshGlow 2.4s ease-in-out infinite;
        box-sizing: border-box;
      }
      .bar {
        position: fixed; top: 14px; left: 50%; transform: translateX(-50%);
        pointer-events: auto;
        display: flex; align-items: center; gap: 10px;
        background: rgba(15, 23, 34, 0.92);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(56, 189, 248, 0.48);
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35), 0 0 14px rgba(16, 212, 180, 0.28);
        border-radius: 999px;
        padding: 6px 10px 6px 14px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", sans-serif;
        font-size: 12.5px; color: #f1f5f9;
        user-select: none;
        transition: opacity 150ms ease;
      }
      .dot {
        width: 9px; height: 9px; border-radius: 50%;
        background: #10d4b4;
        box-shadow: 0 0 8px #10d4b4;
        animation: dshPulse 1.5s ease-in-out infinite;
        flex-shrink: 0;
      }
      .text { max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
      .btn {
        border: none; border-radius: 999px; padding: 4px 12px;
        font-size: 12px; font-weight: 600; cursor: pointer;
        transition: filter 120ms ease, transform 100ms ease;
      }
      .btn:hover { filter: brightness(1.12); }
      .btn:active { transform: scale(0.96); }
      .btn-take { background: #0ea5e9; color: #fff; }
      .btn-stop { background: #dc2626; color: #fff; }
      .cursor {
        position: fixed; top: 0; left: 0; width: 28px; height: 28px;
        pointer-events: none; opacity: 1;
        transform: translate3d(50vw, 45vh, 0);
        transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 120ms ease;
        filter: drop-shadow(0 3px 8px rgba(16, 212, 180, 0.8));
      }
      .cursor-tag {
        position: absolute; left: 20px; top: 18px;
        background: linear-gradient(135deg, #10d4b4, #0ea5e9);
        color: #04202c; font-weight: 700; font-size: 11px;
        padding: 2px 8px; border-radius: 999px; letter-spacing: 0.02em;
        white-space: nowrap;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.28);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", sans-serif;
      }
      .ripple {
        position: fixed; width: 24px; height: 24px; border-radius: 50%;
        border: 2.5px solid #10d4b4;
        background: rgba(16, 212, 180, 0.22);
        pointer-events: none;
        animation: dshRipple 420ms ease-out forwards;
      }
    \`;

    const frame = document.createElement('div');
    frame.className = 'frame';

    const bar = document.createElement('div');
    bar.className = 'bar';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const text = document.createElement('span');
    text.className = 'text';
    text.textContent = ${safeStatus};

    const btnTake = document.createElement('button');
    btnTake.className = 'btn btn-take';
    btnTake.textContent = '接管';
    btnTake.title = 'Take control of this tab';
    btnTake.addEventListener('click', (e) => {
      e.stopPropagation();
      try { window.${OVERLAY_BINDING} && window.${OVERLAY_BINDING}(JSON.stringify({ action: 'take_control' })); } catch {}
    });

    const btnStop = document.createElement('button');
    btnStop.className = 'btn btn-stop';
    btnStop.textContent = '停止';
    btnStop.title = 'Stop AI & release all tabs';
    btnStop.addEventListener('click', (e) => {
      e.stopPropagation();
      try { window.${OVERLAY_BINDING} && window.${OVERLAY_BINDING}(JSON.stringify({ action: 'stop' })); } catch {}
    });

    bar.append(dot, text, btnTake, btnStop);

    const cursor = document.createElement('div');
    cursor.className = 'cursor';
    cursor.innerHTML = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none"><path d="M4 3L20 11.5L12.5 13.5L9.5 21L4 3Z" fill="#10d4b4" stroke="#042f2e" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    const cursorTag = document.createElement('span');
    cursorTag.className = 'cursor-tag';
    cursorTag.textContent = 'DSH AI';
    cursor.appendChild(cursorTag);

    shadow.append(style, frame, bar, cursor);
    (document.documentElement || document.body).appendChild(host);

    let curX = Math.round(window.innerWidth * 0.5);
    let curY = Math.round(window.innerHeight * 0.45);
    cursor.style.transform = 'translate3d(' + curX + 'px,' + curY + 'px,0)';

    window.__dshOverlayCtrl = {
      setStatus(s) {
        const str = String(s || 'DSH AI 正在操作此标签页');
        text.textContent = str;
        cursorTag.textContent = str.replace(/^DSH AI\s*·?\s*/, '').slice(0, 18) || 'DSH AI';
      },
      moveTo(x, y) {
        curX = Math.round(x);
        curY = Math.round(y);
        cursor.style.opacity = '1';
        cursor.style.transform = 'translate3d(' + curX + 'px,' + curY + 'px,0)';
      },
      ripple(x, y) {
        const r = document.createElement('div');
        r.className = 'ripple';
        r.style.left = Math.round(x) + 'px';
        r.style.top = Math.round(y) + 'px';
        shadow.appendChild(r);
        setTimeout(() => r.remove(), 480);
      },
      setBarVisible(v) {
        bar.style.opacity = v ? '1' : '0';
        cursor.style.opacity = v ? '1' : '0';
      },
      destroy() {
        try { host.remove(); } catch {}
        delete window.__dshOverlayCtrl;
      },
    };
    return true;
  })()`
}

async function ensureOverlay(tabId, statusText) {
  if (!state.attachedTabs.has(tabId)) return
  try {
    await cdp(tabId, 'Runtime.enable', {})
    await cdp(tabId, 'Runtime.addBinding', { name: OVERLAY_BINDING })
    await cdp(tabId, 'Runtime.evaluate', { expression: buildOverlayInstallScript(statusText), returnByValue: true })
  } catch {}
}

async function updateOverlayStatus(tabId, statusText) {
  if (!state.attachedTabs.has(tabId)) return
  try {
    await cdp(tabId, 'Runtime.evaluate', {
      expression: `if (window.__dshOverlayCtrl) window.__dshOverlayCtrl.setStatus(${JSON.stringify(String(statusText))}); else (${buildOverlayInstallScript(statusText)});`,
      returnByValue: true,
    })
  } catch {}
}

async function animateOverlayCursor(tabId, x, y, click = false, statusText = null) {
  if (!state.attachedTabs.has(tabId)) return
  try {
    const parts = [
      `if (!window.__dshOverlayCtrl) { ${buildOverlayInstallScript(statusText || 'DSH AI 正在操作')}; }`,
    ]
    if (statusText) parts.push(`window.__dshOverlayCtrl.setStatus(${JSON.stringify(String(statusText))});`)
    if (Number.isFinite(x) && Number.isFinite(y)) {
      parts.push(`window.__dshOverlayCtrl.moveTo(${Math.round(x)}, ${Math.round(y)});`)
      if (click) parts.push(`window.__dshOverlayCtrl.ripple(${Math.round(x)}, ${Math.round(y)});`)
    }
    await cdp(tabId, 'Runtime.evaluate', { expression: `(() => { ${parts.join(' ')} })()`, returnByValue: true })
  } catch {}
}

async function removeOverlay(tabId) {
  if (!state.attachedTabs.has(tabId)) return
  try {
    await cdp(tabId, 'Runtime.evaluate', {
      expression: 'if (window.__dshOverlayCtrl) window.__dshOverlayCtrl.destroy();',
      returnByValue: true,
    })
  } catch {}
}

// Listen for in-page "接管" / "停止" button clicks via CDP Runtime.bindingCalled
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === 'Runtime.bindingCalled' && params && params.name === OVERLAY_BINDING) {
    let payload = {}
    try { payload = JSON.parse(String(params.payload || '{}')) } catch {}
    const tabId = source && source.tabId
    if (payload.action === 'take_control' && tabId !== undefined) {
      pushLog('user', `Operator clicked Take Control on tab #${tabId}`)
      detachTab(tabId).then(() => chrome.tabs.ungroup([tabId]).catch(() => {}))
      sendWs({ event: 'take_control', data: { by: 'in-page-bar', tabId } })
    } else if (payload.action === 'stop') {
      pushLog('user', 'Operator clicked Stop on in-page bar')
      executeRpc('tabs.releaseAll', {}).catch(() => {})
      sendWs({ event: 'take_control', data: { by: 'in-page-stop', tabId } })
    }
  }
})

// ---------------------------------------------------------------- Tab Group & Debugger management

async function ensureTabInGroup(tabId) {
  let gid = state.groupId
  if (gid !== null) {
    try {
      await chrome.tabGroups.get(gid)
    } catch {
      gid = null
      state.groupId = null
    }
  }
  const groupId = gid !== null
    ? await chrome.tabs.group({ tabIds: [tabId], groupId: gid })
    : await chrome.tabs.group({ tabIds: [tabId] })
  state.groupId = groupId
  await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR }).catch(() => {})
  state.controlledTabs.add(tabId)
  state.activeControlledTabId = tabId
  broadcastState()
  return groupId
}

async function ensureDebugger(tabId, statusText) {
  const tab = await chrome.tabs.get(tabId)
  if (!tab) throw new Error(`Tab ${tabId} not found`)
  if (isBlockedUrl(tab.url)) throw new Error(`Privileged URL blocked: ${tab.url}`)
  if (!state.controlledTabs.has(tabId)) {
    throw new Error(`Tab ${tabId} is not inside the DSH Agent group`)
  }
  if (!state.attachedTabs.has(tabId)) {
    await chrome.debugger.attach({ tabId }, '1.3')
    state.attachedTabs.add(tabId)
  }
  await ensureOverlay(tabId, statusText || 'DSH AI 正在操作此标签页')
  return tab
}

async function detachTab(tabId) {
  await removeOverlay(tabId)
  if (state.attachedTabs.has(tabId)) {
    await chrome.debugger.detach({ tabId }).catch(() => {})
    state.attachedTabs.delete(tabId)
  }
  state.controlledTabs.delete(tabId)
  if (state.activeControlledTabId === tabId) {
    state.activeControlledTabId = state.controlledTabs.values().next().value ?? null
  }
  broadcastState()
}

function cdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params)
}

async function resolveTabId(requestedTabId) {
  if (requestedTabId !== undefined && requestedTabId !== null) {
    const id = Number(requestedTabId)
    if (state.controlledTabs.has(id)) return id
  }
  if (state.activeControlledTabId && state.controlledTabs.has(state.activeControlledTabId)) {
    return state.activeControlledTabId
  }
  const first = state.controlledTabs.values().next().value
  if (first !== undefined) return first
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false })
  await ensureTabInGroup(tab.id)
  return tab.id
}

// Instant takeover when user drags a tab out of DSH Agent group; re-inject overlay on navigation complete
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!state.controlledTabs.has(tabId)) return
  if (changeInfo.groupId !== undefined && changeInfo.groupId !== state.groupId) {
    pushLog('user', `Tab ${tabId} dragged out of group — control revoked`)
    detachTab(tabId)
    sendWs({ event: 'tab_revoked', data: { tabId } })
    return
  }
  if (changeInfo.status === 'complete' && state.attachedTabs.has(tabId) && tab && !isBlockedUrl(tab.url)) {
    ensureOverlay(tabId, 'DSH AI 正在浏览页面')
  }
})

chrome.tabs.onRemoved.addListener((tabId) => {
  if (state.controlledTabs.has(tabId) || state.attachedTabs.has(tabId)) {
    state.controlledTabs.delete(tabId)
    state.attachedTabs.delete(tabId)
    if (state.activeControlledTabId === tabId) {
      state.activeControlledTabId = state.controlledTabs.values().next().value ?? null
    }
    broadcastState()
  }
})

chrome.debugger.onDetach.addListener((source) => {
  if (source && source.tabId !== undefined) {
    state.attachedTabs.delete(source.tabId)
    broadcastState()
  }
})

// ---------------------------------------------------------------- CDP Input helpers

const KEY_DEFS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13 },
  return: { key: 'Enter', code: 'Enter', vk: 13 },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  space: { key: ' ', code: 'Space', vk: 32 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
}

async function dispatchKeyCombo(tabId, combo) {
  const parts = String(combo || 'Enter').split('+').map((p) => p.trim()).filter(Boolean)
  let modifiers = 0
  let mainKey = 'Enter'
  for (const part of parts) {
    const low = part.toLowerCase()
    if (low === 'alt') modifiers |= 1
    else if (low === 'ctrl' || low === 'control') modifiers |= 2
    else if (low === 'meta' || low === 'cmd' || low === 'win') modifiers |= 4
    else if (low === 'shift') modifiers |= 8
    else mainKey = part
  }
  const def = KEY_DEFS[mainKey.toLowerCase()] || {
    key: mainKey,
    code: mainKey.length === 1 ? `Key${mainKey.toUpperCase()}` : mainKey,
    vk: mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0,
  }
  await cdp(tabId, 'Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    modifiers,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.vk,
    nativeVirtualKeyCode: def.vk,
  })
  if (def.key === 'Enter' || def.key === ' ') {
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'char', modifiers, text: def.key === 'Enter' ? '\r' : ' ' })
  }
  await cdp(tabId, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    modifiers,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.vk,
    nativeVirtualKeyCode: def.vk,
  })
}

async function dispatchMouseClick(tabId, x, y, button = 'left', clickCount = 1, label = '') {
  await animateOverlayCursor(tabId, x, y, false, label ? `DSH AI · 点击「${label.slice(0, 24)}」` : 'DSH AI · 正在点击')
  await sleep(170)
  await animateOverlayCursor(tabId, x, y, true, null)
  await sleep(70)
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 })
  for (let i = 1; i <= clickCount; i += 1) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i })
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i })
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Wait for a tab to reach status="complete" (returns immediately if already loaded, capped at maxMs). */
function waitForTabComplete(tabId, maxMs = 3500) {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpd)
      resolve()
    }
    const onUpd = (id, info) => {
      if (id === tabId && info.status === 'complete') finish()
    }
    chrome.tabs.onUpdated.addListener(onUpd)
    const timer = setTimeout(finish, maxMs)
    chrome.tabs.get(tabId).then((t) => {
      if (t && t.status === 'complete' && t.url && t.url !== 'about:blank') finish()
    }).catch(() => finish())
  })
}

// ---------------------------------------------------------------- RPC Handlers

async function handleRpc(id, method, params) {
  try {
    const result = await executeRpc(method, params)
    sendWs({ id, ok: true, result })
  } catch (err) {
    const message = String(err && err.message ? err.message : err)
    pushLog('error', `${method}: ${message}`)
    sendWs({ id, ok: false, error: { code: 'EXT_RPC_ERROR', message } })
  }
}

async function executeRpc(method, p) {
  if (method === 'tabs.list') {
    const tabs = []
    for (const tabId of state.controlledTabs) {
      try {
        const t = await chrome.tabs.get(tabId)
        tabs.push({
          tabId: t.id,
          url: t.url,
          title: t.title,
          active: t.id === state.activeControlledTabId,
          attached: state.attachedTabs.has(t.id),
        })
      } catch {
        state.controlledTabs.delete(tabId)
      }
    }
    return { ok: true, channel: 'extension', groupId: state.groupId, activeTabId: state.activeControlledTabId, count: tabs.length, tabs }
  }

  if (method === 'tabs.info') {
    const tabId = await resolveTabId(p.tabId)
    const t = await chrome.tabs.get(tabId)
    return { ok: true, tabId: t.id, url: t.url, title: t.title }
  }

  if (method === 'tabs.open') {
    const url = p.url ? String(p.url) : 'about:blank'
    if (isBlockedUrl(url)) return { ok: false, code: 'BLOCKED_URL', message: `Privileged URL blocked: ${url}` }
    const tab = await chrome.tabs.create({ url, active: Boolean(p.active) })
    await ensureTabInGroup(tab.id)
    if (url !== 'about:blank') await waitForTabComplete(tab.id, 3500)
    await ensureDebugger(tab.id, 'DSH AI · 正在打开页面').catch(() => {})
    const fresh = await chrome.tabs.get(tab.id)
    pushLog('agent', `Opened tab #${tab.id}: ${url}`)
    return { ok: true, channel: 'extension', tabId: fresh.id, url: fresh.url, title: fresh.title, groupId: state.groupId }
  }

  if (method === 'tabs.adoptActive') {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    if (!active) return { ok: false, code: 'NO_ACTIVE_TAB', message: 'No active tab found' }
    if (isBlockedUrl(active.url)) return { ok: false, code: 'BLOCKED_URL', message: `Privileged URL blocked: ${active.url}` }
    await ensureTabInGroup(active.id)
    await ensureDebugger(active.id, 'DSH AI · 已接管当前标签页').catch(() => {})
    pushLog('agent', `Adopted active tab #${active.id}: ${active.title}`)
    return { ok: true, channel: 'extension', tabId: active.id, url: active.url, title: active.title, groupId: state.groupId }
  }

  if (method === 'tabs.switch') {
    const tabId = Number(p.tabId)
    if (!state.controlledTabs.has(tabId)) return { ok: false, code: 'TAB_NOT_FOUND', message: `Tab ${tabId} not in DSH Agent group` }
    state.activeControlledTabId = tabId
    if (p.active) await chrome.tabs.update(tabId, { active: true })
    const t = await chrome.tabs.get(tabId)
    return { ok: true, channel: 'extension', tabId: t.id, url: t.url, title: t.title }
  }

  if (method === 'tabs.close') {
    const tabId = await resolveTabId(p.tabId)
    await detachTab(tabId)
    await chrome.tabs.remove(tabId).catch(() => {})
    return { ok: true, channel: 'extension', closedTabId: tabId, activeTabId: state.activeControlledTabId }
  }

  if (method === 'tabs.release') {
    const tabId = await resolveTabId(p.tabId)
    await detachTab(tabId)
    await chrome.tabs.ungroup([tabId]).catch(() => {})
    return { ok: true, channel: 'extension', releasedTabId: tabId }
  }

  if (method === 'tabs.releaseAll') {
    const ids = Array.from(state.controlledTabs)
    for (const id of ids) await detachTab(id)
    if (ids.length > 0) await chrome.tabs.ungroup(ids).catch(() => {})
    state.groupId = null
    broadcastState()
    return { ok: true, released: ids }
  }

  if (method === 'page.navigate') {
    const tabId = await resolveTabId(p.tabId)
    await ensureDebugger(tabId, 'DSH AI · 正在跳转页面')
    const action = String(p.action || 'goto')
    if (action === 'goto') {
      if (isBlockedUrl(p.url)) return { ok: false, code: 'BLOCKED_URL', message: `Privileged URL blocked: ${p.url}` }
      await cdp(tabId, 'Page.navigate', { url: String(p.url) })
    } else if (action === 'reload') {
      await cdp(tabId, 'Page.reload', {})
    } else if (action === 'back' || action === 'forward') {
      const hist = await cdp(tabId, 'Page.getNavigationHistory', {})
      const idx = hist.currentIndex + (action === 'back' ? -1 : 1)
      if (hist.entries && hist.entries[idx]) {
        await cdp(tabId, 'Page.navigateToHistoryEntry', { entryId: hist.entries[idx].id })
      }
    }
    if (p.waitMs) await sleep(Math.min(10000, Number(p.waitMs)))
    else await waitForTabComplete(tabId, 3000)
    await ensureOverlay(tabId, 'DSH AI · 正在读取页面')
    const t = await chrome.tabs.get(tabId)
    pushLog('agent', `Navigated tab #${tabId} -> ${t.url}`)
    return { ok: true, channel: 'extension', tabId: t.id, url: t.url, title: t.title }
  }

  if (method === 'page.eval') {
    const tabId = await resolveTabId(p.tabId)
    await ensureDebugger(tabId)
    const r = await cdp(tabId, 'Runtime.evaluate', { expression: String(p.expression), returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) {
      return { ok: false, code: 'EVAL_ERROR', message: r.exceptionDetails.text || 'Runtime.evaluate exception' }
    }
    return { ok: true, tabId, value: r.result ? r.result.value : null }
  }

  if (method === 'page.snapshot') {
    const tabId = await resolveTabId(p.tabId)
    await ensureDebugger(tabId, 'DSH AI · 正在分析页面')
    const r = await cdp(tabId, 'Runtime.evaluate', { expression: String(p.expression), returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) {
      return { ok: false, code: 'SNAPSHOT_EVAL_ERROR', message: r.exceptionDetails.text || 'snapshot failed' }
    }
    const snap = (r.result && r.result.value) || {}
    let screenshotBase64 = null
    if (p.screenshot) {
      // Briefly hide floating bar so model sees unobstructed page content
      await cdp(tabId, 'Runtime.evaluate', { expression: 'window.__dshOverlayCtrl?.setBarVisible(false)' }).catch(() => {})
      const shot = await cdp(tabId, 'Page.captureScreenshot', { format: 'png' })
      await cdp(tabId, 'Runtime.evaluate', { expression: 'window.__dshOverlayCtrl?.setBarVisible(true)' }).catch(() => {})
      screenshotBase64 = shot && shot.data ? shot.data : null
    }
    return { ok: true, channel: 'extension', tabId, ...snap, ...(screenshotBase64 ? { screenshotBase64 } : {}) }
  }

  if (method === 'page.act') {
    const tabId = await resolveTabId(p.tabId)
    await ensureDebugger(tabId)
    const action = String(p.action || '')
    const x = p.x !== undefined ? Number(p.x) : undefined
    const y = p.y !== undefined ? Number(p.y) : undefined

    if (action === 'click' || action === 'double-click' || action === 'right-click') {
      if (x === undefined || y === undefined) return { ok: false, code: 'BAD_ARGS', message: `${action} requires coordinates or ref` }
      const button = action === 'right-click' ? 'right' : (p.button || 'left')
      const count = action === 'double-click' ? 2 : Number(p.clickCount || 1)
      await dispatchMouseClick(tabId, x, y, button, count, p.label || '')
    } else if (action === 'hover' || action === 'move') {
      await animateOverlayCursor(tabId, x, y, false, 'DSH AI · 正在悬停')
      await sleep(70)
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 })
    } else if (action === 'type' || action === 'fill') {
      if (x !== undefined && y !== undefined) {
        await dispatchMouseClick(tabId, x, y, 'left', 1, p.label || '输入框')
        await sleep(30)
      }
      await updateOverlayStatus(tabId, 'DSH AI · 正在输入内容')
      if (p.clear || action === 'fill') {
        await dispatchKeyCombo(tabId, 'Control+a')
        await dispatchKeyCombo(tabId, 'Backspace')
      }
      if (p.text !== undefined && p.text !== null && String(p.text) !== '') {
        await cdp(tabId, 'Input.insertText', { text: String(p.text) })
      }
      if (p.enter) await dispatchKeyCombo(tabId, 'Enter')
    } else if (action === 'press' || action === 'key') {
      await updateOverlayStatus(tabId, `DSH AI · 按键 ${p.keys || 'Enter'}`)
      await dispatchKeyCombo(tabId, p.keys || 'Enter')
    } else if (action === 'scroll') {
      const dx = Number(p.dx ?? 0)
      const dy = Number(p.dy ?? (p.direction === 'up' ? -500 : 500))
      const sx = x !== undefined ? x : 520
      const sy = y !== undefined ? y : 340
      await animateOverlayCursor(tabId, sx, sy, false, dy < 0 ? 'DSH AI · 向上滚动' : 'DSH AI · 向下滚动')
      await sleep(90)
      await cdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: sx,
        y: sy,
        deltaX: dx,
        deltaY: dy,
      })
    } else if (action === 'wait') {
      await sleep(Math.max(10, Math.min(15000, Number(p.ms ?? 500))))
    } else {
      return { ok: false, code: 'BAD_ACTION', message: `unsupported action: ${action}` }
    }
    await sleep(80)
    await updateOverlayStatus(tabId, 'DSH AI · 思考下一步…')
    return { ok: true, channel: 'extension', tabId, action }
  }

  if (method === 'page.wait') {
    const tabId = await resolveTabId(p.tabId)
    await ensureDebugger(tabId, 'DSH AI · 等待页面就绪…')
    const timeoutMs = Math.max(500, Math.min(60000, Number(p.timeoutMs || 15000)))
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const t = await chrome.tabs.get(tabId)
      if (p.urlContains && String(t.url || '').includes(String(p.urlContains))) {
        return { ok: true, tabId, elapsedMs: Date.now() - started, url: t.url }
      }
      if (p.selector || p.text) {
        const expr = p.selector
          ? `Boolean(document.querySelector(${JSON.stringify(String(p.selector))}))`
          : `Boolean((document.body && document.body.innerText || '').includes(${JSON.stringify(String(p.text))}))`
        const r = await cdp(tabId, 'Runtime.evaluate', { expression: expr, returnByValue: true })
        if (r && r.result && r.result.value === true) {
          return { ok: true, tabId, elapsedMs: Date.now() - started, url: t.url }
        }
      }
      await sleep(250)
    }
    return { ok: false, code: 'TIMEOUT', elapsedMs: Date.now() - started }
  }

  return { ok: false, code: 'UNKNOWN_METHOD', message: `unknown RPC method: ${method}` }
}

// ---------------------------------------------------------------- Side panel message handling

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'get_state') {
      if (!state.connected) connect()
      const tabs = []
      for (const tabId of state.controlledTabs) {
        try {
          const t = await chrome.tabs.get(tabId)
          tabs.push({ tabId: t.id, title: t.title, url: t.url })
        } catch {}
      }
      sendResponse({
        connected: state.connected,
        port: state.port,
        token: state.token,
        controlledTabs: tabs,
        pendingApprovals: state.pendingApprovals,
        logs: state.logs,
      })
      return
    }
    if (msg.type === 'save_config') {
      state.port = Number(msg.port || 19222)
      state.token = String(msg.token || '').trim()
      await chrome.storage.local.set({ port: state.port, token: state.token })
      if (state.ws) { try { state.ws.close() } catch {} }
      state.connecting = false
      await connect()
      sendResponse({ ok: true })
      return
    }
    if (msg.type === 'adopt_active') {
      const r = await executeRpc('tabs.adoptActive', {})
      sendResponse(r)
      return
    }
    if (msg.type === 'take_control') {
      await executeRpc('tabs.releaseAll', {})
      sendWs({ event: 'take_control', data: { by: 'sidepanel' } })
      pushLog('user', 'Operator took control — AI paused')
      sendResponse({ ok: true })
      return
    }
    if (msg.type === 'resume') {
      sendWs({ event: 'resume', data: { by: 'sidepanel' } })
      pushLog('user', 'Operator resumed AI')
      sendResponse({ ok: true })
      return
    }
    if (msg.type === 'approval_decision') {
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== msg.id)
      sendWs({ event: 'approval_decision', data: { id: msg.id, decision: msg.decision } })
      pushLog('approval', `Decision for ${msg.id}: ${msg.decision}`)
      broadcastState()
      sendResponse({ ok: true })
      return
    }
    if (msg.type === 'release_tab') {
      await executeRpc('tabs.release', { tabId: msg.tabId })
      sendResponse({ ok: true })
      return
    }
  })()
  return true
})

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {})
connect()
