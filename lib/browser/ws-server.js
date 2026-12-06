/**
 * Minimal, zero-dependency RFC 6455 WebSocket bridge on 127.0.0.1 for the
 * Muse-style Chrome MV3 extension (`extension/`).
 *
 * Security:
 *  - Binds strictly to 127.0.0.1 (loopback only).
 *  - Generates a persistent per-install 256-bit random token stored in
 *    `%DSH_HOME%/browser-bridge.json`; every WS upgrade must supply `?token=...`
 *    verified with `crypto.timingSafeEqual`.
 *
 * Protocol:
 *  - Daemon -> Extension RPC: `{ id, method, params }`
 *  - Extension -> Daemon RPC reply: `{ id, ok, result, error }`
 *  - Bidirectional notifications: `{ event, data }`
 *
 * @module dsh-win-tools/lib/browser/ws-server
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function encodeWsFrame(payloadBuf, opcode = 0x1) {
  const len = payloadBuf.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payloadBuf])
}

/**
 * Stateful RFC 6455 frame parser handling fragmentation and masked client frames.
 */
class FrameDecoder {
  constructor(onMessage, onControl) {
    this.buf = Buffer.alloc(0)
    this.fragments = []
    this.fragOpcode = 0
    this.onMessage = onMessage
    this.onControl = onControl
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk])
    while (this.buf.length >= 2) {
      const b0 = this.buf[0]
      const b1 = this.buf[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (this.buf.length < offset + 2) return
        payloadLen = this.buf.readUInt16BE(offset)
        offset += 2
      } else if (payloadLen === 127) {
        if (this.buf.length < offset + 8) return
        payloadLen = Number(this.buf.readBigUInt64BE(offset))
        offset += 8
      }

      const maskBytes = masked ? 4 : 0
      if (this.buf.length < offset + maskBytes + payloadLen) return

      let payload = this.buf.subarray(offset + maskBytes, offset + maskBytes + payloadLen)
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4)
        const unmasked = Buffer.allocUnsafe(payloadLen)
        for (let i = 0; i < payloadLen; i += 1) unmasked[i] = payload[i] ^ mask[i & 3]
        payload = unmasked
      } else {
        payload = Buffer.from(payload)
      }

      this.buf = this.buf.subarray(offset + maskBytes + payloadLen)

      if (opcode >= 0x8) {
        this.onControl(opcode, payload)
        continue
      }

      if (opcode !== 0x0) {
        this.fragOpcode = opcode
        this.fragments = [payload]
      } else {
        this.fragments.push(payload)
      }

      if (fin) {
        const full = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments)
        const op = this.fragOpcode
        this.fragments = []
        this.fragOpcode = 0
        if (op === 0x1) this.onMessage(full.toString('utf8'))
      }
    }
  }
}

export class ExtensionBridge {
  /**
   * @param {object} opts
   * @param {string} opts.homeDir - `%DSH_HOME%`
   * @param {number} [opts.port] - preferred localhost port (default 19222)
   * @param {(event:string, data:any)=>void} [opts.onEvent]
   * @param {(entry:object)=>void} [opts.log]
   */
  constructor(opts = {}) {
    this.homeDir = opts.homeDir
    this.preferredPort = Number(opts.port ?? process.env.PC_BROWSER_WS_PORT ?? 19222)
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {}
    this.log = typeof opts.log === 'function' ? opts.log : () => {}
    this.metaFile = join(this.homeDir, 'browser-bridge.json')
    this.token = this._loadOrCreateToken()
    this.server = null
    this.port = null
    this.socket = null
    this.extInfo = null
    this.pending = new Map()
    this.reqSeq = 0
    this.pingTimer = null
  }

  _loadOrCreateToken() {
    if (process.env.PC_BROWSER_TOKEN && process.env.PC_BROWSER_TOKEN.trim() !== '') {
      return process.env.PC_BROWSER_TOKEN.trim()
    }
    if (String(process.env.PC_BROWSER_EPHEMERAL_TOKEN || '') !== '1') {
      try {
        if (existsSync(this.metaFile)) {
          const prev = JSON.parse(readFileSync(this.metaFile, 'utf8'))
          if (prev && typeof prev.token === 'string' && prev.token.length >= 16) return prev.token
        }
      } catch {}
    }
    return crypto.randomBytes(24).toString('hex')
  }

