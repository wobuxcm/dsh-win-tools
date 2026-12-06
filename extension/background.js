/**
 * DSH Muse Browser Bridge — Chrome MV3 Service Worker.
 *
 * Implements Muse-style local browser automation:
 *  - Sandboxes all AI-controlled tabs inside a dedicated "DSH Agent" Tab Group.
 *  - Uses `chrome.debugger` (CDP 1.3) for Shadow-DOM-aware DOM/AX inspection,
 *    trusted native input dispatch, and background tab screenshots without
 *    stealing user focus.
 *  - Hard-blocks privileged browser URLs (chrome://, edge://, settings, passwords).
 *  - Instantly detaches if the user drags a tab out of the DSH Agent group or
 *    clicks "Take Control" in the side panel.
 */

const GROUP_TITLE = 'DSH Agent'
const GROUP_COLOR = 'cyan'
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

// ---------------------------------------------------------------- WebSocket bridge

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
  await loadConfig()
  if (!state.token) {
    state.connected = false
    broadcastState()
    return
  }
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return
  }
  const url = `ws://127.0.0.1:${state.port}?token=${encodeURIComponent(state.token)}`
  try {
    const ws = new WebSocket(url)
    state.ws = ws
    ws.onopen = () => {
      state.connected = true
      sendWs({ event: 'hello', data: { name: 'dsh-muse-extension', version: '0.3.1' } })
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
      if (state.ws === ws) state.ws = null
      state.connected = false
      broadcastState()
      scheduleReconnect()
    }
    ws.onerror = () => {
      try { ws.close() } catch {}
    }
  } catch {
    scheduleReconnect()
  }
}

function scheduleReconnect() {
  if (state.reconnectTimer) clearTimeout(state.reconnectTimer)
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null
    connect()
  }, 3000)
}

// Keep MV3 service worker awake while connected
chrome.alarms.create('dsh-keepalive', { periodInMinutes: 0.4 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'dsh-keepalive') {
    if (!state.connected && state.token) connect()
    else if (state.connected) sendWs({ event: 'heartbeat', data: { tabs: state.controlledTabs.size } })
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

async function ensureDebugger(tabId) {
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
  return tab
}

async function detachTab(tabId) {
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
  // Auto-open a clean blank tab inside the DSH Agent group
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false })
  await ensureTabInGroup(tab.id)
  return tab.id
}

// Instant takeover when user drags a tab out of the DSH Agent group
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (state.controlledTabs.has(tabId) && changeInfo.groupId !== undefined && changeInfo.groupId !== state.groupId) {
    pushLog('user', `Tab ${tabId} dragged out of group — control revoked`)
    detachTab(tabId)
    sendWs({ event: 'tab_revoked', data: { tabId } })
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

async function dispatchMouseClick(tabId, x, y, button = 'left', clickCount = 1) {
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 })
  for (let i = 1; i <= clickCount; i += 1) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i })
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i })
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
    if (url !== 'about:blank') await sleep(900)
    const fresh = await chrome.tabs.get(tab.id)
    pushLog('agent', `Opened tab #${tab.id}: ${url}`)
    return { ok: true, channel: 'extension', tabId: fresh.id, url: fresh.url, title: fresh.title, groupId: state.groupId }
  }

  if (method === 'tabs.adoptActive') {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    if (!active) return { ok: false, code: 'NO_ACTIVE_TAB', message: 'No active tab found' }
    if (isBlockedUrl(active.url)) return { ok: false, code: 'BLOCKED_URL', message: `Privileged URL blocked: ${active.url}` }
    await ensureTabInGroup(active.id)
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
    await ensureDebugger(tabId)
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
    await sleep(Math.max(400, Number(p.waitMs || 700)))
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
    await ensureDebugger(tabId)
    const r = await cdp(tabId, 'Runtime.evaluate', { expression: String(p.expression), returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) {
      return { ok: false, code: 'SNAPSHOT_EVAL_ERROR', message: r.exceptionDetails.text || 'snapshot failed' }
    }
    const snap = (r.result && r.result.value) || {}
    let screenshotBase64 = null
    if (p.screenshot) {
      const shot = await cdp(tabId, 'Page.captureScreenshot', { format: 'png' })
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
      await dispatchMouseClick(tabId, x, y, button, count)
    } else if (action === 'hover' || action === 'move') {
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 })
    } else if (action === 'type' || action === 'fill') {
      if (x !== undefined && y !== undefined) {
        await dispatchMouseClick(tabId, x, y, 'left', 1)
        await sleep(50)
      }
      if (p.clear || action === 'fill') {
        await dispatchKeyCombo(tabId, 'Control+a')
        await dispatchKeyCombo(tabId, 'Backspace')
      }
      if (p.text !== undefined && p.text !== null && String(p.text) !== '') {
        await cdp(tabId, 'Input.insertText', { text: String(p.text) })
      }
      if (p.enter) await dispatchKeyCombo(tabId, 'Enter')
    } else if (action === 'press' || action === 'key') {
      await dispatchKeyCombo(tabId, p.keys || 'Enter')
    } else if (action === 'scroll') {
      const dx = Number(p.dx ?? 0)
      const dy = Number(p.dy ?? (p.direction === 'up' ? -500 : 500))
      await cdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: x !== undefined ? x : 400,
        y: y !== undefined ? y : 300,
        deltaX: dx,
        deltaY: dy,
      })
    } else if (action === 'wait') {
      await sleep(Math.max(10, Math.min(15000, Number(p.ms ?? 500))))
    } else {
      return { ok: false, code: 'BAD_ACTION', message: `unsupported action: ${action}` }
    }
    await sleep(150)
    return { ok: true, channel: 'extension', tabId, action }
  }

  if (method === 'page.wait') {
    const tabId = await resolveTabId(p.tabId)
    await ensureDebugger(tabId)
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
