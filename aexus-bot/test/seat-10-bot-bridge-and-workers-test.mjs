import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'
import WebSocket from 'ws'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const root = path.resolve(import.meta.dirname, '..')

const tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat10-home-')))
process.env.AEXUS_BOT_HOME = tempHome
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'
process.env.AEXUS_BOT_DISABLE_BOT_SYNC = '1'
process.env.AEXUS_BOT_CHATS_EXT_PORT = '0'

let passed = 0
function pass(label) {
  passed += 1
  console.log(`PASS [${passed}] ${label}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, label, timeoutMs = 10_000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(stepMs)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function encodeConnectFrame(obj, flag = 0x00) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  const head = Buffer.alloc(5)
  head[0] = flag
  head.writeUInt32BE(payload.length, 1)
  return Buffer.concat([head, payload])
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

function decodeConnectRequestJson(buf) {
  if (buf.length >= 5 && (buf[0] === 0x00 || buf[0] === 0x01)) {
    const len = buf.readUInt32BE(1)
    if (buf.length >= 5 + len) {
      return JSON.parse(buf.subarray(5, 5 + len).toString('utf8'))
    }
  }
  const text = buf.toString('utf8').trim()
  return text ? JSON.parse(text) : {}
}

function createTrackedAbortController() {
  const ac = new AbortController()
  const signal = ac.signal
  let activeListeners = 0
  const origAdd = signal.addEventListener.bind(signal)
  const origRemove = signal.removeEventListener.bind(signal)
  const tracked = new Set()
  signal.addEventListener = (type, listener, opts) => {
    if (type === 'abort' && !tracked.has(listener)) {
      tracked.add(listener)
      activeListeners += 1
    }
    return origAdd(type, listener, opts)
  }
  signal.removeEventListener = (type, listener, opts) => {
    if (type === 'abort' && tracked.delete(listener)) {
      activeListeners -= 1
    }
    return origRemove(type, listener, opts)
  }
  return {
    controller: ac,
    signal,
    getActiveListenerCount: () => activeListeners,
  }
}

// Bundle Seat 10 modules into temp CJS bundle for fast deterministic in-process testing
const bundleEntry = path.join(tempHome, 'seat10-entry.ts')
const bundleOut = path.join(tempHome, 'seat10-bundle.cjs')
fs.writeFileSync(
  bundleEntry,
  `
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/native-host.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/watch-loop.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/grok-bot-native.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/dot-native.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/chrome-transport.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/client.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/bot-runtime.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-workers.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/chat-group-store.ts'))}
`,
)

let mod
try {
  await esbuild({
    entryPoints: [bundleEntry],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['electron'],
  })
  mod = require(bundleOut)
} catch (err) {
  fs.rmSync(tempHome, { recursive: true, force: true })
  throw err
}

const serversToClose = []

try {
  // ===========================================================================
  // 0. Cross-Seat Contract §4.6: isUsingIsolatedTestHome()
  // ===========================================================================
  assert.equal(typeof mod.isUsingIsolatedTestHome, 'function')
  assert.equal(mod.isUsingIsolatedTestHome(), true, 'Isolated AEXUS_BOT_HOME must report true')
  pass('INTERFACE_CONTRACTS §4.6: isUsingIsolatedTestHome() exported from native-host.ts')

  // ===========================================================================
  // 1. CAT1-08 / CAT1-09 / CAT1-10 / CAT1-11 / CAT6-04: GrokBotNativeTransport
  // ===========================================================================
  const grokMock = {
    roomEntries: [
      {
        seq: 500,
        updatedSeq: 500,
        entryId: 'att-only-1',
        entryKind: 'send-message',
        agentId: 'member-alpha',
        body: b64Json({
          timestampMs: 1710000001000,
          author: { agentId: 'member-alpha', name: 'Alpha Member' },
          message: { type: 'text', content: '' },
          attachmentPaths: ['/remote/chart.png'],
          attachmentNames: ['chart.png'],
        }),
      },
    ],
    privateEntries: [
      {
        seq: 1,
        updatedSeq: 1,
        entryId: 'priv-u1',
        entryKind: 'message',
        body: b64Json({ role: 'user', content: 'Hello private', timestampMs: 1710000001000 }),
      },
      {
        seq: 2,
        updatedSeq: 2,
        entryId: 'priv-internal',
        entryKind: 'send-message',
        body: b64Json({
          timestampMs: 1710000002000,
          toAgent: 'internal-router',
          message: { type: 'text', content: 'PRIVATE INTERNAL CHATTER' },
        }),
      },
    ],
    watchCursors: [],
    activeStreams: [],
    sendCursorTooOldOnFirstNonZero: true,
    cursorTooOldSent: false,
    stallOpenStreams: false,
  }

  const grokServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const raw = await readRawBody(req)
    const body = decodeConnectRequestJson(raw)

    if (url.pathname.endsWith('/ListGrokBotTranscriptEntries')) {
      const entries = body.agentId === 'room-group-1' ? grokMock.roomEntries : grokMock.privateEntries
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ entries }))
      return
    }

    if (url.pathname.endsWith('/WatchGrokBotTranscripts')) {
      const cursor = String(body?.cursors?.[0]?.afterUpdatedSeq ?? '0')
      const agentId = String(body?.cursors?.[0]?.agentId ?? '')
      grokMock.watchCursors.push({ agentId, cursor })
      res.writeHead(200, {
        'content-type': 'application/connect+json',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write(encodeConnectFrame({ connected: true }))

      if (
        grokMock.sendCursorTooOldOnFirstNonZero &&
        !grokMock.cursorTooOldSent &&
        Number(cursor) >= 500
      ) {
        grokMock.cursorTooOldSent = true
        // Simulate server transcript compaction rolling sequence numbers back from 500 -> 1
        grokMock.roomEntries[0] = { ...grokMock.roomEntries[0], seq: 1, updatedSeq: 1 }
        setTimeout(() => {
          if (!res.writableEnded) {
            res.write(encodeConnectFrame({ cursorTooOld: { agentId } }))
          }
        }, 30)
      }

      grokMock.activeStreams.push(res)
      req.on('close', () => {
        const idx = grokMock.activeStreams.indexOf(res)
        if (idx >= 0) grokMock.activeStreams.splice(idx, 1)
      })
      return
    }

    if (url.pathname.startsWith('/auth/poll')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise((resolve) => grokServer.listen(0, '127.0.0.1', resolve))
  serversToClose.push(grokServer)
  const grokPort = grokServer.address().port
  const grokBase = `http://127.0.0.1:${grokPort}/aiserver.v1.GrokBotService`

  const grokTransport = new mod.GrokBotNativeTransport({
    rpcBase: grokBase,
    accessToken: 'seat10-grok-token',
    forceDirectNode: true,
  })

  // Private bot still filters internal inter-agent routing
  const privBinding = {
    provider: 'grok',
    remoteId: 'priv-bot-1',
    nativeId: 'priv-bot-1',
    kind: 'private',
    role: 'worker',
  }
  const privHist = await grokTransport.history(privBinding)
  assert.equal(privHist.length, 1)
  assert.equal(privHist[0].id, 'priv-u1')

  // Group bot watch: CAT1-09, CAT1-10, CAT1-11, CAT1-08, CAT6-04
  const groupBinding = {
    provider: 'grok',
    remoteId: 'room-group-1',
    nativeId: 'room-group-1',
    kind: 'group',
    role: 'worker',
    participantIds: ['member-alpha', 'member-beta'],
  }

  const receivedGroup = []
  const streamEvents = []
  const trackedWatchAbort = createTrackedAbortController()

  const stopGrokWatch = await grokTransport.watch(groupBinding, {
    knownIds: new Set(['att-only-1']),
    signal: trackedWatchAbort.signal,
    onMessages: (msgs) => receivedGroup.push(...msgs),
    onStream: (ev) => streamEvents.push(ev),
  })

  assert.equal(
    trackedWatchAbort.getActiveListenerCount(),
    1,
    'Watch attaches one abort listener while active',
  )

  // Wait for initial connect (cursor=500) -> cursorTooOld -> AbortError -> reset cursor=0 -> catch-up to compacted seq=1!
  await waitUntil(
    () =>
      grokMock.cursorTooOldSent &&
      grokMock.watchCursors.length >= 2 &&
      grokMock.watchCursors[0]?.cursor === '500' &&
      grokMock.watchCursors.at(-1)?.cursor === '1',
    'CAT6-04 cursorTooOld resets cursor=0 after AbortError instead of staying stuck at stale cursor=500',
  )
  assert.equal(
    receivedGroup.filter((m) => m.id === 'att-only-1').length,
    0,
    'CAT1-10 primed attachment-only known entry must NOT replay on prime or cursorTooOld catch-up',
  )
  pass('CAT1-10 & CAT6-04: Attachment-only entry primed without replay & cursorTooOld resets cursor=0 after AbortError')

  // Stream member reply with distinct entry.agentId + inter-agent `agent-message` with toAgent/fromAgent
  await waitUntil(() => grokMock.activeStreams.length >= 1, 'Active Grok stream open')
  const liveStream = grokMock.activeStreams.at(-1)
  const memberReplyRaw = {
    seq: 2,
    updatedSeq: 2,
    entryId: 'grp-member-reply-2',
    entryKind: 'send-message',
    agentId: 'member-beta',
    body: b64Json({
      timestampMs: 1710000003000,
      author: { agentId: 'member-beta', name: 'Beta Reviewer' },
      message: { type: 'text', content: 'Member Beta analysis complete.' },
    }),
  }
  const agentCoordinationRaw = {
    seq: 3,
    updatedSeq: 3,
    entryId: 'grp-agent-coord-3',
    entryKind: 'agent-message',
    agentId: 'member-alpha',
    body: b64Json({
      kind: 'agent-message',
      timestampMs: 1710000004000,
      fromAgent: { agentId: 'member-alpha', name: 'Alpha Member' },
      toAgent: 'member-beta',
      message: { type: 'text', content: '@Beta handing off consensus proof.' },
    }),
  }
  grokMock.roomEntries.push(memberReplyRaw, agentCoordinationRaw)
  liveStream.write(
    encodeConnectFrame({
      rows: {
        agentId: 'member-beta',
        entries: [memberReplyRaw, agentCoordinationRaw, grokMock.roomEntries[0]],
      },
    }),
  )

  await waitUntil(
    () =>
      receivedGroup.some((m) => m.id === 'grp-member-reply-2') &&
      receivedGroup.some((m) => m.id === 'grp-agent-coord-3'),
    'CAT1-09 Grok Group member reply and agent-message delivered',
  )

  const memberMsg = receivedGroup.find((m) => m.id === 'grp-member-reply-2')
  const coordMsg = receivedGroup.find((m) => m.id === 'grp-agent-coord-3')
  assert.equal(memberMsg.authorAgentId, 'member-beta')
  assert.equal(memberMsg.authorName, 'Beta Reviewer')
  assert.equal(coordMsg.authorAgentId, 'member-alpha')
  assert.equal(coordMsg.fromAgent, 'member-alpha')
  assert.equal(coordMsg.toAgent, 'member-beta')

  const deltaEv = streamEvents.find((e) => e.kind === 'delta' && e.messageId === 'grp-member-reply-2')
  assert.ok(deltaEv, 'Delta stream event emitted')
  assert.equal(deltaEv.text, 'Member Beta analysis complete.')
  assert.equal(deltaEv.delta, 'Member Beta analysis complete.', 'CAT1-08 populates both text and delta')
  pass('CAT1-08 & CAT1-09: Grok Group member agentId replies, agent-message metadata, and delta payload parity')

  // CAT1-11: wake() while Connect stream is stalled/half-open (`activeAbort !== null`)
  // Add an entry to roomEntries WITHOUT writing to liveStream, then call stopGrokWatch.wake()
  grokMock.roomEntries.push({
    seq: 4,
    updatedSeq: 4,
    entryId: 'grp-stalled-wake-4',
    entryKind: 'send-message',
    agentId: 'member-alpha',
    body: b64Json({
      timestampMs: 1710000005000,
      author: { agentId: 'member-alpha', name: 'Alpha Member' },
      message: { type: 'text', content: 'Delivered via wake() fallback poll during stalled stream!' },
    }),
  })
  stopGrokWatch.wake('req-wake')
  await waitUntil(
    () => receivedGroup.some((m) => m.id === 'grp-stalled-wake-4'),
    'CAT1-11 wake() delivers reply even while activeAbort stream is open',
    4_000,
  )

  // Force stream disconnect + reconnect to verify knownIdSet prevents re-emitting grp-member-reply-2 / att-only-1
  const countBeforeReconnect = receivedGroup.filter((m) => m.generating !== false).length
  for (const s of [...grokMock.activeStreams]) s.end()
  await waitUntil(() => grokMock.watchCursors.length >= 3, 'Grok watch reconnected cleanly')
  await sleep(150)
  const countAfterReconnect = receivedGroup.filter((m) => m.generating !== false).length
  assert.equal(
    countAfterReconnect,
    countBeforeReconnect,
    'CAT1-11 reconnect must not replay newly learned message IDs or attachment entries',
  )

  stopGrokWatch()
  assert.equal(
    trackedWatchAbort.getActiveListenerCount(),
    0,
    'CAT6-04 watch cleanup removes AbortSignal listener',
  )

  // Also check startGrokBotPkceLogin AbortSignal listener removal on cancel()
  const trackedPkceAbort = createTrackedAbortController()
  const pkce = mod.startGrokBotPkceLogin({
    apiOrigin: `http://127.0.0.1:${grokPort}`,
    loginOrigin: `http://127.0.0.1:${grokPort}`,
    signal: trackedPkceAbort.signal,
    pollIntervalMs: 300,
  })
  assert.equal(trackedPkceAbort.getActiveListenerCount(), 1)
  pkce.cancel()
  assert.equal(trackedPkceAbort.getActiveListenerCount(), 0, 'PKCE cancel removes AbortSignal listener')
  pass('CAT1-11 & CAT6-04: wake() during active stream, knownIds across reconnect, and zero AbortSignal listener leaks')

  // ===========================================================================
  // 2. CAT1-12 / CAT6-05: bot-workers.ts delivery echoes, 120s collision, bot.stop, watches race
  // ===========================================================================
  const mockWorkerState = {
    watchListeners: new Map(),
    historyRows: [],
    holdSendGate: null,
    holdStopGate: null,
    watchCount: 0,
  }

  const testTransport = {
    id: 'seat10-mock-native',
    supports: (p) => p === 'grok',
    isReady: () => true,
    directory: async () => [
      {
        nativeId: 'seat10-worker-bot',
        messagingId: 'seat10-worker-bot',
        name: 'Seat 10 Worker Bot',
        kind: 'private',
        url: 'https://grok.com/?agent=seat10-worker-bot',
      },
    ],
    surface: async () => {},
    history: async () => [...mockWorkerState.historyRows],
    send: async (_binding, _text, requestId) => {
      if (mockWorkerState.holdSendGate) {
        await mockWorkerState.holdSendGate.promise
      }
      return { id: `remote-${requestId}`, accepted: true }
    },
    stop: async () => {
      if (mockWorkerState.holdStopGate) {
        await mockWorkerState.holdStopGate.promise
      }
      return { stopped: true }
    },
    upload: async () => '/mock/upload',
    readAttachment: async () => ({ bytes: Buffer.from('ok'), mimeType: 'text/plain', name: 'ok.txt' }),
    composerOptions: async () => [],
    watch: async (binding, options) => {
      mockWorkerState.watchCount += 1
      const key = binding.nativeId || binding.remoteId
      const record = { options, closed: false }
      mockWorkerState.watchListeners.set(key, record)
      const cleanup = Object.assign(
        () => {
          record.closed = true
        },
        {
          ready: Promise.resolve(),
          wake: () => {},
        },
      )
      return cleanup
    },
  }

  mod.registerBotTransport(testTransport)
  mod.startBotWorkers()

  const runAsOperator = (fn) => mod.withCaller(mod.operatorContext(), fn)
  await runAsOperator(() => mod.botRequest('bot.sync', {}))
  const bots = await runAsOperator(() => mod.botRequest('bot.list', {}))
  const workerBot = bots.find((b) => b.bot.nativeId === 'seat10-worker-bot')
  assert.ok(workerBot, 'Mock native Grok worker bot synced')
  await waitUntil(() => mockWorkerState.watchListeners.has('seat10-worker-bot'), 'Worker bot watch active')

  // Gate send #1 so local message stays in `delivery === 'sending'`
  let releaseSend1
  mockWorkerState.holdSendGate = {
    promise: new Promise((resolve) => {
      releaseSend1 = resolve
    }),
  }

  const send1Promise = runAsOperator(() =>
    mod.sendBotMessage({
      employee: workerBot.id,
      text: 'duplicate prompt text',
      clientMessageId: 'client-msg-1',
    }),
  )

  await waitUntil(
    () => mod.messagesReadOnly(workerBot.id).some((m) => m.bot?.delivery === 'sending'),
    'Send #1 persisted with delivery === sending',
  )

  // CAT1-12(1) & (2): While send #1 is `sending`, push an external user message AND syncMessages!
  const activeWatcher = mockWorkerState.watchListeners.get('seat10-worker-bot')
  mockWorkerState.historyRows.push({
    id: 'ext-sync-msg-1',
    revision: 'rev-ext-sync-1',
    cursor: '10',
    role: 'user',
    text: 'External user message via sync while sending',
    createdAt: Date.now(),
    files: [],
  })
  activeWatcher.options.onMessages([
    {
      id: 'ext-watch-user-1',
      revision: 'rev-ext-watch-1',
      cursor: '11',
      role: 'user',
      text: 'External user message via watch while sending',
      createdAt: Date.now(),
      files: [],
    },
  ])
  await runAsOperator(() => mod.botRequest('bot.refresh', { id: workerBot.id }))

  await waitUntil(
    () =>
      mod.messagesReadOnly(workerBot.id).some((m) => m.bot?.remoteId === 'ext-watch-user-1') &&
      mod.messagesReadOnly(workerBot.id).some((m) => m.bot?.remoteId === 'ext-sync-msg-1'),
    'CAT1-12 incoming user messages and syncMessages are NOT dropped while another message is sending',
  )

  // Release send #1 so it transitions to `accepted`
  mockWorkerState.holdSendGate = null
  releaseSend1()
  const send1Res = await send1Promise
  assert.equal(send1Res.status, 'accepted')

  // CAT1-12(3): Deliver another user message with the EXACT SAME text within 120s (immediately!)
  activeWatcher.options.onMessages([
    {
      id: 'second-identical-prompt-id',
      revision: 'rev-second-identical',
      cursor: '12',
      role: 'user',
      text: 'duplicate prompt text',
      createdAt: Date.now(),
      files: [],
    },
  ])
  await waitUntil(
    () => mod.messagesReadOnly(workerBot.id).some((m) => m.bot?.remoteId === 'second-identical-prompt-id'),
    'Second identical prompt delivered',
  )
  const dupRows = mod
    .messagesReadOnly(workerBot.id)
    .filter((m) => m.text === 'duplicate prompt text')
  assert.equal(
    dupRows.length,
    2,
    'CAT1-12 two identical prompts within 120s must NOT collide onto the same local message',
  )
  pass('CAT1-12: Incoming user messages & syncMessages work while sending, and 120s identical prompts never collide')

  // CAT6-05(1): bot.stop must NOT wipe concurrent incoming assistant replies arriving during remoteStop()
  let releaseStop
  mockWorkerState.holdStopGate = {
    promise: new Promise((resolve) => {
      releaseStop = resolve
    }),
  }

  const stopPromise = runAsOperator(() => mod.botRequest('bot.stop', { id: workerBot.id }))
  await sleep(30)

  // Concurrent assistant reply arrives while remoteStop() is awaiting!
  activeWatcher.options.onMessages([
    {
      id: 'concurrent-reply-during-stop',
      generating: true,
      revision: 'rev-concurrent-reply-1',
      cursor: '13',
      role: 'assistant',
      text: 'Partial reply arriving right before stop completes',
      createdAt: Date.now(),
      files: [],
    },
  ])
  await waitUntil(
    () => mod.messagesReadOnly(workerBot.id).some((m) => m.bot?.remoteId === 'concurrent-reply-during-stop'),
    'Concurrent assistant reply persisted while stop is in flight',
  )

  mockWorkerState.holdStopGate = null
  releaseStop()
  const stopResult = await stopPromise
  assert.equal(stopResult.stopped, true)

  const afterStopMsgs = mod.messagesReadOnly(workerBot.id)
  const preservedReply = afterStopMsgs.find((m) => m.bot?.remoteId === 'concurrent-reply-during-stop')
  assert.ok(preservedReply, 'CAT6-05 bot.stop must preserve concurrent incoming assistant reply')
  assert.equal(Boolean(preservedReply.bot?.generating), false, 'bot.stop cleared generating flag on preserved reply')

  // CAT6-05(2): Stale watch failure/onLost after watch replacement must NOT close the newer active watch!
  let failWatch1Setup
  let watchSetupAttempt = 0
  const raceTransport = {
    ...testTransport,
    id: 'seat10-watch-race-transport',
    directory: async () => [
      {
        nativeId: 'seat10-race-bot',
        messagingId: 'seat10-race-bot',
        name: 'Seat 10 Watch Race Bot',
        kind: 'private',
        url: 'https://grok.com/?agent=seat10-race-bot',
      },
    ],
    watch: async (_binding, options) => {
      watchSetupAttempt += 1
      if (watchSetupAttempt === 1) {
        await new Promise((_, reject) => {
          failWatch1Setup = () => reject(new Error('Delayed watch #1 setup failure'))
        })
      }
      const record = { options, closed: false }
      mockWorkerState.watchListeners.set('seat10-race-bot', record)
      return Object.assign(
        () => {
          record.closed = true
        },
        { ready: Promise.resolve(), wake: () => {} },
      )
    },
  }
  mod.unregisterBotTransport(testTransport.id)
  mod.registerBotTransport(raceTransport)
  await runAsOperator(() => mod.botRequest('bot.sync', {}))
  const raceBot = (await runAsOperator(() => mod.botRequest('bot.list', {}))).find(
    (b) => b.bot.nativeId === 'seat10-race-bot',
  )
  assert.ok(raceBot, 'Watch race bot synced')
  await waitUntil(() => typeof failWatch1Setup === 'function', 'Watch #1 setup in flight')
  // Delete & restore bot while Watch #1 setup is still pending, then start Watch #2, then reject Watch #1!
  await runAsOperator(() => mod.botRequest('bot.delete', { id: raceBot.id }))
  await runAsOperator(() => mod.botRequest('bot.restore', { id: raceBot.id }))
  await runAsOperator(() => mod.botRequest('bot.refresh', { id: raceBot.id }))
  await waitUntil(() => mockWorkerState.watchListeners.has('seat10-race-bot'), 'Watch #2 active')
  const watch2Record = mockWorkerState.watchListeners.get('seat10-race-bot')
  failWatch1Setup()
  await sleep(60)
  assert.equal(watch2Record.closed, false, 'CAT6-05 stale Watch #1 onLost must NOT close active Watch #2')
  mod.unregisterBotTransport(raceTransport.id)
  pass('CAT6-05: bot.stop preserves concurrent replies and connect() guards watches against stale onLost race')

  // ===========================================================================
  // 3. CAT1-13: chrome-transport.ts & client.ts recover from transient poll errors
  // ===========================================================================
  const rt = await mod.ensureBotRuntime()
  const extWsUrl = `ws://127.0.0.1:${rt.boundExtPort}/ext-ws`
  let chromeHistoryCalls = 0
  const mockExtClient = new WebSocket(extWsUrl, {
    headers: { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  })
  let resolveExtAck
  const mockExtAcked = new Promise((resolve, reject) => {
    resolveExtAck = resolve
    mockExtClient.once('error', reject)
  })
  mockExtClient.on('message', (raw) => {
    const msg = JSON.parse(String(raw))
    if (msg?.type === 'challenge') {
      const clientNonce = randomUUID().replace(/-/g, '')
      const authProof = createHmac('sha256', rt.extBridge.pairingToken)
        .update(`client:${msg.serverNonce}:${clientNonce}`, 'utf8')
        .digest('hex')
      mockExtClient.send(
        JSON.stringify({
          type: 'hello',
          client: "aexus-chats-chrome-extension",
          version: '1.2.81',
          protocolVersion: 1,
          implementation: 76,
          capabilities: ["responseWatch","responsePush","reuseBotTab","copilotConversation","cookieExport"],
          clientNonce,
          authProof,
        }),
      )
      return
    }
    if (msg?.type === 'helloAck') {
      resolveExtAck()
      return
    }
    if (!Number.isSafeInteger(msg?.id)) return
    if (msg.method === 'botPage' && msg.params?.operation === 'history') {
      chromeHistoryCalls += 1
      if (chromeHistoryCalls === 1) {
        mockExtClient.send(
          JSON.stringify({
            id: msg.id,
            protocolVersion: 1,
            ok: false,
            error: { code: 'CHROME_RELAY_OPERATION_FAILED', message: 'Transient tab busy error' },
          }),
        )
        return
      }
      mockExtClient.send(
        JSON.stringify({
          id: msg.id,
          protocolVersion: 1,
          ok: true,
          result: {
            generating: false,
            rows: [
              {
                id: 'chrome-recovered-msg-1',
                role: 'assistant',
                text: 'Recovered after transient Chrome poll error!',
                createdAt: Date.now(),
                files: [],
              },
            ],
          },
        }),
      )
      return
    }
    mockExtClient.send(JSON.stringify({ id: msg.id, protocolVersion: 1, ok: true, result: { ok: true } }))
  })

  await mockExtAcked
  await waitUntil(() => rt.extBridge.connected, 'Mock Chrome extension connected to ExtensionBridgeServer')

  const chromeBinding = {
    provider: 'dots',
    remoteId: 'browser_chrome_test',
    browserUrl: 'https://chatgpt.com/dots/c/test-room-1',
    browserLinkConfirmed: true,
    kind: 'private',
    role: 'worker',
    transport: 'chrome_extension',
  }
  const chromeTrackedAbort = createTrackedAbortController()
  const chromeErrors = []
  const chromeMessages = []
  const stopChromeWatch = await mod.chromeBotTransport.watch(chromeBinding, {
    signal: chromeTrackedAbort.signal,
    onError: (err) => chromeErrors.push(err),
    onMessages: (msgs) => chromeMessages.push(...msgs),
  })
  stopChromeWatch.wake('sent-1')
  await waitUntil(() => chromeErrors.length >= 1, 'First Chrome poll transient error observed')
  // Trigger wake to accelerate post-error poll verification instead of waiting 5s wall-clock
  await sleep(60)
  stopChromeWatch.wake('sent-1')
  await waitUntil(
    () => chromeMessages.some((m) => m.id === 'chrome-recovered-msg-1'),
    'CAT1-13 ChromeBotTransport recovers and delivers messages after transient error',
  )
  stopChromeWatch()
  assert.equal(chromeTrackedAbort.getActiveListenerCount(), 0, 'Chrome watch cleans up AbortSignal listener')
  mockExtClient.close()
  pass('CAT1-13: ChromeBotTransport recovers from transient botPage poll errors without stopping permanently')

  // ===========================================================================
  // 4. CAT6-04 (Dot per-bot viewKey) & CAT6-03 (ElectronNativeWebHost single-flight ensureView)
  // ===========================================================================
  const ensuredViewKeys = []
  const dotMockServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/api/auth/session') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          accessToken: 'dot-mock-session-jwt',
          user: { id: 'dot-user-1', email: 'dot@example.com' },
        }),
      )
      return
    }
    if (u.pathname === '/backend-api/celsius/ws/user') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ websocket_url: 'wss://chatgpt.com/ws/mock' }))
      return
    }
    if (u.pathname.includes('/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ messages: [] }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => dotMockServer.listen(0, '127.0.0.1', resolve))
  serversToClose.push(dotMockServer)
  const dotPort = dotMockServer.address().port

  const mockNativeHost = {
    isAvailable: () => true,
    getPartitionName: () => 'persist:chats-chatgpt',
    ensureView: async (key, providerId, url) => {
      ensuredViewKeys.push(key)
      return { key, providerId, url: url || '', partition: 'persist:chats-chatgpt', attached: false, createdAt: '' }
    },
    destroyView: async () => {},
    executeInView: async () => null,
    fetchInSession: async (_providerId, url) => {
      const r = await fetch(url)
      return {
        ok: r.ok,
        status: r.status,
        statusText: r.statusText,
        url,
        headers: {},
        bodyText: await r.text(),
      }
    },
    fetchBinaryInSession: async () => ({ ok: true, status: 200, headers: {}, data: new Uint8Array() }),
    streamFetchInSession: async () => ({ ok: true, status: 200, statusText: 'OK', url: '', headers: {} }),
    openWebSocketInView: async (_key, _url, _opts, callbacks) => {
      setTimeout(() => callbacks.onOpen?.(), 10)
      return {
        id: randomUUID(),
        send: async () => {},
        close: async () => {},
      }
    },
    installNetworkTap: async () => () => {},
    getCookies: async () => [],
    importCookies: async () => ({ imported: 0, skipped: 0, failed: 0 }),
    getAuthStatus: async (providerId) => ({
      providerId,
      authenticated: true,
      state: 'ready',
      checkedAt: new Date().toISOString(),
    }),
    attachView: async (opts) => ({ key: opts.key, target: opts.target, id: opts.id, visible: false }),
    setBounds: async () => null,
    detachView: async () => ({ detached: false }),
    navigateView: async (key, url) => ({ key, url }),
    getActiveViewState: () => null,
    openAuthWindow: async (providerId, url) => ({ opened: false, providerId, url: url || '' }),
    dispose: () => {},
  }

  mod.setNativeWebHost(mockNativeHost)
  const dotTransport = new mod.DotNativeTransport({
    origin: `http://127.0.0.1:${dotPort}`,
  })
  const dotAbortA = createTrackedAbortController()
  const dotAbortB = createTrackedAbortController()
  const stopDotA = await dotTransport.watch(
    { provider: 'dots', remoteId: 'room-alpha', nativeId: 'room-alpha', kind: 'private', role: 'worker' },
    { signal: dotAbortA.signal },
  )
  const stopDotB = await dotTransport.watch(
    { provider: 'dots', remoteId: 'room-beta', nativeId: 'room-beta', kind: 'private', role: 'worker' },
    { signal: dotAbortB.signal },
  )
  await Promise.all([stopDotA.ready, stopDotB.ready])
  assert.ok(ensuredViewKeys.includes('bot:dots:room-alpha'), 'Dot Bot A uses bot:dots:room-alpha viewKey')
  assert.ok(ensuredViewKeys.includes('bot:dots:room-beta'), 'Dot Bot B uses bot:dots:room-beta viewKey')
  assert.ok(!ensuredViewKeys.includes('bot:dots'), 'Global hardcoded bot:dots viewKey is never used')
  stopDotA()
  stopDotB()
  assert.equal(dotAbortA.getActiveListenerCount(), 0, 'Dot watch A removes AbortSignal listener')
  assert.equal(dotAbortB.getActiveListenerCount(), 0, 'Dot watch B removes AbortSignal listener')
  mod.setNativeWebHost(null)
  pass('CAT6-04: DotNativeTransport isolates per-bot viewKey and cleans up AbortSignal listeners')

  // Hidden Electron subprocess test for ElectronNativeWebHost concurrent ensureView + installNetworkTap + executeInSubframes
  const ehServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/subframe') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><body><span id="sub-marker">subframe-ok</span></body></html>')
      return
    }
    if (u.pathname === '/chat-dom') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body>
        <form>
          <textarea id="prompt-textarea" placeholder="Ask anything"></textarea>
          <button data-testid="send-button">Send</button>
        </form>
        <article data-message-author-role="assistant"><p>Hello from assistant</p></article>
      </body></html>`)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      `<!doctype html><html><body><h1>Seat 10 Host Page</h1><iframe src="/subframe"></iframe></body></html>`,
    )
  })
  await new Promise((resolve) => ehServer.listen(0, '127.0.0.1', resolve))
  serversToClose.push(ehServer)
  const ehBaseUrl = `http://127.0.0.1:${ehServer.address().port}`

  const ehScriptTs = path.join(tempHome, 'eh-runner.ts')
  const ehScriptCjs = path.join(tempHome, 'eh-runner.cjs')
  fs.writeFileSync(
    ehScriptTs,
    `
import assert from 'node:assert/strict'
import path from 'node:path'
import { app, BrowserWindow, webContents } from 'electron'
import { ElectronNativeWebHost } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host.ts'))}

app.setPath('userData', path.join(process.env.AEXUS_BOT_HOME!, 'electron-eh'))
app.dock?.hide?.()

app.whenReady().then(async () => {
  const mainWin = new BrowserWindow({ width: 900, height: 700, show: false, webPreferences: { sandbox: true } })
  assert.equal(mainWin.isVisible(), false)
  const host = new ElectronNativeWebHost({
    getMainWindow: () => mainWin,
    isHiddenMode: () => true,
  })
  try {
    const beforeCount = webContents.getAllWebContents().length
    const targetUrl = process.env.SEAT10_EH_URL! + '/main'
    // Fire 5 concurrent ensureView calls for the exact same key!
    const handles = await Promise.all(
      Array.from({ length: 5 }, () => host.ensureView('web:concurrent-test', 'chatgpt', targetUrl)),
    )
    assert.equal(handles.length, 5)
    // Only ONE top-level WebContentsView (+ its 1 iframe webContents if separate, never 5 views!)
    const internalViewsMap = (host as any).views as Map<string, any>
    assert.equal(internalViewsMap.size, 1, 'ensureView single-flight must store exactly 1 ManagedView')
    const afterTopViews = webContents.getAllWebContents().filter((wc) => wc.getType() !== 'remote' && !wc.hostWebContents)
    assert.equal(
      afterTopViews.length - beforeCount,
      1,
      'Concurrent ensureView(key) must spawn strictly 1 WebContentsView',
    )

    // Verify executeInSubframes returns subframe result and clears timeout cleanly
    const subResults = await host.executeInSubframes<string>(
      'web:concurrent-test',
      { urlIncludes: '/subframe' },
      'document.getElementById("sub-marker")?.textContent || ""',
    )
    assert.equal(subResults.length, 1)
    assert.equal(subResults[0].result, 'subframe-ok')

    // Verify concurrent installNetworkTap + dispose serialization
    const [dispose1, dispose2] = await Promise.all([
      host.installNetworkTap('web:concurrent-test', { urlPatterns: ['*'] }, () => {}),
      host.installNetworkTap('web:concurrent-test', { urlPatterns: ['*'] }, () => {}),
    ])
    const managed = internalViewsMap.get('web:concurrent-test')
    assert.equal(managed.taps.size, 2)
    dispose1()
    await managed.tapQueue
    assert.equal(managed.networkEnabled, true, 'Network remains enabled while tap 2 is active')
    dispose2()
    await managed.tapQueue
    assert.equal(managed.networkEnabled, false, 'Network disabled cleanly once last tap disposes')

    // 5. CAT6-06 & CAT5-03: Verify dom-to-markdown.js (aexusRelayDom) + content.js debugTab in real hidden Chromium
    const fsMod = require('node:fs')
    const domMdSrc = fsMod.readFileSync(${JSON.stringify(path.join(root, 'resources/chrome-extension/dom-to-markdown.js'))}, 'utf8')
    const contentSrc = fsMod.readFileSync(${JSON.stringify(path.join(root, 'resources/chrome-extension/content.js'))}, 'utf8')
    await host.ensureView('web:content-debug-test', 'chatgpt', process.env.SEAT10_EH_URL! + '/chat-dom')
    const debugResults = await host.executeChatDom<any>(
      'web:content-debug-test',
      \`(async () => {
        globalThis.__AEXUS_EMBEDDED_CHATS__ = true;
        \${domMdSrc}
        \${contentSrc}
        const call = (msg) => new Promise((resolve) => globalThis.__AEXUS_CHATS_CONTENT_LISTENER__(msg, null, resolve));
        await globalThis.aexusRelayDom.injectPromptValue(document.querySelector('#prompt-textarea'), 'Shared helper prompt');
        return {
          hasRelayDom: Boolean(globalThis.aexusRelayDom?.injectPromptValue),
          injectedVal: globalThis.aexusRelayDom.readInputText(document.querySelector('#prompt-textarea')),
          noParams: await call({ op: 'debugTab' }),
          nullParams: await call({ op: 'debugTab', params: null }),
          nullAdapter: await call({ op: 'debugTab', params: { adapter: null } }),
          primitiveAdapter: await call({ op: 'debugTab', params: { adapter: 'invalid' } }),
          validAdapter: await call({
            op: 'debugTab',
            params: {
              adapter: {
                inputSelectors: ['#prompt-textarea'],
                sendSelectors: ['[data-testid="send-button"]'],
                responseSelectors: ['[data-message-author-role="assistant"]'],
                stopSelectors: ['button'],
              },
            },
          }),
        };
      })()\`,
    )
    assert.equal(debugResults.hasRelayDom, true)
    assert.equal(debugResults.injectedVal, 'Shared helper prompt')
    for (const k of ['noParams', 'nullParams', 'nullAdapter', 'primitiveAdapter', 'validAdapter']) {
      assert.equal(debugResults[k].ok, true, \`debugTab \${k} failed: \${debugResults[k].error}\`)
      assert.ok(debugResults[k].data?.snap, \`debugTab \${k} returned snap\`)
    }
    assert.equal(debugResults.validAdapter.data.snap.count, 1)
    assert.ok(debugResults.validAdapter.data.snap.lastText.includes('Hello from assistant'))

    // Also test standalone content.js WITHOUT dom-to-markdown.js
    await host.ensureView('web:content-standalone-test', 'grok', process.env.SEAT10_EH_URL! + '/chat-dom')
    const standaloneRes = await host.executeChatDom<any>(
      'web:content-standalone-test',
      \`(async () => {
        globalThis.__AEXUS_EMBEDDED_CHATS__ = true;
        \${contentSrc}
        return await new Promise((resolve) =>
          globalThis.__AEXUS_CHATS_CONTENT_LISTENER__({ op: 'debugTab', params: null }, null, resolve)
        );
      })()\`,
    )
    assert.equal(standaloneRes.ok, true, \`Standalone debugTab failed: \${standaloneRes.error}\`)

    for (const w of BrowserWindow.getAllWindows()) {
      assert.equal(w.isVisible(), false, 'Hidden mode must never show a window')
    }
    host.dispose()
    mainWin.destroy()
    console.log('SEAT10_ELECTRON_HOST_OK')
    console.log('SEAT10_CONTENT_DEBUGTAB_OK')
    app.exit(0)
  } catch (err) {
    console.error(err)
    host.dispose()
    mainWin.destroy()
    app.exit(1)
  }
})
`,
  )

  await esbuild({
    entryPoints: [ehScriptTs],
    outfile: ehScriptCjs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['electron'],
  })

  const ehResult = await new Promise((resolve, reject) => {
    const child = spawn(electronPath, [ehScriptCjs], {
      env: {
        ...process.env,
        AEXUS_BOT_HOME: tempHome,
        AEXUS_BOT_HIDDEN: '1',
        AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW: '1',
        SEAT10_EH_URL: ehBaseUrl,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += String(d)))
    child.stderr.on('data', (d) => (stderr += String(d)))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
  assert.equal(
    ehResult.code,
    0,
    `ElectronNativeWebHost test failed (code=${ehResult.code}):\n${ehResult.stdout}\n${ehResult.stderr}`,
  )
  assert.ok(ehResult.stdout.includes('SEAT10_ELECTRON_HOST_OK'))
  pass('CAT6-03: ElectronNativeWebHost concurrent ensureView single-flight, executeInSubframes, and serialized installNetworkTap (hidden window)')
  assert.ok(ehResult.stdout.includes('SEAT10_CONTENT_DEBUGTAB_OK'))
  pass('CAT6-06 & CAT5-03: content.js debugTab handles missing/null/malformed params.adapter & shared aexusRelayDom in real Chromium')

  console.log(`\nALL SEAT 10 REGRESSION TESTS PASSED (${passed} checks)`)
} finally {
  await mod.stopBotWorkers?.().catch(() => {})
  await mod.stopBotRuntime?.().catch(() => {})

  for (const s of serversToClose) {
    s.closeAllConnections?.()
    await new Promise((resolve) => s.close(resolve))
  }
  fs.rmSync(tempHome, { recursive: true, force: true })
}
