/**
 * Sentinel safety, privacy redaction, and human-in-the-loop approval/handoff engine.
 *
 * Three risk tiers:
 *  - L0 (read):    always allowed
 *  - L1 (write):   allowed unless paused or targeting a blocked privileged URL
 *  - L2 (commit):  high-risk / irreversible actions (payment, checkout, account
 *                  authorization, destructive delete, external send) trigger
 *                  either an interactive approval gate (default) or hard block
 *                  (PC_SENTINEL_MODE=block).
 *
 * Also implements Muse-style privacy safeguards:
 *  - hard URL blocklist for browser settings, extensions, passwords, history
 *  - DOM / snapshot field redaction for passwords and payment card inputs
 *  - interactive handoff (pc_handoff) for CAPTCHAs, 2FA, and QR logins
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const HOME = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
  ? process.env.DSH_HOME.trim()
  : join(homedir(), '.dsh')

export const SENTINEL_PATHS = {
  dir: join(HOME, 'sentinel'),
  handoffFile: join(HOME, 'cua.handoff'),
  approvalDir: join(HOME, 'sentinel', 'approvals'),
  allowlistFile: join(HOME, 'sentinel', 'session-allow.json'),
}

/**
 * Bilingual L2 high-risk action keywords checked against window titles, URLs,
 * and target element labels/text.
 */
export const DEFAULT_BLACKLIST = [
  // Chinese financial / payment / commit
  '支付', '充值', '购买', '授权', '扫码', '付款', '收银', '转账', '下单', '结算', '微信支付', '支付宝',
  '确认提交订单', '立即支付', '确认转账', '永久删除', '注销账号',
  // English financial / payment / commit
  'checkout', 'place order', 'pay now', 'confirm purchase', 'complete payment',
  'wire transfer', 'send money', 'authorize app', 'delete account', 'permanently delete',
]

/**
 * Browser URL prefixes that the agent must never read or automate (Muse hard blocklist).
 */
export const BLOCKED_URL_PREFIXES = [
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

/**
 * Sensitive URL substrings (password managers, credential vaults).
 */
export const BLOCKED_URL_PATTERNS = [
  /passwords\.google\.com/i,
  /chrome:\/\/settings/i,
  /edge:\/\/settings/i,
]

/**
 * Sensitive HTML input / ARIA patterns whose values must be stripped before
 * returning DOM or accessibility data to the model.
 */
const SENSITIVE_FIELD_RE = /(password|passwd|pwd|passcode|pin|cvv|cvc|card.?number|credit.?card|cc-number|cc-csc|ssn|secret|api.?key|private.?key|token|otp|验证码|密码|口令|银行卡|安全码)/i

/** In-memory session-scoped approvals granted by the operator ("approve_domain" / "approve_keyword"). */
const sessionApprovals = new Set()

/** External hook that an extension / UI can attach to receive approval prompts directly. */
let uiApprovalHandler = null

export function setUiApprovalHandler(fn) {
  uiApprovalHandler = typeof fn === 'function' ? fn : null
}

/**
 * Determine current Sentinel mode:
 *  - 'gate'  : interactive operator approval dialog / UI gate (default)
 *  - 'block' : immediate BLOCKED_KEYWORD refusal (legacy / strict CI)
 *  - 'allow' : log-only (explicit opt-in via PC_SENTINEL_MODE=allow)
 */
export function sentinelMode() {
  const raw = String(process.env.PC_SENTINEL_MODE || 'gate').trim().toLowerCase()
  if (raw === 'block' || raw === 'allow' || raw === 'gate') return raw
  return 'gate'
}

/**
 * Pure check: returns the first matched L2 keyword across titles / URLs / element labels.
 * @param {Array<string|null|undefined>} texts
 * @param {string[]} [extraKeywords]
 * @returns {{keyword: string, text: string}|null}
 */
export function blacklistHit(texts, extraKeywords = []) {
  const list = extraKeywords.length > 0 ? [...DEFAULT_BLACKLIST, ...extraKeywords] : DEFAULT_BLACKLIST
  for (const raw of texts || []) {
    if (!raw) continue
    const s = String(raw)
    const lower = s.toLowerCase()
    for (const kw of list) {
      if (lower.includes(kw.toLowerCase())) return { keyword: kw, text: s }
    }
  }
  return null
}

/**
 * Check whether a URL is forbidden by the hard browser blocklist.
 * @param {string} url
 * @returns {{blocked: boolean, reason?: string, url?: string}}
 */
export function checkBlockedUrl(url) {
  if (!url) return { blocked: false }
  const s = String(url).trim()
  const lower = s.toLowerCase()
  for (const prefix of BLOCKED_URL_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return { blocked: true, reason: `privileged URL prefix blocked: ${prefix}`, url: s }
    }
  }
  for (const re of BLOCKED_URL_PATTERNS) {
    if (re.test(s)) {
      return { blocked: true, reason: `sensitive URL blocked: ${re}`, url: s }
    }
  }
  return { blocked: false }
}

