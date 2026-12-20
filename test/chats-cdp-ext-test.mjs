import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { WebSocket } from 'ws'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-chats-cdp-ext-'))
process.env.AEXUS_BOT_HOME = temp
const require = createRequire(import.meta.url)

function encodeMaskedWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const mask = crypto.randomBytes(4)
  let header
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length])
  } else {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 0x80 | 126
    header.writeUInt16BE(payload.length, 2)
  }
  const masked = Buffer.alloc(payload.length)
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3]
  return Buffer.concat([header, mask, masked])
}

class MockWebSocket extends EventEmitter {
  constructor(url) {
    super()
    this.url = url
    this.sent = []
    queueMicrotask(() => this.emit('open'))
  }

  send(data) {
    const parsed = JSON.parse(data)
    this.sent.push(parsed)
    queueMicrotask(() => {
      if (parsed.method === 'Target.createTarget') {
        this.emit('message', JSON.stringify({ id: parsed.id, result: { targetId: 't-1' } }))
      } else if (parsed.method === 'Target.attachToTarget') {
        this.emit('message', JSON.stringify({ id: parsed.id, result: { sessionId: 's-1' } }))
      } else if (parsed.method === 'Runtime.evaluate') {
        this.emit('message', JSON.stringify({ id: parsed.id, result: { result: { value: 42 } } }))
      } else {
        this.emit('message', JSON.stringify({ id: parsed.id, result: {} }))
      }
    })
  }

  close() {
    this.emit('close')
  }
}

