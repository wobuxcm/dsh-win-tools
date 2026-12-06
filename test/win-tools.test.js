import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'

import * as native from '../lib/cua/native.js'
import * as input from '../lib/cua/input.js'
import * as screen from '../lib/cua/screen.js'
import * as sentinel from '../lib/sentinel.js'
import * as core from '../lib/core.js'
import { runComputer } from '../lib/cua/computer.js'
import { ExtensionBridge } from '../lib/browser/ws-server.js'
import { buildResolveRefExpression, buildSelectOptionExpression, buildSnapshotExpression } from '../lib/browser/snapshot-script.js'

test('Win32 native layer: monitors, windows, Unicode clipboard, and BitBlt when interactive', () => {
  assert.equal(native.nativeReady(), true, 'koffi native layer should initialize on Windows')

  const mon = native.listMonitors()
  assert.ok(mon.dpi >= 96)
  assert.ok(Array.isArray(mon.monitors) && mon.monitors.length >= 1, 'should detect at least 1 monitor')
  assert.ok(mon.monitors[0].width > 0 && mon.monitors[0].height > 0)

  const wins = native.listWindows()
  assert.ok(Array.isArray(wins))

  // Non-destructive native Unicode clipboard round-trip (CJK + emoji)
  const original = native.getClipboardText()
  const sample = 'DSH-Win-Tools v0.3.0 测试 🚀'
  try {
    native.setClipboardText(sample)
    assert.equal(native.getClipboardText(), sample)
  } finally {
    native.setClipboardText(original)
  }

  // GDI BitBlt requires an unlocked interactive desktop session
  if (native.foregroundInfo() !== null) {
    const frame = native.captureRegion(0, 0, 64, 48)
    assert.equal(frame.width, 64)
    assert.equal(frame.height, 48)
    assert.equal(frame.rgba.length, 64 * 48 * 4)
  }
})

test('Input key parser handles combos, extended keys, and punctuation', () => {
  assert.deepEqual(input.parseKeys('ctrl+shift+tab'), [0x11, 0x10, 0x09])
  assert.deepEqual(input.parseKeys('win+d'), [0x5b, 0x44])
  assert.deepEqual(input.parseKeys('pageup'), [0x21])
  assert.throws(() => input.parseKeys('nonexistent_key_xyz'))
})

test('Screen coordinate mapping + pure in-memory Set-of-Mark and Grid rendering', () => {
  // Create a 400x300 synthetic RGBA frame positioned at physical rect (100, 80)
  const rgba = new Uint8Array(400 * 300 * 4).fill(220)
  const screenshotId = screen.rememberShot({
    rgba,
    width: 400,
    height: 300,
    rect: { x: 100, y: 80, w: 400, h: 300 },
    scale: 1,
  })

  const encoded = screen.pngForShot(screenshotId, 200, {
    grid: true,
    gridStep: 50,
    marks: [{ id: 1, x: 20, y: 20, w: 60, h: 30 }, { id: 12, x: 100, y: 60, w: 50, h: 25 }],
  })
  assert.ok(encoded && encoded.png instanceof Buffer)
  assert.equal(encoded.width, 200)
  assert.equal(encoded.height, 150)
  assert.equal(encoded.scale, 0.5)

  // Verify valid PNG
  const parsed = PNG.sync.read(encoded.png)
  assert.equal(parsed.width, 200)
  assert.equal(parsed.height, 150)

  // Verify 1:1 screenshot-space coordinate mapping back to physical desktop coords
  const pShot = screen.resolvePoint(100, 75, { coordSpace: 'screenshot', screenshotId })
  assert.equal(pShot.x, 300) // 100 + 100 / 0.5
  assert.equal(pShot.y, 230) // 80 + 75 / 0.5

  // Verify normalized 0..1000 coordinate mapping
  const pNorm = screen.resolvePoint(500, 500, { coordSpace: 'normalized', screenshotId })
  assert.equal(pNorm.x, 300)
  assert.equal(pNorm.y, 230)

  // Verify markId lookup
  screen.setLatestMarks([{ id: 7, ref: '@e7', role: 'button', name: 'Submit', center: [350, 210] }])
  assert.deepEqual(screen.findMark(7).center, [350, 210])
})