/**
 * Muse-style privacy redactor for DOM / accessibility node objects.
 * Strips values from password / payment / secret fields recursively without mutating the input.
 * @param {any} node
 * @returns {any}
 */
export function redactSensitiveTree(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(redactSensitiveTree)

  const copy = { ...node }
  const inputType = String(copy.inputType || copy.type || '').toLowerCase()
  const role = String(copy.role || '').toLowerCase()
  const descriptor = [copy.name, copy.label, copy.placeholder, copy.autocomplete, copy.id, copy.ariaLabel]
    .filter(Boolean)
    .join(' ')

  const isPassword = inputType === 'password' || role === 'password' || SENSITIVE_FIELD_RE.test(descriptor)
  if (isPassword) {
    if (copy.value !== undefined && copy.value !== '') copy.value = '[REDACTED]'
    if (copy.text !== undefined && copy.text !== '' && (inputType === 'password' || role === 'password')) {
      copy.text = '[REDACTED]'
    }
    copy.sensitive = true
  }

  if (Array.isArray(copy.children)) {
    copy.children = copy.children.map(redactSensitiveTree)
  }
  if (Array.isArray(copy.elements)) {
    copy.elements = copy.elements.map(redactSensitiveTree)
  }
  if (copy.tree && typeof copy.tree === 'object') {
    copy.tree = redactSensitiveTree(copy.tree)
  }
  if (copy.data && typeof copy.data === 'object') {
    copy.data = redactSensitiveTree(copy.data)
  }
  return copy
}

function approvalKey(ctx) {
  const domain = ctx.url ? safeOrigin(ctx.url) : ''
  return `${ctx.keyword || ''}|${domain || ctx.windowTitle || ''}`
}

function safeOrigin(url) {
  try { return new URL(url).origin } catch { return '' }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Show a lightweight topmost WinForms confirmation dialog via PowerShell
 * (only spawned when an L2 high-risk action actually needs operator approval).
 * Also watches the approval file so the indicator pill or browser side panel
 * can resolve the same request without touching the dialog.
 */
async function promptOperatorWinForms({ id, title, summary, detail, timeoutMs = 120000 }) {
  mkdirSync(SENTINEL_PATHS.approvalDir, { recursive: true })
  const reqFile = join(SENTINEL_PATHS.approvalDir, `${id}.request.json`)
  const resFile = join(SENTINEL_PATHS.approvalDir, `${id}.decision.json`)
  writeFileSync(reqFile, JSON.stringify({ id, title, summary, detail, createdAt: new Date().toISOString() }, null, 2))

  // Notify browser sidepanel / external UI if attached
  if (uiApprovalHandler) {
    try { uiApprovalHandler({ id, title, summary, detail, resFile }) } catch {}
  }

  const b64Title = Buffer.from(String(title || 'DSH Sentinel Approval'), 'utf8').toString('base64')
  const b64Body = Buffer.from(
    `${summary}\n\n${detail}\n\nYes = Approve once\nNo = Deny action\nCancel = Pause AI (Take control)`,
    'utf8',
  ).toString('base64')

  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    `$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Title}'))`,
    `$b = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Body}'))`,
    '$r = [System.Windows.Forms.MessageBox]::Show($b, $t, [System.Windows.Forms.MessageBoxButtons]::YesNoCancel, [System.Windows.Forms.MessageBoxIcon]::Warning, [System.Windows.Forms.MessageBoxDefaultButton]::Button2, [System.Windows.Forms.MessageBoxOptions]::DefaultDesktopOnly)',
    '$r.ToString()',
  ].join('; ')

  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      windowsHide: true,
    })

    const finish = (decision, source) => {
      if (settled) return
      settled = true
      clearInterval(poller)
      clearTimeout(timer)
      try { child.kill() } catch {}
      try { rmSync(reqFile, { force: true }) } catch {}
      try { rmSync(resFile, { force: true }) } catch {}
      resolve({ decision, source })
    }

    child.stdout.on('data', (d) => { stdout += d })
    child.on('close', () => {
      const val = stdout.trim().toLowerCase()
      if (val === 'yes') finish('approve_once', 'dialog')
      else if (val === 'cancel') finish('take_control', 'dialog')
      else finish('deny', 'dialog')
    })
    child.on('error', () => finish('deny', 'dialog-error'))

    // Allow external UI (indicator / Chrome sidepanel) to write decision file
    const poller = setInterval(() => {
      if (existsSync(resFile)) {
        try {
          const data = JSON.parse(readFileSync(resFile, 'utf8'))
          finish(String(data.decision || 'deny'), String(data.source || 'ui'))
        } catch {
          finish('deny', 'ui-parse-error')
        }
      }
    }, 250)

    const timer = setTimeout(() => finish('timeout', 'timeout'), timeoutMs)
  })
}

