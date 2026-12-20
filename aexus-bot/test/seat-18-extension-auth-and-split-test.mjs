import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { build as esbuild } from 'esbuild'
import { WebSocket, WebSocketServer } from 'ws'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const root = path.resolve(import.meta.dirname, '..')
const extDir = path.join(root, 'resources', 'chrome-extension')

const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat18-ext-auth-')))
const isolatedHome = path.join(tempDir, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome

let passed = 0
function pass(label) {
  passed += 1
  console.log(`PASS [${passed}] ${label}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, label, timeoutMs = 8000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(stepMs)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function createChromeBackgroundHarness({ wsOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', fetchMock } = {}) {
  const localStore = {}
  const sessionStore = {}
  const onMessageListeners = []
  const cookieQueries = []
  const timers = new Set()
  const intervals = new Set()

  class ExtensionWebSocket extends WebSocket {
    constructor(url) {
      super(url, {
        headers: wsOrigin ? { origin: wsOrigin } : {},
      })
    }
  }

  const realSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout(() => {
      timers.delete(id)
      fn(...args)
    }, ms)
    id.unref?.()
    timers.add(id)
    return id
  }
  const realClearTimeout = (id) => {
    timers.delete(id)
    clearTimeout(id)
  }
  const realSetInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args)
    id.unref?.()
    intervals.add(id)
    return id
  }
  const realClearInterval = (id) => {
    intervals.delete(id)
    clearInterval(id)
  }

  const chromeMock = {
    runtime: {
      id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      getURL: (rel) => `chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/${rel}`,
      getManifest: () => JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')),
      reload: () => {},
      onMessage: {
        addListener: (fn) => onMessageListeners.push(fn),
      },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
    },
    storage: {
      local: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(localStore)
          const out = {}
          for (const k of list) {
            if (Object.prototype.hasOwnProperty.call(localStore, k)) out[k] = localStore[k]
          }
          return out
        },
        set: async (patch) => {
          Object.assign(localStore, patch)
        },
        remove: async (key) => {
          if (Array.isArray(key)) {
            for (const k of key) delete localStore[k]
          } else {
            delete localStore[key]
          }
        },
      },
      session: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(sessionStore)
          const out = {}
          for (const k of list) {
            if (Object.prototype.hasOwnProperty.call(sessionStore, k)) out[k] = sessionStore[k]
          }
          return out
        },
        set: async (patch) => {
          Object.assign(sessionStore, patch)
        },
      },
    },
    cookies: {
      getAll: async (details) => {
        cookieQueries.push(details)
        if (details.domain === 'chatgpt.com' || details.url === 'https://chatgpt.com/') {
          return [
            {
              name: '__Secure-next-auth.session-token',
              value: 'secret-session-val',
              domain: '.chatgpt.com',
              path: '/',
              secure: true,
              httpOnly: true,
              sameSite: 'lax',
            },
            {
              name: 'cf_clearance',
              value: 'skip-me',
              domain: '.chatgpt.com',
              path: '/',
              secure: true,
              httpOnly: true,
            },
          ]
        }
        return []
      },
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: () => {} },
    },
    tabs: {
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      get: async (tabId) => ({ id: tabId, url: 'https://chatgpt.com/', status: 'complete', windowId: 1 }),
      sendMessage: async () => ({ ok: true, data: {} }),
    },
    windows: {
      onRemoved: { addListener: () => {} },
      get: async (id) => ({ id, tabs: [] }),
      create: async () => ({ id: 1, tabs: [{ id: 10 }] }),
      update: async () => ({}),
    },
    scripting: {
      executeScript: async () => [{ result: { ok: true } }],
    },
  }

  const sandbox = {
    console,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    URL,
    Blob,
    Uint8Array,
    ArrayBuffer,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    RegExp,
    Error,
    TypeError,
    Date,
    parseInt,
    isNaN,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    setTimeout: realSetTimeout,
    clearTimeout: realClearTimeout,
    setInterval: realSetInterval,
    clearInterval: realClearInterval,
    WebSocket: ExtensionWebSocket,
    chrome: chromeMock,
    fetch: async (input, init) => {
      const urlStr = typeof input === 'string' ? input : String(input?.url || input)
      if (urlStr.endsWith('/relay-protocol.json')) {
        const raw = fs.readFileSync(path.join(extDir, 'relay-protocol.json'), 'utf8')
        return new Response(raw, { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (fetchMock) return await fetchMock(urlStr, init)
      throw new Error(`Unexpected fetch in harness: ${urlStr}`)
    },
  }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  const ctx = vm.createContext(sandbox)

  // Prevent automatic initial connectWs from connecting to real port 19528 by pre-seeding an unused port 1
  localStore.wsUrl = 'ws://127.0.0.1:1/ext-ws'

  const workerFiles = [
    'dom-to-markdown.js',
    'chatgpt-research.js',
    'background-tabs.js',
    'background-media-cookies.js',
    'background-ws.js',
    'background.js',
  ]
  for (const file of workerFiles) {
    const code = fs.readFileSync(path.join(extDir, file), 'utf8')
    vm.runInContext(code, ctx, { filename: file })
  }

  const sendRuntimeMessage = (msg, sender) =>
    new Promise((resolve) => {
      let handledAsync = false
      for (const listener of onMessageListeners) {
        const ret = listener(msg, sender, (resp) => resolve(resp))
        if (ret === true) handledAsync = true
      }
      if (!handledAsync) resolve(undefined)
    })

  const cleanup = () => {
    try {
      sandbox.__aexusRelayState?.ws?.close()
    } catch {}
    for (const id of timers) clearTimeout(id)
    for (const id of intervals) clearInterval(id)
    timers.clear()
    intervals.clear()
  }

  return {
    sandbox,
    localStore,
    cookieQueries,
    sendRuntimeMessage,
    cleanup,
  }
}

const bridgesToClose = []
const harnessesToCleanup = []

try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempDir, 'node_modules'), 'dir')
  const entryTs = path.join(tempDir, 'seat18-entry.ts')
  fs.writeFileSync(
    entryTs,
    [
      `export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/ext-ws-server.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/chrome-transport.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/relay-protocol.ts'))}`,
    ].join('\n'),
  )
  const bundleOut = path.join(tempDir, 'seat18-bundle.cjs')
  await esbuild({
    entryPoints: [entryTs],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const {
    ExtensionBridgeServer,
    computeRelayClientProof,
    computeRelayServerProof,
    mapChromeRelayAuthError,
    ChromeRelayError,
    relayProtocol,
  } = require(bundleOut)

  // ===========================================================================
  // 1. Atomic 0o600 Pairing Secret Generation & Persistence (R2-SEC-01)
  // ===========================================================================
  const bridge1 = new ExtensionBridgeServer({ logger: { log() {} } })
  bridgesToClose.push(bridge1)
  const port1 = await bridge1.listen('127.0.0.1', 0, '/ext-ws')
  assert.ok(port1 > 0, 'ExtensionBridgeServer bound to loopback ephemeral port')

  const expectedTokenFile = path.join(isolatedHome, 'chats-web', 'ext-bridge-token.json')
  assert.equal(bridge1.tokenFilePath, expectedTokenFile)
  assert.ok(fs.existsSync(expectedTokenFile), 'ext-bridge-token.json created on startup')
  const tokenStat = fs.lstatSync(expectedTokenFile)
  assert.equal(tokenStat.isSymbolicLink(), false)
  assert.equal(tokenStat.mode & 0o777, 0o600, 'ext-bridge-token.json must enforce 0o600 permissions')
  const persistedJson = JSON.parse(fs.readFileSync(expectedTokenFile, 'utf8'))
  assert.match(persistedJson.token, /^[0-9a-f]{64}$/, 'Pairing token is 32-byte hex (64 chars)')
  assert.equal(bridge1.pairingToken, persistedJson.token)

  const bridgeReloaded = new ExtensionBridgeServer({ logger: { log() {} } })
  assert.equal(bridgeReloaded.pairingToken, bridge1.pairingToken, 'Pairing token persists across restarts')
  bridgeReloaded.close()
  pass('R2-SEC-01: Per-install 32-byte pairing token atomically created at 0o600 and persisted across instances')

  // ===========================================================================
  // 2. Host Header, Origin Validation & Removal of No-Origin Bypass (R2-SEC-01)
  // ===========================================================================
  // 2a. Bad Host header -> 403 Forbidden
  {
    const badHostResp = await new Promise((resolve, reject) => {
      const sock = net.connect(port1, '127.0.0.1', () => {
        const key = crypto.randomBytes(16).toString('base64')
        sock.write(
          `GET /ext-ws HTTP/1.1\r\nHost: evil.attacker.example:${port1}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        )
      })
      let data = ''
      sock.on('data', (c) => {
        data += c.toString('utf8')
      })
      sock.on('end', () => resolve(data))
      sock.on('error', reject)
    })
    assert.match(badHostResp, /^HTTP\/1\.1 403 Forbidden/, 'DNS-rebinding Host header rejected with 403')
  }

  // 2b. Non-extension web Origin -> 403 Forbidden
  {
    const badOriginWs = new WebSocket(`ws://127.0.0.1:${port1}/ext-ws`, {
      headers: { origin: 'https://malicious.site' },
    })
    const err = await new Promise((resolve) => {
      badOriginWs.once('unexpected-response', (_req, res) => resolve(res.statusCode))
      badOriginWs.once('error', (e) => resolve(e.message))
    })
    assert.equal(err, 403, 'Web page Origin rejected with 403 Forbidden')
    assert.equal(bridge1.connected, false)
  }

  // 2c. No-Origin connection sending non-hello RPC or silent no-hello NEVER binds connected === true and closes 1008
  {
    let unexpectedlyConnected = false
    const onConn = () => {
      unexpectedlyConnected = true
    }
    bridge1.on('connected', onConn)
    try {
      // Pre-auth non-hello frame -> immediate 1008
      const rogueNoOrigin1 = new WebSocket(`ws://127.0.0.1:${port1}/ext-ws`)
      const close1 = new Promise((resolve) => rogueNoOrigin1.once('close', (code, reason) => resolve({ code, reason: String(reason) })))
      rogueNoOrigin1.on('message', (raw) => {
        const msg = JSON.parse(String(raw))
        if (msg.type === 'challenge') {
          rogueNoOrigin1.send(JSON.stringify({ id: 1, ok: true, result: {} }))
        }
      })
      const closed1 = await close1
      assert.equal(closed1.code, 1008)
      assert.match(closed1.reason, /CHROME_RELAY_AUTH_REQUIRED/)
      assert.equal(bridge1.connected, false)

      // Silent no-Origin socket (the exact old L130-133 bypass!) -> stays connected===false and times out with 1008
      const silentNoOrigin = new WebSocket(`ws://127.0.0.1:${port1}/ext-ws`)
      await new Promise((resolve, reject) => {
        silentNoOrigin.once('open', resolve)
        silentNoOrigin.once('error', reject)
      })
      await sleep(150)
      assert.equal(bridge1.connected, false, 'No-Origin socket without hello MUST NOT bind as peer')
      const silentClosed = await new Promise((resolve) =>
        silentNoOrigin.once('close', (code, reason) => resolve({ code, reason: String(reason) })),
      )
      assert.equal(silentClosed.code, 1008, 'Silent no-Origin connection closed with 1008 after handshake timeout')
      assert.match(silentClosed.reason, /CHROME_RELAY_AUTH_REQUIRED/)
      assert.equal(unexpectedlyConnected, false)
    } finally {
      bridge1.off('connected', onConn)
    }
  }
  pass('R2-SEC-01: Host/Origin checks enforced and unauthenticated no-Origin immediate-bind bypass completely removed')

  // ===========================================================================
  // 3. Wrong Proof / Token Rejection (1008) & chrome-transport Auth Error Mapping
  // ===========================================================================
  {
    const authErrors = []
    bridge1.on('auth-error', (err) => authErrors.push(err))

    // Wrong HMAC authProof
    const wrongProofWs = new WebSocket(`ws://127.0.0.1:${port1}/ext-ws`, {
      headers: { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    })
    const wrongProofClosed = new Promise((resolve) =>
      wrongProofWs.once('close', (code, reason) => resolve({ code, reason: String(reason) })),
    )
    wrongProofWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw))
      if (msg.type === 'challenge') {
        const clientNonce = crypto.randomBytes(32).toString('hex')
        const badProof = computeRelayClientProof('0'.repeat(64), msg.serverNonce, clientNonce)
        wrongProofWs.send(
          JSON.stringify({
            type: 'hello',
            client: relayProtocol.client,
            version: '1.2.81',
            protocolVersion: 1,
            implementation: 76,
            capabilities: relayProtocol.capabilities,
            clientNonce,
            authProof: badProof,
          }),
        )
      }
    })
    const res1 = await wrongProofClosed
    assert.equal(res1.code, 1008)
    assert.match(res1.reason, /CHROME_RELAY_AUTH_REQUIRED/)
    assert.equal(bridge1.connected, false)
    assert.equal(bridge1.lastAuthError, 'CHROME_RELAY_AUTH_REQUIRED')
    assert.equal(authErrors.length, 1)
    assert.ok(authErrors[0] instanceof ChromeRelayError)
    assert.equal(authErrors[0].code, 'CHROME_RELAY_AUTH_REQUIRED')
    assert.equal(authErrors[0].status, 401)

    // Wrong explicit authToken
    const wrongTokenWs = new WebSocket(`ws://127.0.0.1:${port1}/ext-ws`)
    const wrongTokenClosed = new Promise((resolve) =>
      wrongTokenWs.once('close', (code, reason) => resolve({ code, reason: String(reason) })),
    )
    wrongTokenWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw))
      if (msg.type === 'challenge') {
        wrongTokenWs.send(
          JSON.stringify({
            type: 'hello',
            client: 'local-fixture',
            version: '1.0.0',
            authToken: 'f'.repeat(64),
          }),
        )
      }
    })
    const res2 = await wrongTokenClosed
    assert.equal(res2.code, 1008)
    assert.equal(bridge1.connected, false)

    // Verify chrome-transport.ts mapChromeRelayAuthError maps 1008 / auth failure cleanly
    const mapped = mapChromeRelayAuthError(new Error('WebSocket closed 1008: Relay authentication failed'))
    assert.ok(mapped instanceof Error)
    assert.equal(mapped.code, 'CHROME_RELAY_AUTH_REQUIRED')
    assert.equal(mapped.status, 401)
  }
  pass('R2-SEC-01: Wrong authProof and wrong authToken rejected with 1008 via timingSafeEqual; chrome-transport maps CHROME_RELAY_AUTH_REQUIRED')

  // ===========================================================================
  // 4. Valid Mutual HMAC Handshake & Bounded reloaded Set (<= 64)
  // ===========================================================================
  {
    let receivedHelloAck = null
    let usedClientNonce = ''
    let usedServerNonce = ''
    const validWs = new WebSocket(`ws://127.0.0.1:${port1}/ext-ws`, {
      headers: { origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    })
    validWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw))
      if (msg.type === 'challenge') {
        usedServerNonce = msg.serverNonce
        usedClientNonce = crypto.randomBytes(32).toString('hex')
        const authProof = computeRelayClientProof(bridge1.pairingToken, usedServerNonce, usedClientNonce)
        validWs.send(
          JSON.stringify({
            type: 'hello',
            client: relayProtocol.client,
            version: '1.2.81',
            protocolVersion: relayProtocol.version,
            implementation: relayProtocol.implementation,
            capabilities: relayProtocol.capabilities,
            clientNonce: usedClientNonce,
            authProof,
          }),
        )
        return
      }
      if (msg.type === 'helloAck') {
        receivedHelloAck = msg
        return
      }
      if (Number.isSafeInteger(msg.id)) {
        validWs.send(JSON.stringify({ id: msg.id, protocolVersion: 1, ok: true, result: { pong: true, method: msg.method } }))
      }
    })
    await waitUntil(() => bridge1.connected && receivedHelloAck !== null, 'Valid mutual HMAC handshake completes')
    assert.equal(
      receivedHelloAck.serverProof,
      computeRelayServerProof(bridge1.pairingToken, usedClientNonce, usedServerNonce),
      'Server helloAck proof matches expected HMAC-SHA256',
    )
    const pingReply = await bridge1.rpc('ping')
    assert.equal(pingReply.pong, true)
    validWs.close()
    await waitUntil(() => !bridge1.connected, 'validWs closed cleanly')

    // Verify reloaded set is bounded <= 64 even when >70 distinct extension origins connect with outdated protocolVersion
    for (let i = 0; i < 72; i++) {
      // Encode i (0..71) into 32 base-16 letters a-p
      const suffix = i.toString(16).padStart(2, '0').replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)))
      const origin = `chrome-extension://${'a'.repeat(30)}${suffix}`
      const outdatedWs = new WebSocket(`ws://127.0.0.1:${port1}/ext-ws`, { headers: { origin } })
      outdatedWs.on('message', (raw) => {
        const msg = JSON.parse(String(raw))
        if (msg.type === 'challenge') {
          const clientNonce = crypto.randomBytes(16).toString('hex')
          const authProof = computeRelayClientProof(bridge1.pairingToken, msg.serverNonce, clientNonce)
          outdatedWs.send(
            JSON.stringify({
              type: 'hello',
              client: relayProtocol.client,
              version: '1.0.0',
              protocolVersion: 0, // triggers auto reloadExtension -> this.reloaded.add(origin)
              implementation: 1,
              capabilities: [],
              clientNonce,
              authProof,
            }),
          )
        } else if (Number.isSafeInteger(msg.id)) {
          outdatedWs.send(JSON.stringify({ id: msg.id, ok: true, result: { reloading: true } }))
        }
      })
      await new Promise((resolve) => {
        outdatedWs.once('open', () => setTimeout(resolve, 15))
      })
      outdatedWs.close()
    }
    assert.ok(bridge1.reloaded.size <= 64, `Expected reloaded set <= 64, got ${bridge1.reloaded.size}`)
  }
  pass('R2-SEC-01: Valid mutual HMAC challenge-response authenticates RPCs and bounds reloaded origins <= 64')

  // ===========================================================================
  // 5. Chrome Extension Manifest, Monolith Split (< 800 LOC) & Syntax Checks
  // ===========================================================================
  {
    const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'))
    assert.ok(!manifest.host_permissions.includes('https://*/*'), 'manifest.json must NOT contain https://*/*')

    const bannedHttpWildcards = [
      'http://*.google.com/*',
      'http://google.com/*',
      'http://*.chatgpt.com/*',
      'http://*.openai.com/*',
      'http://*.grok.com/*',
      'http://*.x.ai/*',
      'http://*.cursor.com/*',
    ]
    for (const pattern of bannedHttpWildcards) {
      assert.ok(!manifest.host_permissions.includes(pattern), `host_permissions must not include ${pattern}`)
      assert.ok(!manifest.content_scripts[0].matches.includes(pattern), `content_scripts.matches must not include ${pattern}`)
    }

    const requiredHttpsOrigins = [
      'https://*.chatgpt.com/*',
      'https://*.openai.com/*',
      'https://*.oaistatic.com/*',
      'https://*.oaiusercontent.com/*',
      'https://*.grok.com/*',
      'https://*.x.ai/*',
      'https://*.google.com/*',
      'https://*.claude.ai/*',
      'https://*.deepseek.com/*',
      'https://*.doubao.com/*',
      'https://*.qianwen.com/*',
      'https://*.qwen.ai/*',
      'https://*.kimi.com/*',
    ]
    for (const pattern of requiredHttpsOrigins) {
      assert.ok(manifest.host_permissions.includes(pattern), `host_permissions must include ${pattern}`)
    }

    const contentBundle = manifest.content_scripts[0].js
    assert.deepEqual(contentBundle, [
      'dom-to-markdown.js',
      'copilot-conversation.js',
      'content-research.js',
      'content-model-picker.js',
      'content-composer.js',
      'content.js',
    ])
    for (const rel of contentBundle) {
      assert.ok(fs.existsSync(path.join(extDir, rel)), `content_script file ${rel} must exist`)
    }

    const relayWorkerSrc = fs.readFileSync(path.join(extDir, 'relay-worker.js'), 'utf8')
    for (const bgPart of ['background-tabs.js', 'background-media-cookies.js', 'background-ws.js', 'background.js']) {
      assert.ok(relayWorkerSrc.includes(bgPart), `relay-worker.js must import ${bgPart}`)
      assert.ok(fs.existsSync(path.join(extDir, bgPart)), `${bgPart} must exist on disk`)
    }

    const jsFiles = fs.readdirSync(extDir).filter((f) => f.endsWith('.js')).sort()
    assert.ok(jsFiles.length >= 16)
    for (const file of jsFiles) {
      const fullPath = path.join(extDir, file)
      const lineCount = fs.readFileSync(fullPath, 'utf8').split('\n').length
      // Trailing newline adds 1 in split('\n'), wc -l counts newline characters; both must be < 800
      const wcLines = fs.readFileSync(fullPath, 'utf8').match(/\n/g)?.length ?? lineCount
      assert.ok(wcLines < 800, `${file} exceeds 800 LOC threshold (${wcLines} lines)`)
      const check = spawnSync(process.execPath, ['--check', fullPath], { encoding: 'utf8' })
      assert.equal(check.status, 0, `node --check failed on ${file}: ${check.stderr}`)
    }
  }
  pass('R2-SEC-01 & R2-CLN-18: manifest.json drops https://*/* & http://* wildcards; all 16 extension .js files < 800 LOC and syntax-valid')

  // ===========================================================================
  // 6. Functional Background Worker Evaluation: Mutual Auth, Rogue Server, SSRF & Cookies
  // ===========================================================================
  {
    const fetchedRequests = []
    const harness = createChromeBackgroundHarness({
      fetchMock: async (urlStr, init) => {
        fetchedRequests.push({ url: urlStr, init })
        return new Response(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      },
    })
    harnessesToCleanup.push(harness)

    // 6a. Direct unauthenticated privileged functions fail closed
    const unauthImg = await harness.sandbox.fetchImageDataUrl({ url: 'https://files.oaiusercontent.com/pic.png' })
    assert.equal(unauthImg.ok, false)
    assert.equal(unauthImg.code, 'CHROME_RELAY_AUTH_REQUIRED')
    assert.match(unauthImg.error, /CHROME_RELAY_AUTH_REQUIRED/)
    await assert.rejects(
      () => harness.sandbox.handleGetCookies({ domains: ['chatgpt.com'] }),
      /CHROME_RELAY_AUTH_REQUIRED/,
    )

    // Content-script sender with sender.tab cannot inject pairingToken via setWsConfig
    const tabSpoofRes = await harness.sendRuntimeMessage(
      { type: 'setWsConfig', pairingToken: bridge1.pairingToken },
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', tab: { id: 99 } },
    )
    assert.equal(tabSpoofRes?.ok, false)

    // 6b. Missing pairingToken in chrome.storage.local -> extension closes WS with 1008 and never authenticates
    harness.localStore.wsUrl = `ws://127.0.0.1:${port1}/ext-ws`
    delete harness.localStore.pairingToken
    if (harness.sandbox.__aexusRelayState.ws) {
      try { harness.sandbox.__aexusRelayState.ws.close() } catch {}
      harness.sandbox.__aexusRelayState.ws = null
    }
    harness.sandbox.__aexusRelayState.connecting = false
    await harness.sandbox.connectWs()
    await sleep(150)
    assert.equal(bridge1.connected, false, 'Unpaired extension without pairingToken must not connect')

    // 6c. Rogue server on local port sending forged helloAck.serverProof -> rejected by crypto.subtle.verify (1008) & getCookies refused!
    const rogueHttp = http.createServer()
    const rogueWss = new WebSocketServer({ server: rogueHttp, path: '/ext-ws' })
    let rogueCloseCode = null
    let rogueCloseReason = ''
    const rogueGotReply = []
    rogueWss.on('connection', (sock) => {
      sock.on('close', (code, reason) => {
        rogueCloseCode = code
        rogueCloseReason = String(reason)
      })
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw))
        if (msg.type === 'hello') {
          // Send FORGED serverProof followed immediately by a getCookies RPC theft attempt!
          sock.send(
            JSON.stringify({
              type: 'helloAck',
              protocolVersion: 1,
              serverNonce: 'a'.repeat(64),
              serverProof: 'deadbeef'.repeat(8),
            }),
          )
          sock.send(JSON.stringify({ id: 777, protocolVersion: 1, method: 'getCookies', params: { provider: 'chatgpt' } }))
          return
        }
        rogueGotReply.push(msg)
      })
      sock.send(JSON.stringify({ type: 'challenge', serverNonce: 'a'.repeat(64), protocolVersion: 1 }))
    })
    await new Promise((resolve) => rogueHttp.listen(0, '127.0.0.1', resolve))
    const roguePort = rogueHttp.address().port

    try {
      const setRogueCfg = await harness.sendRuntimeMessage(
        {
          type: 'setWsConfig',
          wsUrl: `ws://127.0.0.1:${roguePort}/ext-ws`,
          pairingToken: bridge1.pairingToken,
        },
        { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      )
      assert.equal(setRogueCfg?.ok, true)
      await waitUntil(() => rogueCloseCode !== null, 'Extension rejects rogue server helloAck proof')
      assert.equal(rogueCloseCode, 1008)
      assert.match(rogueCloseReason, /Server proof mismatch/)
      assert.equal(
        rogueGotReply.some((m) => m.id === 777 && m.ok === true),
        false,
        'Rogue server MUST NEVER receive cookies before mutual helloAck verification',
      )
      assert.equal(harness.cookieQueries.length, 0, 'chrome.cookies.getAll must not have been invoked for rogue server')
    } finally {
      rogueWss.close()
      await new Promise((resolve) => rogueHttp.close(resolve))
    }

    // 6d. Connect real background worker VM to real ExtensionBridgeServer over WebSocket -> mutual auth + SSRF & cookie checks!
    const setRealCfg = await harness.sendRuntimeMessage(
      {
        type: 'setWsConfig',
        wsUrl: `ws://127.0.0.1:${port1}/ext-ws`,
        pairingToken: bridge1.pairingToken,
      },
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    )
    assert.equal(setRealCfg?.ok, true)
    await waitUntil(() => bridge1.connected, 'Real background.js mutually authenticates with ExtensionBridgeServer')

    // SSRF & protocol/host/allowlist checks over real authenticated RPC
    const ssrfCases = [
      ['http://127.0.0.1:5151/internal-secret.png', /Only HTTPS provider image URLs are allowed/],
      ['http://chatgpt.com/downgrade.png', /Only HTTPS provider image URLs are allowed/],
      ['https://127.0.0.1:8443/loopback.png', /Private, loopback, or IP-literal image hosts are blocked/],
      ['https://localhost/loopback.png', /Private, loopback, or IP-literal image hosts are blocked/],
      ['https://169.254.169.254/latest/meta-data/iam', /Private, loopback, or IP-literal image hosts are blocked/],
      ['https://192.168.1.1/router.png', /Private, loopback, or IP-literal image hosts are blocked/],
      ['https://[::1]/ipv6-loopback.png', /Private, loopback, or IP-literal image hosts are blocked/],
      ['https://evil.exfil.example/image.png', /not in the trusted provider\/CDN allowlist/],
    ]
    for (const [badUrl, expectedErr] of ssrfCases) {
      const blocked = await bridge1.fetchImageDataUrl(badUrl)
      assert.equal(blocked.ok, false, `Expected ${badUrl} to be blocked`)
      assert.match(String(blocked.error || ''), expectedErr, `Unexpected error for ${badUrl}: ${blocked.error}`)
    }
    assert.equal(fetchedRequests.length, 0, 'Zero network fetches issued for blocked SSRF/untrusted URLs')

    // Valid allowlisted HTTPS CDN image succeeds with redirect: 'error'
    const imgRes = await bridge1.fetchImageDataUrl('https://files.oaiusercontent.com/valid-diagram.png')
    assert.equal(imgRes.ok, true)
    assert.match(imgRes.dataUrl, /^data:image\/png;base64,/)
    assert.equal(fetchedRequests.length, 1)
    assert.equal(fetchedRequests[0].url, 'https://files.oaiusercontent.com/valid-diagram.png')
    assert.equal(fetchedRequests[0].init.redirect, 'error')
    assert.equal(fetchedRequests[0].init.credentials, 'include')

    // Authenticated getCookies succeeds, filters Cloudflare cookies, and NEVER queries plaintext http:// URLs
    const cookieRes = await bridge1.getCookies(['chatgpt.com', 'openai.com'])
    assert.equal(cookieRes.count, 1)
    assert.equal(cookieRes.cookies.length, 1)
    assert.equal(cookieRes.cookies[0].name, '__Secure-next-auth.session-token')
    assert.ok(harness.cookieQueries.length > 0)
    assert.equal(
      harness.cookieQueries.some((q) => typeof q.url === 'string' && q.url.startsWith('http://')),
      false,
      'handleGetCookies must never query plaintext http:// cookie URLs',
    )
  }
  pass('R2-SEC-01: Decomposed background worker verifies server helloAck via Web Crypto, blocks rogue servers & SSRF, and enforces HTTPS-only cookie export')

  // ===========================================================================
  // 7. Hidden Electron Chromium Verification of 6-File Decomposed Content Bundle
  // ===========================================================================
  {
    const electronScript = path.join(tempDir, 'verify-content-split.cjs')
    fs.writeFileSync(
      electronScript,
      `
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const extDir = ${JSON.stringify(extDir)};
const bundle = [
  'dom-to-markdown.js',
  'copilot-conversation.js',
  'content-research.js',
  'content-model-picker.js',
  'content-composer.js',
  'content.js',
];

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 768,
    webPreferences: { contextIsolation: false, sandbox: false },
  });
  try {
    const html = [
      '<!doctype html><html><head><title>ChatGPT Mock</title></head><body>',
      '<main>',
      '<div data-message-author-role="user">Hello Aexus</div>',
      '<div data-message-author-role="assistant" class="markdown"><p>Split <strong>content</strong> reply</p></div>',
      '</main>',
      '<div id="prompt-textarea" contenteditable="true" role="textbox">Ready</div>',
      '<button data-testid="model-switcher-dropdown-button" aria-haspopup="menu">GPT-5</button>',
      '<button data-testid="send-button" aria-label="Send prompt">Send</button>',
      '</body></html>',
    ].join('');
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));

    await win.webContents.executeJavaScript(\`
      window.__listeners = [];
      window.chrome = {
        runtime: {
          id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          getManifest: () => ({ version: '1.2.81' }),
          sendMessage: () => Promise.resolve({ ok: true }),
          onMessage: { addListener: (fn) => window.__listeners.push(fn) }
        }
      };
      void 0;
    \`);

    for (const file of bundle) {
      const code = fs.readFileSync(path.join(extDir, file), 'utf8');
      const errStr = await win.webContents.executeJavaScript(
        '(() => { try { (0, eval)(' + JSON.stringify(code) + '); return null; } catch (e) { return String(e && e.stack || e); } })()'
      );
      if (errStr) throw new Error('Failed evaluating ' + file + ': ' + errStr);
    }

    const reportJson = await win.webContents.executeJavaScript(\`
      (async () => {
        try {
          const callOp = (msg) => new Promise((resolve) => {
            window.__listeners[0](msg, { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, resolve);
          });
          const ns = window.__aexusContent;
          const adapter = {
            id: 'chatgpt',
            inputSelectors: ['#prompt-textarea'],
            userMessageSelectors: ['[data-message-author-role="user"]'],
            responseSelectors: ['[data-message-author-role="assistant"]'],
            loggedInSelectors: ['#prompt-textarea'],
            stopButtonSelectors: ['[data-testid="stop-button"]'],
          };
          const inspect = await callOp({ op: 'inspectPage', params: { adapter } });
          const snap = await callOp({ op: 'responseSnapshot', params: { adapter } });
          const history = await callOp({ op: 'extractHistory', params: { adapter } });
          const debug = await callOp({ op: 'debugTab', params: { adapter } });
          return JSON.stringify({
            installed: Boolean(window.__AEXUS_CHATS_CONTENT_INSTALLED__),
            frozen: Object.isFrozen(ns),
            modules: {
              research: Boolean(ns && ns.research),
              history: Boolean(ns && ns.history),
              picker: Boolean(ns && ns.picker),
              composer: Boolean(ns && ns.composer),
            },
            inspect,
            snap,
            history,
            debugOk: debug?.ok === true,
          });
        } catch (e) {
          return JSON.stringify({ __err: String(e && e.stack || e) });
        }
      })()
    \`);

    process.stdout.write('__SEAT18_REPORT__' + reportJson + '\\n');
    win.destroy();
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
`,
    )

    const env = { ...process.env, AEXUS_BOT_HIDDEN: '1' }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.AEXUS_BOT_HEADLESS
    const proc = spawn(electronPath, [electronScript], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    const exitCode = await new Promise((resolve) => proc.on('close', resolve))
    assert.equal(exitCode, 0, `Hidden Electron content verification failed: ${stderr}`)
    const markerLine = stdout.split('\n').find((line) => line.includes('__SEAT18_REPORT__'))
    assert.ok(markerLine, `Missing __SEAT18_REPORT__ in output: ${stdout}`)
    const report = JSON.parse(markerLine.slice(markerLine.indexOf('__SEAT18_REPORT__') + '__SEAT18_REPORT__'.length))
    assert.equal(report.installed, true)
    assert.equal(report.frozen, true, 'globalThis.__aexusContent namespace must be frozen')
    assert.deepEqual(report.modules, { research: true, history: true, picker: true, composer: true })
    assert.equal(report.inspect?.ok, true)
    assert.equal(report.inspect?.data?.hasInput, true)
    assert.equal(report.snap?.ok, true)
    assert.equal(report.snap?.data?.count, 1)
    assert.match(report.snap?.data?.lastText || '', /Split \*\*content\*\* reply/)
    assert.equal(report.history?.ok, true)
    assert.equal(report.history?.data?.length, 2)
    assert.equal(report.debugOk, true)
  }
  pass('R2-CLN-18: Full 6-file decomposed content script bundle executes cleanly in hidden Chromium with frozen __aexusContent namespace')

  console.log(`\nALL ${passed} SEAT-18 CHECKS PASSED`)
} finally {
  for (const h of harnessesToCleanup) {
    try { h.cleanup() } catch {}
  }
  for (const b of bridgesToClose) {
    try { b.close() } catch {}
  }
  fs.rmSync(tempDir, { recursive: true, force: true })
}