try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')
  const entryFile = path.join(temp, 'entry.ts')
  fs.writeFileSync(
    entryFile,
    [
      `export * from ${JSON.stringify(path.join(root, 'src/main/chats/index.ts'))}`,
      `export { ExtensionBridgeServer, computeRelayClientProof } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/ext-ws-server.ts'))}`,
    ].join('\n'),
  )
  const bundle = path.join(temp, 'chats.cjs')
  await build({
    entryPoints: [entryFile],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const { CDPClient, ExtensionBridgeServer, computeRelayClientProof } = require(bundle)

  function replyRelayHandshake(ws, req, token, clientName = 'mock-ext') {
    if (req?.type === 'challenge') {
      const clientNonce = crypto.randomBytes(16).toString('hex')
      const authProof = computeRelayClientProof(token, req.serverNonce, clientNonce)
      ws.send(JSON.stringify({ type: 'hello', client: clientName, version: '1.0.0', clientNonce, authProof }))
      return true
    }
    if (req?.type === 'helloAck') return true
    return false
  }

  // 1. CDPClient tests
  if (typeof CDPClient === 'function') {
    let lastWs
    class CapturingWS extends MockWebSocket {
      constructor(url) {
        super(url)
        lastWs = this
      }
    }
    const cdp = new CDPClient('ws://127.0.0.1:9222/devtools/browser/live', {
      WebSocketImpl: CapturingWS,
    })
    await cdp.connect()
    assert.equal(cdp.connected, true)

    const session = await cdp.createPageSession('about:blank', { hidden: true })
    assert.equal(session.targetId, 't-1')
    assert.equal(session.sessionId, 's-1')

    const createCall = lastWs.sent.find((m) => m.method === 'Target.createTarget')
    assert.equal(createCall.params.hidden, true)
    const metricsCall = lastWs.sent.find((m) => m.method === 'Emulation.setDeviceMetricsOverride')
    assert.equal(metricsCall.params.width, 1440)
    assert.equal(metricsCall.params.height, 900)
    const focusCall = lastWs.sent.find((m) => m.method === 'Emulation.setFocusEmulationEnabled')
    assert.equal(focusCall.params.enabled, true)
    const lifecycleCall = lastWs.sent.find((m) => m.method === 'Page.setWebLifecycleState')
    assert.equal(lifecycleCall.params.state, 'active')

    const val = await cdp.evaluate(session.sessionId, '40 + 2')
    assert.equal(val, 42)
    await cdp.close()
    assert.equal(cdp.connected, false)
    console.log('PASS CDPClient creates hidden flattened sessions and evaluates expressions')
  }

  // 2. ExtensionBridgeServer standalone listen + EADDRINUSE + WS RPC
  const extBridge = new ExtensionBridgeServer({ logger: { log() {} } })
  const boundPort = await extBridge.listen('127.0.0.1', 0, '/ext-ws')
  assert.ok(boundPort > 0)

  const conflictBridge = new ExtensionBridgeServer({ logger: { log() {} } })
  const conflictPort = await conflictBridge.listen('127.0.0.1', boundPort, '/ext-ws')
  assert.equal(conflictPort, 0)
  assert.ok(conflictBridge.listenError)
  conflictBridge.close()
  const retrying = new ExtensionBridgeServer({ logger: { log() {} } })
  assert.equal(await retrying.listen('127.0.0.1', boundPort, '/ext-ws'), 0)

  const connectedPromise = new Promise((resolve) => extBridge.once('connected', resolve))
  const client = new WebSocket(`ws://127.0.0.1:${boundPort}/ext-ws`)
  client.on('message', (raw) => {
    const req = JSON.parse(raw.toString('utf8'))
    if (replyRelayHandshake(client, req, extBridge.pairingToken, 'mock-ext-1')) return
    if (req.method === 'tabOp') {
      client.send(JSON.stringify({ id: req.id, ok: true, result: { ok: true, data: { echo: req.params.op, tabId: req.params.tabId } } }))
    } else if (req.method === 'createTab') {
      client.send(JSON.stringify({ id: req.id, ok: true, result: { tabId: 42, windowId: 7 } }))
    } else if (req.method === 'setConfig') {
      client.send(JSON.stringify({ id: req.id, ok: true, result: { ok: true, wsPort: req.params.wsPort } }))
    } else {
      client.send(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }))
    }
  })

  try {
    await connectedPromise
    assert.equal(extBridge.connected, true)
    assert.deepEqual(await extBridge.createTab('https://chatgpt.com/'), { tabId: 42, windowId: 7 })
    assert.deepEqual(await extBridge.tabOp(42, 'inspectPage', {}), { echo: 'inspectPage', tabId: 42 })
    assert.deepEqual(await extBridge.setConfig({ wsPort: 19528 }), { ok: true, wsPort: 19528 })
    await extBridge.cleanupTabs()
  } finally {
    client.close()
    extBridge.close()
  }
  try {
    const deadline = Date.now() + 7000
    while (!retrying.boundPort && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(retrying.boundPort, boundPort)
    assert.equal(retrying.listenError, null)
    const ping = await fetch(`http://127.0.0.1:${boundPort}/`)
    assert.equal(ping.status,404)
    assert.equal(conflictBridge.boundPort,0)
  } finally { retrying.close() }
  console.log('PASS ExtensionBridgeServer WS RPC, occupied port recovered after release, closed listener stayed closed')

  // 3. Attach mode compatibility check
  const httpServer = http.createServer()
  const attachedBridge = new ExtensionBridgeServer({ logger: { log() {} } })
  attachedBridge.attach(httpServer, '/ext-ws')
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const attachPort = httpServer.address().port
  const attachConnected = new Promise((resolve) => attachedBridge.once('connected', resolve))
  const ws2 = new WebSocket(`ws://127.0.0.1:${attachPort}/ext-ws`)
  ws2.on('message', (raw) => {
    const req = JSON.parse(raw.toString('utf8'))
    if (replyRelayHandshake(ws2, req, attachedBridge.pairingToken, 'mock-ext-attach')) return
    ws2.send(JSON.stringify({ id: req.id, ok: true, result: { ok: true, ts: 123 } }))
  })
  try {
    await attachConnected
    const pingRes = await attachedBridge.rpc('ping')
    assert.equal(pingRes.ok, true)
  } finally {
    ws2.close()
    attachedBridge.close()
    await new Promise((resolve) => httpServer.close(resolve))
  }
  console.log('PASS ExtensionBridgeServer attach() mode works over external httpServer')

  // 3b. Half-open 'end' disconnect & 0x8 close frame immediate teardown
  {
    const teardownBridge = new ExtensionBridgeServer({ logger: { log() {} } })
    const tdPort = await teardownBridge.listen('127.0.0.1', 0, '/ext-ws')
    try {
      // Case A: raw TCP FIN / half-open 'end' (net.connect sending HTTP upgrade + authenticated hello then client.end())
      const netMod = require('node:net')
      const cryptoMod = require('node:crypto')
      await new Promise((resolve, reject) => {
        let sentHello = false
        let rxBuf = ''
        const rawSock = netMod.connect(tdPort, '127.0.0.1', () => {
          const key = cryptoMod.randomBytes(16).toString('base64')
          rawSock.write(
            `GET /ext-ws HTTP/1.1\r\nHost: 127.0.0.1:${tdPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          )
        })
        rawSock.on('data', (chunk) => {
          if (sentHello) return
          rxBuf += chunk.toString('latin1')
          if (rxBuf.includes('\r\n\r\n')) {
            sentHello = true
            rawSock.write(
              encodeMaskedWsTextFrame(
                JSON.stringify({
                  type: 'hello',
                  client: 'raw-sock',
                  version: '1.0.0',
                  authToken: teardownBridge.pairingToken,
                }),
              ),
            )
          }
        })
        teardownBridge.once('connected', async () => {
          try {
            assert.equal(teardownBridge.connected, true)
            const pendingRpc = assert.rejects(teardownBridge.rpc('slowMethod', {}, 15000), /disconnected/i)
            const disconnectedPromise = new Promise((r) => teardownBridge.once('disconnected', r))
            rawSock.end() // triggers half-open 'end' on http.Server upgrade socket
            await Promise.all([disconnectedPromise, pendingRpc])
            assert.equal(teardownBridge.connected, false)
            rawSock.destroy()
            resolve()
          } catch (err) {
            rawSock.destroy()
            reject(err)
          }
        })
        rawSock.on('error', reject)
      })

      // Case B: WebSocket 0x8 close frame sends ack, sets connected=false, rejects pending RPCs, destroys socket
      const connectedB = new Promise((resolve) => teardownBridge.once('connected', resolve))
      const wsCloseClient = new WebSocket(`ws://127.0.0.1:${tdPort}/ext-ws`)
      wsCloseClient.on('message', (raw) => {
        const req = JSON.parse(raw.toString('utf8'))
        replyRelayHandshake(wsCloseClient, req, teardownBridge.pairingToken, 'mock-ext-close')
      })
      const openB = new Promise((resolve, reject) => {
        wsCloseClient.once('open', resolve)
        wsCloseClient.once('error', reject)
      })
      await Promise.all([connectedB, openB])
      const pendingRpcB = assert.rejects(teardownBridge.rpc('slowMethod2', {}, 15000), /disconnected/i)
      const disconnectedB = new Promise((r) => teardownBridge.once('disconnected', r))
      const clientClosedB = new Promise((r) => wsCloseClient.once('close', r))
      wsCloseClient.close(1000, 'bye')
      await Promise.all([disconnectedB, clientClosedB, pendingRpcB])
      assert.equal(teardownBridge.connected, false)
    } finally {
      teardownBridge.close()
    }
    console.log('PASS ExtensionBridgeServer tears down immediately on half-open end and 0x8 close frame')
  }

  // 4. Chrome Extension static contract verification
  const extDir = path.join(root, 'resources/chrome-extension')
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.name, 'Aexus Bot Chats Relay')
  assert.ok(manifest.permissions.includes('storage'))
  assert.ok(manifest.host_permissions.length >= 12)
  assert.ok(!manifest.host_permissions.includes('https://*/*'))
  assert.ok(manifest.host_permissions.includes('http://127.0.0.1:8766/*'))
  assert.ok(manifest.host_permissions.includes('http://localhost:8766/*'))
  const bg = fs.readFileSync(path.join(extDir, 'background.js'), 'utf8')
  assert.match(bg, /resolveWsUrl/)
  assert.match(bg, /setConfig/)
  assert.match(bg, /setWsConfig/)
  assert.match(bg, /19528/)
  assert.match(bg, /mainWorldInjectAndSubmit/)
  const cs = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8')
  assert.match(cs, /__AEXUS_CHATS_CONTENT_INSTALLED__/)
  assert.match(cs, /stopGenerating/)
  console.log('PASS Chrome Extension manifest.json, background.js, and content.js contracts verified')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
