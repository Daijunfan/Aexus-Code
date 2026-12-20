import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const root = path.resolve(import.meta.dirname, '..')

const tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat20-home-')))
process.env.AEXUS_BOT_HOME = tempHome
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'
// Ensure loopback webview allowance is OFF during strict Node unit policy checks
delete process.env.AEXUS_BOT_HIDDEN
delete process.env.AEXUS_BOT_HEADLESS
delete process.env.AEXUS_BOT_CHATS_FIXTURE
delete process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW

let passed = 0
function pass(label) {
  passed += 1
  console.log(`PASS [${passed}] ${label}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, label, timeoutMs = 10_000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(stepMs)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function b64Json(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const bundleEntry = path.join(tempHome, 'seat20-entry.ts')
const bundleOut = path.join(tempHome, 'seat20-bundle.cjs')
fs.writeFileSync(
  bundleEntry,
  `
export * as electronHostPolicy from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host-policy.ts'))}
export * as grokNative from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/grok-bot-native.ts'))}
export * as dotNative from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/dot-native.ts'))}
`,
)

const serversToClose = []

try {
  await esbuild({
    entryPoints: [bundleEntry],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    logLevel: 'silent',
  })
  const { electronHostPolicy, grokNative, dotNative } = require(bundleOut)

  // ===========================================================================
  // 1. Export Parity & Monolith Decomposition LOC Bounds (CAT5-03 / R2-CLN-20)
  // ===========================================================================
  for (const fn of ['attachNavigationGuard', 'assertValidNavigationUrl', 'isAllowedOAuthPopupUrl', 'isLoopbackOrPrivateHost']) {
    assert.equal(typeof electronHostPolicy[fn], 'function', `electron-host-policy.ts must export ${fn}`)
  }
  for (const fn of [
    'GrokBotNativeTransport',
    'inspectJwtClaims',
    'readPersistedGrokBotSession',
    'savePersistedGrokBotSession',
    'clearPersistedGrokBotSession',
    'readLocalGrokBotAppToken',
    'startGrokBotPkceLogin',
    'encodeConnectEnvelope',
    'ConnectFrameDecoder',
    'decodeGrokBotEntryBody',
    'clearAuthCache',
    'rememberKnownId',
  ]) {
    assert.equal(typeof grokNative[fn], 'function', `grok-bot-native.ts must export ${fn}`)
  }
  assert.ok(grokNative.grokBotNativeTransport instanceof grokNative.GrokBotNativeTransport)
  assert.equal(grokNative.MAX_KNOWN_IDS, 2_000)

  for (const fn of [
    'DotNativeTransport',
    'isDotAssistantMessage',
    'isDotUserMessage',
    'extractDotMessageText',
    'extractDotMessageFiles',
    'clearAuthCache',
  ]) {
    assert.equal(typeof dotNative[fn], 'function', `dot-native.ts must export ${fn}`)
  }
  assert.ok(dotNative.dotNativeTransport instanceof dotNative.DotNativeTransport)

  const locLimits = [
    ['src/main/bot-bridge/electron-host.ts', 550],
    ['src/main/bot-bridge/electron-host-policy.ts', 800],
    ['src/main/bot-bridge/electron-host-views.ts', 800],
    ['src/main/bot-bridge/electron-host-fetch.ts', 800],
    ['src/main/bot-bridge/electron-host-auth.ts', 800],
    ['src/main/bot-bridge/grok-bot-native.ts', 780],
    ['src/main/bot-bridge/grok-bot-connect.ts', 680],
    ['src/main/bot-bridge/dot-native.ts', 780],
    ['src/main/bot-bridge/dot-native-codec.ts', 420],
  ]
  for (const [relPath, maxLoc] of locLimits) {
    const absPath = path.join(root, relPath)
    assert.ok(fs.existsSync(absPath), `Expected decomposed module to exist: ${relPath}`)
    const loc = fs.readFileSync(absPath, 'utf8').split('\n').length
    assert.ok(loc <= maxLoc, `${relPath} has ${loc} LOC, exceeding limit ${maxLoc}`)
  }
  pass('Preserved exports and monolith decomposition LOC limits verified across electron-host, grok-bot-native, and dot-native')

  // ===========================================================================
  // 2. R2-SEC-08: attachNavigationGuard Mock WebContents Verification
  // ===========================================================================
  function createMockWebContents() {
    const emitter = new EventEmitter()
    return {
      on: emitter.on.bind(emitter),
      once: emitter.once.bind(emitter),
      emit: emitter.emit.bind(emitter),
      listenerCount: emitter.listenerCount.bind(emitter),
      simulate(eventName, url, opts = {}) {
        let prevented = false
        const details = {
          url,
          ...(typeof opts.isMainFrame === 'boolean' ? { isMainFrame: opts.isMainFrame } : {}),
          preventDefault() {
            prevented = true
          },
        }
        if (opts.detailsOnly) {
          emitter.emit(eventName, details)
        } else {
          emitter.emit(eventName, details, url, false, opts.isMainFrame ?? true)
        }
        return prevented
      },
    }
  }

  // 2a. Provider mode ('chatgpt')
  const providerWc = createMockWebContents()
  electronHostPolicy.attachNavigationGuard(providerWc, 'provider', 'chatgpt')

  const blockedProviderUrls = [
    'file:///etc/passwd',
    'http://127.0.0.1:5151/api/rpc',
    'https://127.0.0.1:5151/api/rpc',
    'http://localhost:19528/ext-ws',
    'http://192.168.1.1/admin',
    'https://10.0.0.1/internal',
    'https://169.254.169.254/latest/meta-data/',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'https://evil.example.com/phish',
    'https://grok.com/c/cross-provider',
  ]
  for (const badUrl of blockedProviderUrls) {
    assert.equal(
      providerWc.simulate('will-navigate', badUrl),
      true,
      `Provider guard must preventDefault on will-navigate to ${badUrl}`,
    )
    assert.equal(
      providerWc.simulate('will-redirect', badUrl, { detailsOnly: true }),
      true,
      `Provider guard must preventDefault on will-redirect to ${badUrl}`,
    )
  }

  const allowedProviderUrls = [
    'https://chatgpt.com/c/12345',
    'https://auth.openai.com/authorize?client_id=abc',
    'https://accounts.google.com/o/oauth2/v2/auth',
  ]
  for (const goodUrl of allowedProviderUrls) {
    assert.equal(
      providerWc.simulate('will-navigate', goodUrl),
      false,
      `Provider guard must allow valid URL on will-navigate: ${goodUrl}`,
    )
    assert.equal(
      providerWc.simulate('will-redirect', goodUrl),
      false,
      `Provider guard must allow valid URL on will-redirect: ${goodUrl}`,
    )
  }

  // 2b. OAuth popup / openAuthWindow mode ('oauth')
  const oauthWc = createMockWebContents()
  electronHostPolicy.attachNavigationGuard(oauthWc, 'oauth')

  const blockedOAuthUrls = [
    'file:///etc/passwd',
    'http://127.0.0.1:5151/api/rpc',
    'https://127.0.0.1:5151/api/rpc',
    'https://localhost:5151/',
    'https://[::1]:5151/',
    'https://192.168.0.10/',
    'https://172.16.5.4/',
    'https://10.1.2.3/',
    'https://169.254.169.254/',
    'javascript:alert(document.cookie)',
    'data:text/html,<h1>login</h1>',
    'http://accounts.google.com/signin',
    'https://user:pass@accounts.google.com/signin',
    'https://evil.example.com/oauth/callback',
  ]
  for (const badUrl of blockedOAuthUrls) {
    assert.equal(
      oauthWc.simulate('will-navigate', badUrl),
      true,
      `OAuth guard must preventDefault on will-navigate to ${badUrl}`,
    )
    assert.equal(
      oauthWc.simulate('will-redirect', badUrl),
      true,
      `OAuth guard must preventDefault on will-redirect to ${badUrl}`,
    )
  }

  const allowedOAuthUrls = [
    'https://accounts.google.com/o/oauth2/v2/auth',
    'https://auth.openai.com/u/login',
    'https://chatgpt.com/api/auth/callback/openai',
    'https://accounts.x.ai/sign-in',
    'https://authenticator.cursor.sh/sign-in',
    'https://github.com/login/oauth/authorize',
    'https://claude.ai/login',
  ]
  for (const goodUrl of allowedOAuthUrls) {
    assert.equal(
      oauthWc.simulate('will-navigate', goodUrl),
      false,
      `OAuth guard must allow valid OAuth URL: ${goodUrl}`,
    )
    assert.equal(
      oauthWc.simulate('will-redirect', goodUrl),
      false,
      `OAuth guard must allow valid OAuth redirect: ${goodUrl}`,
    )
  }
  pass('R2-SEC-08: attachNavigationGuard (provider & oauth) blocks file://, javascript:, loopback, RFC1918, and untrusted origins')

  // ===========================================================================
  // 3. MEDIUM-02: GrokBotNativeTransport Bounded knownIdSet (<= 2,000)
  // ===========================================================================
  const TOTAL_SYNTHETIC_IDS = 2_650
  const grokState = {
    initialEntries: [
      {
        seq: 1,
        updatedSeq: 1,
        entryId: 'msg-0001',
        entryKind: 'message',
        body: b64Json({ role: 'user', content: 'Initial user prompt', timestampMs: 1710000000001 }),
      },
    ],
    activeStream: null,
    streamReadyResolve: null,
  }
  const streamReadyPromise = new Promise((resolve) => {
    grokState.streamReadyResolve = resolve
  })

  const grokServer = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    await readRawBody(req)

    if (u.pathname.endsWith('/ListGrokBotTranscriptEntries')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ entries: grokState.initialEntries }))
      return
    }

    if (u.pathname.endsWith('/WatchGrokBotTranscripts')) {
      res.writeHead(200, {
        'content-type': 'application/connect+json',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write(grokNative.encodeConnectEnvelope({ connected: true }))
      grokState.activeStream = res
      grokState.streamReadyResolve?.()
      req.on('close', () => {
        if (grokState.activeStream === res) grokState.activeStream = null
      })
      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise((resolve) => grokServer.listen(0, '127.0.0.1', resolve))
  serversToClose.push(grokServer)
  const grokPort = grokServer.address().port
  const grokTransport = new grokNative.GrokBotNativeTransport({
    rpcBase: `http://127.0.0.1:${grokPort}/aiserver.v1.GrokBotService`,
    accessToken: 'seat20-grok-token',
    forceDirectNode: true,
  })

  // Pre-seed knownIds with 2,400 legacy IDs to confirm initial seed is also bounded at <= 2,000
  const oversizedSeed = new Set(Array.from({ length: 2_400 }, (_, idx) => `seed-${idx}`))
  const deliveredIds = []
  const binding = {
    provider: 'grok',
    remoteId: 'agent-bounded-1',
    nativeId: 'agent-bounded-1',
    kind: 'private',
    role: 'worker',
  }

  const stopWatch = await grokTransport.watch(binding, {
    knownIds: oversizedSeed,
    onMessages: (msgs) => {
      for (const m of msgs) {
        if (m.generating !== false) deliveredIds.push(m.id)
      }
    },
  })

  try {
    await streamReadyPromise
    assert.ok(
      stopWatch.knownIdCount <= grokNative.MAX_KNOWN_IDS,
      `Initial seeded knownIdSet must be bounded <= 2000, got ${stopWatch.knownIdCount}`,
    )

    // Stream 2,650 synthetic user messages in batches of 50 frames
    for (let start = 2; start <= TOTAL_SYNTHETIC_IDS; start += 50) {
      const batch = []
      const end = Math.min(TOTAL_SYNTHETIC_IDS, start + 49)
      for (let seq = start; seq <= end; seq += 1) {
        batch.push({
          seq,
          updatedSeq: seq,
          entryId: `msg-${String(seq).padStart(4, '0')}`,
          entryKind: 'message',
          body: b64Json({
            role: 'user',
            content: `Synthetic message #${seq}`,
            timestampMs: 1710000000000 + seq,
          }),
        })
      }
      grokState.activeStream.write(
        grokNative.encodeConnectEnvelope({
          rows: { agentId: 'agent-bounded-1', entries: batch },
        }),
      )
    }

    await waitUntil(
      () => deliveredIds.includes(`msg-${String(TOTAL_SYNTHETIC_IDS).padStart(4, '0')}`),
      'All 2,650 synthetic messages processed',
    )

    assert.equal(
      stopWatch.knownIdCount,
      grokNative.MAX_KNOWN_IDS,
      `knownIdSet must remain strictly bounded at ${grokNative.MAX_KNOWN_IDS}, got ${stopWatch.knownIdCount}`,
    )

    const countBeforeReplay = deliveredIds.length
    // Replay recent/active message IDs (within the recent window) -> must be deduplicated (0 new deliveries)
    const recentReplay = [TOTAL_SYNTHETIC_IDS - 10, TOTAL_SYNTHETIC_IDS - 5, TOTAL_SYNTHETIC_IDS].map((seq) => ({
      seq,
      updatedSeq: seq,
      entryId: `msg-${String(seq).padStart(4, '0')}`,
      entryKind: 'message',
      body: b64Json({
        role: 'user',
        content: `Synthetic message #${seq}`,
        timestampMs: 1710000000000 + seq,
      }),
    }))
    grokState.activeStream.write(
      grokNative.encodeConnectEnvelope({
        rows: { agentId: 'agent-bounded-1', entries: recentReplay },
      }),
    )
    // Follow with one brand-new sentinel message to confirm the replay batch was processed
    const sentinelSeq = TOTAL_SYNTHETIC_IDS + 1
    grokState.activeStream.write(
      grokNative.encodeConnectEnvelope({
        rows: {
          agentId: 'agent-bounded-1',
          entries: [
            {
              seq: sentinelSeq,
              updatedSeq: sentinelSeq,
              entryId: `msg-${sentinelSeq}`,
              entryKind: 'message',
              body: b64Json({
                role: 'user',
                content: `Sentinel message #${sentinelSeq}`,
                timestampMs: 1710000000000 + sentinelSeq,
              }),
            },
          ],
        },
      }),
    )

    await waitUntil(() => deliveredIds.includes(`msg-${sentinelSeq}`), 'Sentinel message processed')
    assert.equal(
      deliveredIds.length,
      countBeforeReplay + 1,
      'Replayed recent messages must be deduplicated with zero duplicate emissions',
    )
    assert.equal(stopWatch.knownIdCount, grokNative.MAX_KNOWN_IDS)
  } finally {
    stopWatch()
  }
  pass('MEDIUM-02: GrokBotNativeTransport bounds knownIdSet at <= 2,000 across >2,650 messages while preserving deduplication')

  // ===========================================================================
  // 4. Codec & Session Round-Trip Unit Assertions (grok-bot-connect & dot-native-codec)
  // ===========================================================================
  // 4a. ConnectFrameDecoder: split chunks + gzipped (0x01) frame + endStream (0x02) + maxFrameBytes
  const decoder = new grokNative.ConnectFrameDecoder(1024)
  const plainFrame = grokNative.encodeConnectEnvelope({ rows: { entries: [{ seq: 42 }] } }, 0x00)
  const gzPayload = gzipSync(Buffer.from(JSON.stringify({ connected: true, compressed: 'yes' }), 'utf8'))
  const gzHead = Buffer.alloc(5)
  gzHead[0] = 0x01
  gzHead.writeUInt32BE(gzPayload.length, 1)
  const gzFrame = Buffer.concat([gzHead, gzPayload])
  const endFrame = grokNative.encodeConnectEnvelope({ error: { code: 'canceled', message: 'done' } }, 0x02)
  const combined = Buffer.concat([plainFrame, gzFrame, endFrame])

  const outFrames = []
  for (let i = 0; i < combined.length; i += 7) {
    outFrames.push(...decoder.push(combined.subarray(i, Math.min(combined.length, i + 7))))
  }
  assert.equal(outFrames.length, 3)
  assert.equal(outFrames[0].json.rows.entries[0].seq, 42)
  assert.equal(outFrames[1].json.compressed, 'yes')
  assert.equal(outFrames[2].flag, 0x02)
  assert.equal(outFrames[2].json.error.code, 'canceled')

  const oversizedHead = Buffer.alloc(5)
  oversizedHead[0] = 0x00
  oversizedHead.writeUInt32BE(4096, 1)
  assert.throws(() => decoder.push(oversizedHead), /exceeds max size/)

  // 4b. decodeGrokBotEntryBody + persisted session CRUD + inspectJwtClaims
  const decodedBody = grokNative.decodeGrokBotEntryBody({
    seq: 9,
    entryKind: 'send-message',
    body: b64Json({ role: 'assistant', message: { content: ['Hello ', { text: 'world' }] } }),
  })
  assert.equal(decodedBody.role, 'assistant')

  const fakePayload = Buffer.from(JSON.stringify({ type: 'session', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
  const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.${fakePayload}.sig`
  assert.deepEqual(grokNative.inspectJwtClaims(fakeJwt)?.type, 'session')
  grokNative.savePersistedGrokBotSession({ accessToken: fakeJwt, refreshToken: 'rt-1' })
  assert.equal(grokNative.readPersistedGrokBotSession()?.accessToken, fakeJwt)
  grokNative.clearPersistedGrokBotSession()
  assert.equal(grokNative.readPersistedGrokBotSession(), null)

  // 4c. Dot message & attachment codecs
  const dotAssistantMsg = {
    id: 'dot-m-1',
    account_user_id: 'calpico-member-codey',
    content: {
      parts: [
        'Analysis result: ',
        { text: '42' },
        {
          file_id: 'CalpicoFile_abc',
          file: {
            asset_pointer: 'sediment://file_xyz',
            download_url: 'https://chatgpt.com/backend-api/estuary/content?id=file_xyz',
            name: 'diagram.webp',
            size_bytes: 2048,
          },
        },
      ],
    },
  }
  assert.equal(dotNative.isDotAssistantMessage(dotAssistantMsg), true)
  assert.equal(dotNative.isDotUserMessage(dotAssistantMsg, 'user-1'), false)
  assert.equal(dotNative.isDotUserMessage({ id: 'u1', account_user_id: 'user-1' }, 'user-1'), true)
  assert.equal(dotNative.extractDotMessageText(dotAssistantMsg), 'Analysis result: 42')
  const extractedFiles = dotNative.extractDotMessageFiles(dotAssistantMsg)
  assert.equal(extractedFiles.length, 1)
  assert.equal(extractedFiles[0].id, 'CalpicoFile_abc')
  assert.equal(extractedFiles[0].mimeType, 'image/webp')
  assert.equal(extractedFiles[0].bytes, 2048)
  assert.equal(JSON.parse(extractedFiles[0].remotePath).assetPointer, 'sediment://file_xyz')
  pass('Codec & session round-trip unit checks passed for Grok Bot Connect frames/JWT and Dot messages/attachments')

  // ===========================================================================
  // 5. Real Hidden Electron Subprocess Verification (AEXUS_BOT_HIDDEN=1, Zero Visible Windows)
  // ===========================================================================
  const localServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/safe-page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>Safe Test Page</title></head><body>
        <div id="quote-box" data-quote="a'b&quot;c" contenteditable="true" style="width:240px;height:36px;">initial</div>
        <button id="act-btn" data-tag="x'y" style="width:90px;height:30px;">Run</button>
        <script>
          window.__clicks = 0;
          document.getElementById('act-btn').addEventListener('click', () => { window.__clicks += 1; });
        </script>
      </body></html>`)
      return
    }
    if (u.pathname === '/redirect-evil') {
      res.writeHead(302, { location: 'https://evil.example.com/steal-token' })
      res.end()
      return
    }
    if (u.pathname === '/redirect-rfc1918') {
      res.writeHead(302, { location: 'http://192.168.1.1/router' })
      res.end()
      return
    }
    if (u.pathname === '/redirect-file') {
      res.writeHead(302, { location: 'file:///etc/passwd' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><body>ok</body></html>')
  })
  await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve))
  serversToClose.push(localServer)
  const localBaseUrl = `http://127.0.0.1:${localServer.address().port}`

  const electronRunnerTs = path.join(tempHome, 'seat20-electron-runner.ts')
  const electronRunnerCjs = path.join(tempHome, 'seat20-electron-runner.cjs')
  fs.writeFileSync(
    electronRunnerTs,
    `
import assert from 'node:assert/strict'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import * as electronHostMod from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host.ts'))}
const { ElectronNativeWebHost } = electronHostMod
for (const fn of ['ElectronNativeWebHost', 'attachNavigationGuard', 'assertValidNavigationUrl', 'isAllowedOAuthPopupUrl']) {
  assert.equal(typeof (electronHostMod as any)[fn], 'function', \`electron-host.ts must export \${fn}\`)
}

const HOME_DIR = process.env.AEXUS_BOT_HOME!
const BASE_URL = process.env.SEAT20_LOCAL_BASE!

app.setPath('userData', path.join(HOME_DIR, 'electron-user-data'))
app.dock?.hide?.()

function assertAllWindowsHidden(stage: string) {
  for (const w of BrowserWindow.getAllWindows()) {
    assert.equal(w.isVisible(), false, \`Visible window detected at \${stage}\`)
  }
}

app.whenReady().then(async () => {
  const mainWin = new BrowserWindow({
    width: 1024,
    height: 768,
    show: false,
    webPreferences: { sandbox: true },
  })
  assertAllWindowsHidden('startup')

  const host = new ElectronNativeWebHost({
    getMainWindow: () => mainWin,
    isHiddenMode: () => true,
  })

  try {
    await host.ensureView('web:sec-test', 'chatgpt', \`\${BASE_URL}/safe-page\`)
    assertAllWindowsHidden('after ensureView')

    // 1. Page-initiated will-navigate to untrusted external domain & file:// must be blocked!
    for (const blockedTarget of ['https://evil.example.com/phish', 'file:///etc/passwd', 'http://192.168.1.1/admin']) {
      await host.executeInView(
        'web:sec-test',
        \`(() => { try { window.location.href = \${JSON.stringify(blockedTarget)}; } catch {} return true; })()\`,
      )
      await new Promise((r) => setTimeout(r, 180))
      const currentUrl = await host.executeInView<string>('web:sec-test', 'window.location.href')
      assert.ok(
        currentUrl.startsWith(\`\${BASE_URL}/safe-page\`),
        \`Disallowed will-navigate to \${blockedTarget} must be blocked; current URL: \${currentUrl}\`,
      )
    }

    // 2. Server-side 302 will-redirect to evil external host / RFC1918 / file:// must be blocked fast!
    for (const redirectPath of ['/redirect-evil', '/redirect-rfc1918', '/redirect-file']) {
      const t0 = Date.now()
      await assert.rejects(
        () => host.navigateView('web:sec-test', \`\${BASE_URL}\${redirectPath}\`),
        /Blocked disallowed navigation redirect|Navigation failed|ERR_UNSAFE_REDIRECT/,
        \`302 redirect \${redirectPath} must reject\`,
      )
      assert.ok(Date.now() - t0 < 5_000, \`Blocked redirect \${redirectPath} must fail fast without 15s timeout\`)
    }

    // 3. window.open to disallowed origin or in hidden mode must be denied (0 popup windows created)
    const winCountBefore = BrowserWindow.getAllWindows().length
    const openedPopup = await host.executeInView<boolean>(
      'web:sec-test',
      \`Boolean(window.open('https://evil.example.com/popup'))\`,
    )
    assert.equal(openedPopup, false, 'setWindowOpenHandler must deny untrusted window.open')
    assert.equal(BrowserWindow.getAllWindows().length, winCountBefore, 'Zero popup BrowserWindows spawned')

    // 4. Strict production-like loopback lockdown (AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW=0)
    process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW = '0'
    try {
      await assert.rejects(
        () => host.ensureView('web:loopback-denied', 'chatgpt', 'http://127.0.0.1:5151/api/rpc'),
        /Only HTTPS URLs are allowed/,
      )
      await host.ensureView('web:blank-strict', 'chatgpt', 'about:blank')
      await host.executeInView(
        'web:blank-strict',
        \`(() => { try { window.location.href = 'http://127.0.0.1:5151/api/rpc'; } catch {} return true; })()\`,
      )
      await new Promise((r) => setTimeout(r, 150))
      const blankUrl = await host.executeInView<string>('web:blank-strict', 'window.location.href')
      assert.equal(blankUrl, 'about:blank', 'Loopback navigation from about:blank must be blocked when test loopback is disabled')
    } finally {
      delete process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW
    }

    // 5. JSON-escaped executeJavaScript selector handling with quotes
    await host.navigateView('web:sec-test', \`\${BASE_URL}/safe-page\`)
    const quoteSel = '[data-quote="a\\'b\\\\"c"]'
    const tagSel = "[data-tag=\\"x'y\\"]"
    await host.replaceFocusedTextInView('web:sec-test', 'Safe JSON text', quoteSel)
    const boxText = await host.executeInView<string>(
      'web:sec-test',
      \`(document.getElementById('quote-box')?.innerText || '').trim()\`,
    )
    assert.equal(boxText, 'Safe JSON text')
    const clicked = await host.clickInView('web:sec-test', tagSel)
    assert.equal(clicked, true)
    const clicks = await host.executeInView<number>('web:sec-test', 'window.__clicks')
    assert.equal(clicks, 1)

    assertAllWindowsHidden('final')
    host.dispose()
    mainWin.destroy()
    console.log('SEAT20_HIDDEN_ELECTRON_OK')
    app.exit(0)
  } catch (err) {
    console.error(err)
    host.dispose()
    if (!mainWin.isDestroyed()) mainWin.destroy()
    app.exit(1)
  }
})
`,
  )

  await esbuild({
    entryPoints: [electronRunnerTs],
    outfile: electronRunnerCjs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    logLevel: 'silent',
  })

  const electronEnv = {
    ...process.env,
    AEXUS_BOT_HOME: tempHome,
    AEXUS_BOT_HIDDEN: '1',
    SEAT20_LOCAL_BASE: localBaseUrl,
  }
  delete electronEnv.ELECTRON_RUN_AS_NODE
  delete electronEnv.AEXUS_BOT_HEADLESS

  const electronRes = await new Promise((resolve, reject) => {
    const child = spawn(electronPath, [electronRunnerCjs], {
      env: electronEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8')
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Seat 20 hidden Electron test timed out.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`))
    }, 30_000)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })

  assert.equal(
    electronRes.code,
    0,
    `Hidden Electron runner failed (code=${electronRes.code}, signal=${electronRes.signal}):\nSTDOUT:\n${electronRes.stdout}\nSTDERR:\n${electronRes.stderr}`,
  )
  assert.ok(electronRes.stdout.includes('SEAT20_HIDDEN_ELECTRON_OK'))
  pass('R2-SEC-08: Real hidden Electron WebContentsView blocks unauthorized will-navigate, 302 will-redirect, loopback, and popups with zero visible windows')

  console.log(`\nALL ${passed} CHECKS PASSED in test/seat-20-electron-host-and-native-bots-test.mjs`)
} finally {
  for (const srv of serversToClose) {
    try {
      srv.close()
    } catch {
      // ignore
    }
  }
  fs.rmSync(tempHome, { recursive: true, force: true })
}
