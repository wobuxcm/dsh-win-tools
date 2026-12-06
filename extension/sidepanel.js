const elDot = document.getElementById('dot')
const elStatus = document.getElementById('statusText')
const elPort = document.getElementById('port')
const elToken = document.getElementById('token')
const elTabs = document.getElementById('tabsList')
const elLogs = document.getElementById('logList')
const elApprovals = document.getElementById('approvalsBox')

function renderApprovals(list) {
  elApprovals.innerHTML = ''
  for (const item of list || []) {
    const card = document.createElement('div')
    card.className = 'card approval'
    card.innerHTML = `
      <div class="approval-title">Sentinel Approval Required</div>
      <div class="approval-detail"></div>
      <div class="actions">
        <button class="ok" data-dec="approve_once">Approve Once</button>
        <button class="primary" data-dec="approve_session">Approve Domain</button>
        <button data-dec="deny">Deny</button>
        <button class="danger" data-dec="take_control">Take Control</button>
      </div>
    `
    card.querySelector('.approval-detail').textContent = `${item.summary || ''}\n${item.detail || ''}`
    for (const btn of card.querySelectorAll('button')) {
      btn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'approval_decision', id: item.id, decision: btn.dataset.dec })
      })
    }
    elApprovals.appendChild(card)
  }
}

function render(data) {
  elDot.className = data.connected ? 'dot on' : 'dot'
  elStatus.textContent = data.connected ? `Connected (:${data.port})` : 'Disconnected'
  if (data.port && !elPort.value) elPort.value = String(data.port)
  if (data.token && !elToken.value) elToken.value = String(data.token)

  renderApprovals(data.pendingApprovals)

  const tabs = data.controlledTabs || []
  if (tabs.length === 0) {
    elTabs.textContent = 'No tabs controlled yet.'
  } else {
    elTabs.innerHTML = ''
    for (const t of tabs) {
      const row = document.createElement('div')
      row.className = 'tab-item'
      const meta = document.createElement('div')
      meta.className = 'tab-meta'
      meta.title = t.url || ''
      meta.textContent = `#${t.tabId} ${t.title || t.url || 'Tab'}`
      const btn = document.createElement('button')
      btn.textContent = 'Release'
      btn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'release_tab', tabId: t.tabId }, refresh)
      })
      row.appendChild(meta)
      row.appendChild(btn)
      elTabs.appendChild(row)
    }
  }

  elLogs.innerHTML = ''
  for (const l of data.logs || []) {
    const row = document.createElement('div')
    row.className = 'log-row'
    row.innerHTML = `<span>${l.t}</span> <b>[${l.kind}]</b> `
    row.appendChild(document.createTextNode(l.text))
    elLogs.appendChild(row)
  }
}

function refresh() {
  chrome.runtime.sendMessage({ type: 'get_state' }, (resp) => {
    if (resp) render(resp)
  })
}

document.getElementById('btnConnect').addEventListener('click', () => {
  chrome.runtime.sendMessage({
    type: 'save_config',
    port: Number(elPort.value || 19222),
    token: elToken.value.trim(),
  }, refresh)
})
document.getElementById('btnAdopt').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'adopt_active' }, refresh)
})
document.getElementById('btnTakeControl').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'take_control' }, refresh)
})
document.getElementById('btnResume').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'resume' }, refresh)
})
document.getElementById('btnRefresh').addEventListener('click', refresh)

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'state_update') refresh()
})

refresh()