test('Sentinel bilingual L2 keywords, hard URL blocklist, and privacy redaction', async () => {
  assert.equal(sentinel.blacklistHit(['微信支付收银台'])?.keyword, '支付')
  assert.equal(sentinel.blacklistHit(['Amazon - Checkout Page'])?.keyword, 'checkout')
  assert.equal(sentinel.blacklistHit(['Click Place Order'])?.keyword, 'place order')
  assert.equal(sentinel.blacklistHit(['Visual Studio Code - README.md']), null)

  assert.equal(sentinel.checkBlockedUrl('chrome://settings/passwords').blocked, true)
  assert.equal(sentinel.checkBlockedUrl('edge://settings').blocked, true)
  assert.equal(sentinel.checkBlockedUrl('chrome-extension://abcdef').blocked, true)
  assert.equal(sentinel.checkBlockedUrl('https://github.com/wobuxcm/dsh-win-tools').blocked, false)

  const tree = {
    url: 'https://example.com/login',
    elements: [
      { ref: '@b1', role: 'textbox', name: 'Email', value: 'user@example.com' },
      { ref: '@b2', role: 'password', inputType: 'password', name: 'Password', value: 'SuperSecret123!' },
      { ref: '@b3', role: 'textbox', name: 'Card CVV', value: '999' },
    ],
  }
  const redacted = sentinel.redactSensitiveTree(tree)
  assert.equal(redacted.elements[0].value, 'user@example.com')
  assert.equal(redacted.elements[1].value, '[REDACTED]')
  assert.equal(redacted.elements[1].sensitive, true)
  assert.equal(redacted.elements[2].value, '[REDACTED]')

  const blocked = await sentinel.guardAction({
    action: 'browser click',
    url: 'https://shop.example.com/checkout',
    texts: ['Confirm Purchase'],
    skipApproval: true,
  })
  assert.equal(blocked?.ok, false)
  assert.equal(blocked?.code, 'BLOCKED_KEYWORD')
})

test('Muse ExtensionBridge RFC 6455 WebSocket auth, RPC, and events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ws-test-'))
  const events = []
  const bridge = new ExtensionBridge({
    homeDir: dir,
    port: 0,
    onEvent: (ev, data) => events.push({ ev, data }),
  })

  try {
    const info = await bridge.start()
    assert.equal(info.running, true)
    assert.ok(info.port > 0)

    const health = await fetch(`http://127.0.0.1:${info.port}/health`).then((r) => r.json())
    assert.equal(health.ok, true)
    assert.equal(health.connected, false)

    // Wrong token must fail upgrade
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const bad = new WebSocket(`ws://127.0.0.1:${info.port}?token=wrong-token`)
        bad.onopen = () => { bad.close(); resolve('opened') }
        bad.onerror = () => reject(new Error('rejected'))
      }),
    )

    // Valid token connects and answers JSON-RPC
    const ws = new WebSocket(`ws://127.0.0.1:${info.port}?token=${encodeURIComponent(bridge.token)}`)
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = reject
    })
    ws.send(JSON.stringify({ event: 'hello', data: { name: 'test-ext', version: '0.3.0' } }))

    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && msg.method === 'tabs.list') {
        ws.send(JSON.stringify({ id: msg.id, ok: true, result: { ok: true, count: 1, tabs: [{ tabId: 42, title: 'GitHub' }] } }))
      }
    }

    const rpcRes = await bridge.call('tabs.list', {})
    assert.equal(rpcRes.ok, true)
    assert.equal(rpcRes.tabs[0].tabId, 42)

    ws.send(JSON.stringify({ event: 'take_control', data: { by: 'test' } }))
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(events.length, 1)
    assert.equal(events[0].ev, 'take_control')

    // Rotate token: old token must immediately be rejected, new token accepted
    const oldToken = bridge.token
    const rot = bridge.rotateToken()
    assert.equal(rot.ok, true)
    assert.equal(rot.rotated, true)
    assert.notEqual(bridge.token, oldToken)

    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const stale = new WebSocket(`ws://127.0.0.1:${info.port}?token=${encodeURIComponent(oldToken)}`)
        stale.onopen = () => { stale.close(); resolve('opened') }
        stale.onerror = () => reject(new Error('rejected'))
      }),
    )

    const ws2 = new WebSocket(`ws://127.0.0.1:${info.port}?token=${encodeURIComponent(bridge.token)}`)
    await new Promise((resolve, reject) => {
      ws2.onopen = resolve
      ws2.onerror = reject
    })
    ws2.close()
    ws.close()
  } finally {
    await bridge.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Shared browser snapshot scripts & extension manifest are valid', () => {
  const s1 = buildSnapshotExpression({ maxItems: 50, includeText: true })
  const s2 = buildResolveRefExpression('@b1')
  const s3 = buildSelectOptionExpression('@b2', 'USD')
  assert.doesNotThrow(() => new Function(`return (${s1})`))
  assert.doesNotThrow(() => new Function(`return (${s2})`))
  assert.doesNotThrow(() => new Function(`return (${s3})`))

  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'extension', 'manifest.json'), 'utf8'))
  assert.equal(manifest.manifest_version, 3)
  assert.ok(manifest.permissions.includes('debugger'))
  assert.ok(manifest.permissions.includes('tabGroups'))
  assert.ok(manifest.permissions.includes('sidePanel'))
})