/**
 * Resolve an in-flight approval request externally (called by Chrome extension side panel or indicator).
 * @param {string} id
 * @param {'approve_once'|'approve_session'|'deny'|'take_control'} decision
 * @param {string} [source]
 */
export function submitApprovalDecision(id, decision, source = 'extension') {
  mkdirSync(SENTINEL_PATHS.approvalDir, { recursive: true })
  const resFile = join(SENTINEL_PATHS.approvalDir, `${id}.decision.json`)
  writeFileSync(resFile, JSON.stringify({ id, decision, source, at: new Date().toISOString() }))
  return { ok: true, id, decision }
}

/**
 * Evaluate Sentinel policy before executing a write action.
 *
 * @param {object} ctx
 * @param {string} ctx.action - description of action (e.g. "pc_act click", "browser_act click")
 * @param {Array<string|null|undefined>} ctx.texts - window titles, URLs, element labels/names
 * @param {string} [ctx.url] - optional browser URL
 * @param {string} [ctx.windowTitle] - optional window title
 * @param {boolean} [ctx.skipApproval] - force non-interactive block if true
 * @param {number} [ctx.approvalTimeoutMs]
 * @param {(on:boolean)=>any} [ctx.onTakeControl] - callback to pause the agent if operator chooses Take Control
 * @param {(entry:object)=>void} [ctx.log]
 * @returns {Promise<null|object>} null if allowed, or an error envelope if blocked/denied.
 */