  _restrictMetaPermissions() {
    if (process.platform !== 'win32') return
    const user = process.env.USERNAME
    if (!user) return
    try {
      const child = spawn('icacls.exe', [this.metaFile, '/inheritance:r', '/grant:r', `${user}:(R,W)`], {
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref()
    } catch {}
  }

  _writeMeta() {
    try {
      mkdirSync(dirname(this.metaFile), { recursive: true })
      writeFileSync(this.metaFile, JSON.stringify({
        host: '127.0.0.1',
        port: this.port,
        wsUrl: `ws://127.0.0.1:${this.port}`,
        token: this.token,
        updatedAt: new Date().toISOString(),
      }, null, 2), { mode: 0o600 })
      this._restrictMetaPermissions()
    } catch {}
  }

  /**
   * Generate a fresh 256-bit token, immediately revoke any connected client
   * using the old token, and persist the updated bridge metadata file.
   */
  rotateToken() {
    this.token = crypto.randomBytes(24).toString('hex')
    if (this.socket) {
      try {
        this.socket.write(encodeWsFrame(Buffer.alloc(0), 0x8))
        this.socket.destroy()
      } catch {}
      this.socket = null
      this.extInfo = null
    }
    this._writeMeta()
    this.log({ tool: 'browser-bridge', event: 'token_rotated', port: this.port })
    return { ok: true, rotated: true, ...this.status() }
  }

  isConnected() {
    return Boolean(this.socket && !this.socket.destroyed)
  }

  status() {
    return {
      running: Boolean(this.server && this.server.listening),
      host: '127.0.0.1',
      port: this.port,
      wsUrl: this.port ? `ws://127.0.0.1:${this.port}` : null,
      metaFile: this.metaFile,
      connected: this.isConnected(),
      extension: this.extInfo,
    }
  }

  async start() {
    if (this.server && this.server.listening) return this.status()

    this.server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
        res.end(JSON.stringify({ ok: true, connected: this.isConnected(), extension: this.extInfo }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    this.server.on('upgrade', (req, socket) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const tok = url.searchParams.get('token') || ''
        if (!timingSafeEqualStr(tok, this.token)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        const key = req.headers['sec-websocket-key']
        if (!key) {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
        socket.write([
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          '\r\n',
        ].join('\r\n'))

        this._attachSocket(socket)
      } catch {
        try { socket.destroy() } catch {}
      }
    })

    const listenOn = (port) => new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, '127.0.0.1', () => {
        this.server.removeListener('error', reject)
        const addr = this.server.address()
        resolve(addr && typeof addr === 'object' ? addr.port : port)
      })
    })

    try {
      this.port = await listenOn(this.preferredPort)
    } catch {
      this.port = await listenOn(0)
    }

    this._writeMeta()
    this.log({ tool: 'browser-bridge', event: 'listening', port: this.port })
    return this.status()
  }

  _attachSocket(socket) {
    if (this.socket && this.socket !== socket) {
      try { this.socket.destroy() } catch {}
    }
    this.socket = socket
    this.extInfo = { connectedAt: new Date().toISOString() }
    this.log({ tool: 'browser-bridge', event: 'extension_connected' })

    const decoder = new FrameDecoder(
      (text) => this._handleMessage(text),
      (opcode, payload) => {
        if (opcode === 0x9) { // ping -> pong
          try { socket.write(encodeWsFrame(payload, 0xa)) } catch {}
        } else if (opcode === 0x8) { // close
          try { socket.write(encodeWsFrame(Buffer.alloc(0), 0x8)) } catch {}
          socket.destroy()
        }
      },
    )

    socket.on('data', (chunk) => {
      try { decoder.push(chunk) } catch {}
    })

    const cleanup = () => {
      if (this.socket === socket) {
        this.socket = null
        this.extInfo = null
        for (const [, p] of this.pending) {
          clearTimeout(p.timer)
          p.reject(new Error('Chrome extension disconnected'))
        }
        this.pending.clear()
        this.log({ tool: 'browser-bridge', event: 'extension_disconnected' })
      }
    }
    socket.on('close', cleanup)
    socket.on('error', cleanup)

    if (this.pingTimer) clearInterval(this.pingTimer)
    this.pingTimer = setInterval(() => {
      if (this.isConnected()) {
        try { this.socket.write(encodeWsFrame(Buffer.from('ping'), 0x9)) } catch {}
      }
    }, 20000)
    if (this.pingTimer.unref) this.pingTimer.unref()
  }

  _handleMessage(text) {
    let msg
    try { msg = JSON.parse(text) } catch { return }
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.ok === false) p.resolve({ ok: false, ...(msg.error || { code: 'EXT_ERROR', message: String(msg.message || 'extension error') }) })
      else p.resolve(msg.result !== undefined ? msg.result : msg)
      return
    }
    if (msg.event === 'hello') {
      this.extInfo = { ...(this.extInfo || {}), ...(msg.data || {}) }
      this.log({ tool: 'browser-bridge', event: 'hello', version: this.extInfo.version || null })
      return
    }
    if (msg.event) {
      try { this.onEvent(msg.event, msg.data) } catch {}
    }
  }

  notify(event, data) {
    if (!this.isConnected()) return false
    try {
      const payload = Buffer.from(JSON.stringify({ event, data }), 'utf8')
      this.socket.write(encodeWsFrame(payload, 0x1))
      return true
    } catch {
      return false
    }
  }

  call(method, params = {}, timeoutMs = 30000) {
    if (!this.isConnected()) {
      return Promise.resolve({
        ok: false,
        code: 'EXTENSION_NOT_CONNECTED',
        message: 'Muse Chrome extension is not connected to the local bridge',
      })
    }
    this.reqSeq += 1
    const id = `rpc-${this.reqSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve({ ok: false, code: 'EXTENSION_TIMEOUT', message: `extension RPC "${method}" timed out after ${timeoutMs}ms` })
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      try {
        const payload = Buffer.from(JSON.stringify({ id, method, params }), 'utf8')
        this.socket.write(encodeWsFrame(payload, 0x1))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        resolve({ ok: false, code: 'EXTENSION_WRITE_ERROR', message: String(error?.message || error) })
      }
    })
  }

  async stop() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.socket) {
      try { this.socket.destroy() } catch {}
      this.socket = null
    }
    if (this.server) {
      const srv = this.server
      this.server = null
      await new Promise((resolve) => srv.close(() => resolve()))
    }
  }
}