test('pc_computer fail-fast pause, stopOnWindowChange abort, and coordinate hint', async () => {
  // Verify pause immediately aborts mutating steps
  const pausedRes = await runComputer(
    { actions: [{ action: 'click', x: 100, y: 100 }] },
    { isPaused: () => true },
  )
  assert.equal(pausedRes.ok, false)
  assert.equal(pausedRes.code, 'PAUSED_BY_USER')

  // Verify stopOnWindowChange aborts remaining steps when foreground window changes mid-batch
  let fgCalls = 0
  const driftRes = await runComputer(
    {
      stopOnWindowChange: true,
      actions: [
        { action: 'wait', ms: 10 },
        { action: 'type', text: 'should never type into wrong window' },
      ],
    },
    {
      isPaused: () => false,
      getForeground: () => {
        fgCalls += 1
        return fgCalls === 1
          ? { pid: 1001, title: 'Notepad', process: 'notepad.exe' }
          : { pid: 2002, title: 'WeChat', process: 'wechat.exe' }
      },
    },
  )
  assert.equal(driftRes.ok, false)
  assert.equal(driftRes.code, 'FOREGROUND_WINDOW_CHANGED')
  assert.equal(driftRes.step, 1)
  assert.equal(driftRes.results.length, 1)

  // Verify screenshot-only flow returns coordinate metadata cleanly
  const mockShot = async () => ({
    ok: true,
    path: 'C:\\mock\\shot.png',
    screenshotId: 'shot-mock',
    width: 1600,
    height: 1000,
    sourceWidth: 2880,
    sourceHeight: 1800,
    scale: 1600 / 2880,
    rect: { x: 0, y: 0, w: 2880, h: 1800 },
  })
  const res = await runComputer(
    { actions: [{ action: 'wait', ms: 20 }, { action: 'screenshot' }], returnScreen: true },
    { isPaused: () => false, screenshot: mockShot },
  )
  assert.equal(res.ok, true)
  assert.equal(res.steps.length, 2)
  assert.equal(res.screenshotId, 'shot-mock')
  assert.ok(typeof res.coordHint === 'string')

  // Verify core.display() uses fast native path
  const disp = await core.display()
  assert.equal(disp.ok, true)
  assert.equal(disp.native, true)
  await core.dispose()
})