export async function guardAction(ctx = {}) {
  const log = typeof ctx.log === 'function' ? ctx.log : () => {}

  // 1. Hard URL blocklist (never approvable)
  if (ctx.url) {
    const urlCheck = checkBlockedUrl(ctx.url)
    if (urlCheck.blocked) {
      log({ tool: 'sentinel', tier: 'BLOCKED_URL', url: ctx.url, reason: urlCheck.reason })
      return { ok: false, code: 'BLOCKED_URL', url: ctx.url, message: urlCheck.reason }
    }
  }

  // 2. Bilingual L2 high-risk keyword check
  const hit = blacklistHit(ctx.texts || [])
  if (!hit) return null

  const mode = ctx.skipApproval ? 'block' : sentinelMode()
  if (mode === 'allow') {
    log({ tool: 'sentinel', tier: 'L2_ALLOW_LOGGED', keyword: hit.keyword, action: ctx.action })
    return null
  }

  const key = approvalKey({ keyword: hit.keyword, url: ctx.url, windowTitle: ctx.windowTitle || hit.text })
  if (sessionApprovals.has(key)) {
    log({ tool: 'sentinel', tier: 'L2_SESSION_APPROVED', keyword: hit.keyword, action: ctx.action })
    return null
  }

  if (mode === 'block') {
    log({ tool: 'blacklist', keyword: hit.keyword, window: hit.text, action: ctx.action })
    return {
      ok: false,
      code: 'BLOCKED_KEYWORD',
      keyword: hit.keyword,
      window: hit.text,
      message: `refused: target matched high-risk keyword "${hit.keyword}"`,
    }
  }

  // 3. Interactive approval gate (default)
  const id = `appr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  log({ tool: 'sentinel', tier: 'L2_APPROVAL_REQUESTED', id, keyword: hit.keyword, action: ctx.action, target: hit.text })

  const res = await promptOperatorWinForms({
    id,
    title: 'DSH Sentinel — Confirm High-Risk Action',
    summary: `AI wants to execute: ${ctx.action || 'write action'}`,
    detail: `Matched guard: "${hit.keyword}"\nContext: ${String(hit.text || '').slice(0, 240)}${ctx.url ? `\nURL: ${ctx.url}` : ''}`,
    timeoutMs: Number(ctx.approvalTimeoutMs ?? 120000),
  })

  log({ tool: 'sentinel', tier: 'L2_APPROVAL_RESULT', id, decision: res.decision, source: res.source })

  if (res.decision === 'approve_once') return null
  if (res.decision === 'approve_session') {
    sessionApprovals.add(key)
    return null
  }
  if (res.decision === 'take_control') {
    if (typeof ctx.onTakeControl === 'function') {
      try { ctx.onTakeControl(true) } catch {}
    }
    return {
      ok: false,
      code: 'OPERATOR_TOOK_CONTROL',
      keyword: hit.keyword,
      window: hit.text,
      message: 'operator chose to take control; desktop automation is now paused',
    }
  }
  return {
    ok: false,
    code: res.decision === 'timeout' ? 'APPROVAL_TIMEOUT' : 'APPROVAL_DENIED',
    keyword: hit.keyword,
    window: hit.text,
    message: res.decision === 'timeout'
      ? `operator approval timed out for high-risk keyword "${hit.keyword}"`
      : `operator denied high-risk action matching "${hit.keyword}"`,
  }
}

/**
 * Request human-in-the-loop handoff (CAPTCHA, 2FA, QR login, manual verification)
 * while keeping all windows and browser tabs open.
 *
 * Writes %DSH_HOME%/cua.handoff so the indicator pill and Chrome side panel show
 * the reason, pops a non-destructive prompt, and waits until the human clicks
 * Resume (or cancels / times out).
 */
export async function requestHandoff({ reason, instructions = '', timeoutMs = 300000, wait = true, log = () => {} } = {}) {
  const id = `handoff-${Date.now()}`
  const payload = {
    id,
    reason: String(reason || 'Human intervention required'),
    instructions: String(instructions || 'Complete the step in the app/browser, then click Resume.'),
    createdAt: new Date().toISOString(),
  }
  mkdirSync(HOME, { recursive: true })
  writeFileSync(SENTINEL_PATHS.handoffFile, JSON.stringify(payload, null, 2))
  log({ tool: 'pc_handoff', event: 'requested', id, reason: payload.reason })

  if (!wait) {
    return { ok: true, status: 'waiting_for_human', id, handoffFile: SENTINEL_PATHS.handoffFile, ...payload }
  }

  const b64Title = Buffer.from('DSH Handoff — Your Turn', 'utf8').toString('base64')
  const b64Body = Buffer.from(
    `${payload.reason}\n\n${payload.instructions}\n\nKeep the target window/tab open.\nClick OK once you are done so AI can resume, or Cancel to abort.`,
    'utf8',
  ).toString('base64')

  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    `$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Title}'))`,
    `$b = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Body}'))`,
    '$r = [System.Windows.Forms.MessageBox]::Show($b, $t, [System.Windows.Forms.MessageBoxButtons]::OKCancel, [System.Windows.Forms.MessageBoxIcon]::Information, [System.Windows.Forms.MessageBoxDefaultButton]::Button1, [System.Windows.Forms.MessageBoxOptions]::DefaultDesktopOnly)',
    '$r.ToString()',
  ].join('; ')

  const started = Date.now()
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      windowsHide: true,
    })

    const finish = (ok, status) => {
      if (settled) return
      settled = true
      clearInterval(poller)
      clearTimeout(timer)
      try { child.kill() } catch {}
      try { rmSync(SENTINEL_PATHS.handoffFile, { force: true }) } catch {}
      log({ tool: 'pc_handoff', event: status, id, elapsedMs: Date.now() - started })
      resolve({ ok, status, id, reason: payload.reason, elapsedMs: Date.now() - started })
    }

    child.stdout.on('data', (d) => { stdout += d })
    child.on('close', () => {
      const val = stdout.trim().toLowerCase()
      if (val === 'ok') finish(true, 'resumed')
      else finish(false, 'cancelled_by_user')
    })
    child.on('error', () => finish(false, 'dialog_error'))

    // Allow external UI (indicator / Chrome sidepanel) to delete handoffFile to signal resume
    const poller = setInterval(() => {
      if (!existsSync(SENTINEL_PATHS.handoffFile)) finish(true, 'resumed_external')
    }, 300)

    const timer = setTimeout(() => finish(false, 'timeout'), Math.max(5000, Math.min(Number(timeoutMs || 300000), 1800000)))
  })
}

export function clearHandoff() {
  try { rmSync(SENTINEL_PATHS.handoffFile, { force: true }) } catch {}
  return { ok: true, active: false }
}

export function handoffStatus() {
  if (!existsSync(SENTINEL_PATHS.handoffFile)) return { ok: true, active: false }
  try {
    return { ok: true, active: true, ...JSON.parse(readFileSync(SENTINEL_PATHS.handoffFile, 'utf8')) }
  } catch {
    return { ok: true, active: true }
  }
}

export function clearSessionApprovals() {
  sessionApprovals.clear()
}
