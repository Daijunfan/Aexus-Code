import assert from 'node:assert/strict'
import crypto, { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'
import WebSocket from 'ws'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')

const tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat19-home-')))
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

async function waitUntil(predicate, label, timeoutMs = 8_000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(stepMs)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

const bundleEntry = path.join(tempHome, 'seat19-entry.ts')
const bundleOut = path.join(tempHome, 'seat19-bundle.cjs')
fs.writeFileSync(
  bundleEntry,
  `
export * from ${JSON.stringify(path.join(root, 'src/shared/core-paths.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/chat-group-store.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/native-host.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/relay-protocol.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/bot-runtime.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/client.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-management.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-workers-watches.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-workers-messaging.ts'))}
export * from ${JSON.stringify(path.join(root, 'src/main/bot-workers.ts'))}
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

const openSockets = []

try {
  const runAsOperator = (fn) => mod.withCaller(mod.operatorContext(), fn)
  const runAsEmployee = (employeeId, fn) =>
    mod.withCaller(
      {
        requestId: 'req_' + randomUUID(),
        principal: { kind: 'agent', employeeId },
        authenticated: true,
      },
      fn,
    )

  // ===========================================================================
  // 1. Static Ownership, LOC Maintainability (<800 LOC), & Zero readStore() Check
  // ===========================================================================
  const seat19MainFiles = [
    'src/main/bot-management.ts',
    'src/main/bot-workers.ts',
    'src/main/bot-workers-watches.ts',
    'src/main/bot-workers-messaging.ts',
    'src/main/bot-bridge/bot-runtime.ts',
    'src/main/bot-bridge/catalog.ts',
    'src/main/bot-bridge/client.ts',
    'src/main/bot-bridge/composer-cache.ts',
    'src/main/bot-bridge/native-host.ts',
    'src/main/bot-bridge/provider-send.ts',
    'src/main/bot-bridge/proxy-env.ts',
    'src/main/bot-bridge/relay-protocol.ts',
    'src/main/bot-bridge/skills.ts',
    'src/main/bot-bridge/transport.ts',
    'src/main/bot-bridge/watch-loop.ts',
  ]
  for (const rel of seat19MainFiles) {
    const abs = path.join(root, rel)
    const src = fs.readFileSync(abs, 'utf8')
    const lineCount = src.split('\n').length
    assert.ok(
      lineCount <= 800,
      `R2-CLN-19: ${rel} must stay <= 800 LOC (actual: ${lineCount} LOC)`,
    )
    assert.doesNotMatch(
      src,
      /\breadStore\s*\(/,
      `R2-PRF-01: ${rel} must not invoke mutable readStore()`,
    )
  }
  const botWorkersSrc = fs.readFileSync(path.join(root, 'src/main/bot-workers.ts'), 'utf8')
  assert.match(botWorkersSrc, /\breadStoreReadOnly\s*\(/)
  const watchesSrc = fs.readFileSync(path.join(root, 'src/main/bot-workers-watches.ts'), 'utf8')
  assert.doesNotMatch(
    watchesSrc,
    /from\s+['"]\.\/bot-workers(?:-messaging)?['"]/,
    'bot-workers-watches.ts must have 0 circular imports back to bot-workers.ts',
  )
  pass('R2-CLN-19 & R2-PRF-01 static checks: all Seat 19 modules <= 800 LOC, 0 readStore() calls, 0 circular imports')

  // ===========================================================================
  // 2. INTERFACE_CONTRACTS §8: native-host.ts Frozen Contract
  // ===========================================================================
  assert.equal(typeof mod.isUsingIsolatedTestHome, 'function')
  assert.equal(mod.isUsingIsolatedTestHome(), true)

  const prevHome = process.env.AEXUS_BOT_HOME
  const prevDisableCreds = process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS
  try {
    delete process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS
    process.env.AEXUS_BOT_HOME = mod.DEFAULT_APP_HOME
    assert.equal(
      mod.isUsingIsolatedTestHome(),
      false,
      'Default production home without disable flag must return false',
    )
    process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'
    assert.equal(
      mod.isUsingIsolatedTestHome(),
      true,
      'AEXUS_BOT_DISABLE_LOCAL_APP_CREDS=1 must force isolated test home true',
    )
  } finally {
    process.env.AEXUS_BOT_HOME = prevHome
    process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = prevDisableCreds
  }

  assert.equal(mod.validateNativeUrl('https://chatgpt.com/dots/home', 'dots').ok, true)
  assert.equal(mod.validateNativeUrl('http://evil.example.com/', 'dots').ok, false)
  assert.equal(mod.validateNativeUrl('javascript:alert(1)', 'dots').ok, false)
  pass('INTERFACE_CONTRACTS §8: native-host.ts preserves isUsingIsolatedTestHome() and validateNativeUrl()')

  // ===========================================================================
  // 3. MEDIUM-02: Bounded native-bot-mutations.json Ledger Pruning
  // ===========================================================================
  assert.equal(mod.MUTATION_TERMINAL_TTL_MS, 7 * 24 * 60 * 60 * 1000)
  assert.equal(mod.MAX_MUTATION_RECORDS, 500)
  assert.equal(mod.EMERGENCY_MAX_MUTATION_RECORDS, 2000)

  const now = Date.now()
  const DAY_MS = 24 * 60 * 60 * 1000
  const mutationFile = path.join(tempHome, 'native-bot-mutations.json')
  const seededRecords = {}

  // 200 expired (>7d old or legacy timestamp-less) terminal entries (`complete` & `rejected`)
  for (let i = 0; i < 200; i++) {
    const key = `expired_term_${String(i).padStart(3, '0')}`
    seededRecords[key] =
      i < 20
        ? {
            fingerprint: `fp_legacy_${i}`,
            state: i % 2 === 0 ? 'complete' : 'rejected',
            result: { legacy: i },
          }
        : {
            fingerprint: `fp_exp_${i}`,
            state: i % 2 === 0 ? 'complete' : 'rejected',
            createdAt: now - 10 * DAY_MS - i * 1000,
            updatedAt: now - 8 * DAY_MS - i * 1000,
            result: { expired: i },
          }
  }

  // 530 recent (<7d old) terminal entries (`complete` & `rejected`) so total terminal = 730 (> 600)
  for (let i = 0; i < 530; i++) {
    const key = `recent_term_${String(i).padStart(3, '0')}`
    // i=0 is oldest recent (2 days ago), i=529 is newest recent (10s ago)
    const ts = now - 2 * DAY_MS + i * 3_000
    seededRecords[key] = {
      fingerprint: `fp_recent_${i}`,
      state: i % 3 === 0 ? 'rejected' : 'complete',
      createdAt: ts - 500,
      updatedAt: ts,
      result: { idx: i },
    }
  }

  // 12 unresolved `uncertain` entries (including 6 older than 7 days — MUST NOT be evicted!)
  for (let i = 0; i < 12; i++) {
    const key = `active_uncertain_${String(i).padStart(2, '0')}`
    const ts = i < 6 ? now - 14 * DAY_MS : now - 3_600_000
    seededRecords[key] = {
      fingerprint: `fp_uncertain_${i}`,
      state: 'uncertain',
      createdAt: ts,
      updatedAt: ts,
    }
  }

  // 2 active `dispatching` entries — MUST NOT be evicted!
  for (let i = 0; i < 2; i++) {
    seededRecords[`active_dispatching_${i}`] = {
      fingerprint: `fp_disp_${i}`,
      state: 'dispatching',
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
    }
  }

  fs.writeFileSync(mutationFile, JSON.stringify(seededRecords, null, 2) + '\n', 'utf8')
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(mutationFile, 'utf8'))).length, 744)

  const nativeItems = new Map([
    [
      'grok-seed-1',
      {
        nativeId: 'grok-seed-1',
        messagingId: 'grok-seed-1',
        name: 'Grok Seed 1',
        kind: 'private',
        url: 'https://grok.com/?agent=grok-seed-1',
        description: 'Seed bot',
      },
    ],
  ])
  let createCalls = 0
  let simulateLostCreateOnce = false

  const mgmtTransport = {
    id: 'seat19-mgmt-native',
    supports: (p) => p === 'grok',
    isReady: () => true,
    directory: async () => [...nativeItems.values()],
    surface: async () => {},
    history: async () => [],
    send: async (_b, _t, reqId) => ({ id: `sent-${reqId}`, accepted: true }),
    stop: async () => ({ stopped: true }),
    upload: async () => '/upload/mock',
    readAttachment: async () => ({ bytes: Buffer.from('x'), mimeType: 'text/plain', name: 'x.txt' }),
    composerOptions: async () => [],
    watch: async () => Object.assign(() => {}, { ready: Promise.resolve(), wake: () => {} }),
    create: async (_platform, input) => {
      createCalls += 1
      const created = {
        nativeId: input.requestId,
        messagingId: input.requestId,
        name: input.name,
        description: input.description,
        kind: input.kind,
        members: input.members,
        url: `https://grok.com/?agent=${input.requestId}`,
      }
      nativeItems.set(created.nativeId, created)
      if (simulateLostCreateOnce) {
        simulateLostCreateOnce = false
        throw new Error('Simulated network drop after remote bot creation')
      }
      return created
    },
    delete: async (binding) => {
      nativeItems.delete(binding.nativeId || binding.remoteId)
    },
  }

  mod.registerBotTransport(mgmtTransport)

  const reqId1 = randomUUID()
  const createdProfile = await runAsOperator(() =>
    mod.botRequest('bot.native-create', {
      provider: 'grok',
      name: 'Seat 19 Pruned Bot',
      description: 'Verifies ledger pruning',
      clientRequestId: reqId1,
    }),
  )
  assert.equal(createdProfile.nativeId, reqId1)
  assert.equal(createCalls, 1)

  // Replay with same clientRequestId & args must hit durable cache without calling transport.create again
  const replayedProfile = await runAsOperator(() =>
    mod.botRequest('bot.native-create', {
      provider: 'grok',
      name: 'Seat 19 Pruned Bot',
      description: 'Verifies ledger pruning',
      clientRequestId: reqId1,
    }),
  )
  assert.equal(replayedProfile.nativeId, reqId1)
  assert.equal(createCalls, 1, 'Idempotent replay must return durable result without re-executing create')

  const prunedDisk = JSON.parse(fs.readFileSync(mutationFile, 'utf8'))
  const prunedKeys = Object.keys(prunedDisk)
  assert.ok(
    prunedKeys.length <= mod.MAX_MUTATION_RECORDS,
    `Ledger must be pruned to <= 500 entries (actual: ${prunedKeys.length})`,
  )
  assert.equal(prunedKeys.length, 500, 'Exact 500 newest/active entries retained')

  // Every expired >7d terminal entry must be gone
  assert.equal(
    prunedKeys.filter((k) => k.startsWith('expired_term_')).length,
    0,
    'All >7d and timestamp-less terminal entries must be pruned',
  )
  // All 12 unresolved `uncertain` entries (including >7d old!) and 2 `dispatching` entries must be preserved
  for (let i = 0; i < 12; i++) {
    const k = `active_uncertain_${String(i).padStart(2, '0')}`
    assert.equal(prunedDisk[k]?.state, 'uncertain', `Unresolved uncertain record ${k} must be preserved`)
  }
  for (let i = 0; i < 2; i++) {
    assert.equal(prunedDisk[`active_dispatching_${i}`]?.state, 'dispatching')
  }
  // Oldest recent terminal entries (e.g. recent_term_000..044) evicted while newest (recent_term_529) retained
  assert.equal(prunedDisk.recent_term_000, undefined, 'Oldest recent terminal entries evicted first')
  assert.equal(prunedDisk.recent_term_529?.state, 'complete', 'Newest recent terminal entries retained')

  // Verify newly written entry has createdAt & updatedAt stamped
  const newEntryValues = Object.entries(prunedDisk).find(
    ([k, v]) => !k.startsWith('recent_term_') && !k.startsWith('active_') && v.state === 'complete',
  )
  assert.ok(newEntryValues, 'Newly completed mutation persisted')
  assert.equal(typeof newEntryValues[1].createdAt, 'number')
  assert.equal(typeof newEntryValues[1].updatedAt, 'number')

  // Test lost response -> uncertain -> previousMutation reconciliation + pruning
  simulateLostCreateOnce = true
  const lostReqId = randomUUID()
  await assert.rejects(
    () =>
      runAsOperator(() =>
        mod.botRequest('bot.native-create', {
          provider: 'grok',
          name: 'Lost Response Grok Bot',
          clientRequestId: lostReqId,
        }),
      ),
    (err) => err.code === 'NATIVE_BOT_UNCERTAIN',
  )
  const reconciled = await runAsOperator(() =>
    mod.botRequest('bot.native-create', {
      provider: 'grok',
      name: 'Lost Response Grok Bot',
      clientRequestId: lostReqId,
    }),
  )
  assert.equal(reconciled.nativeId, lostReqId)
  assert.ok(Object.keys(JSON.parse(fs.readFileSync(mutationFile, 'utf8'))).length <= 500)

  // Test emergency cap (2,000) trims oldest `uncertain` records without touching `dispatching`
  const emergencyMap = {}
  for (let i = 0; i < 2020; i++) {
    emergencyMap[`unc_${String(i).padStart(4, '0')}`] = {
      fingerprint: `fp_u_${i}`,
      state: 'uncertain',
      createdAt: now - 100_000 + i * 10,
      updatedAt: now - 100_000 + i * 10,
    }
  }
  for (let i = 0; i < 3; i++) {
    emergencyMap[`disp_${i}`] = {
      fingerprint: `fp_d_${i}`,
      state: 'dispatching',
      createdAt: now - 200_000,
      updatedAt: now - 200_000,
    }
  }
  mod.pruneMutationRecords(emergencyMap, now)
  assert.equal(Object.keys(emergencyMap).length, 2000)
  assert.equal(emergencyMap.unc_0000, undefined, 'Oldest uncertain trimmed above emergency cap 2000')
  assert.equal(emergencyMap.unc_2019?.state, 'uncertain', 'Newest uncertain kept')
  assert.equal(emergencyMap.disp_0?.state, 'dispatching', 'Active dispatching never evicted')
  pass('MEDIUM-02: native-bot-mutations.json prunes >7d terminal entries, caps <= 500, preserves uncertain/dispatching, and enforces 2000 emergency cap')

  // ===========================================================================
  // 4. R2-PRF-01 & R2-CLN-19: bot.access readStoreReadOnly() + Watch Lifecycle
  // ===========================================================================
  const baseStore = mod.readStore()
  mod.writeStore({
    ...baseStore,
    sessions: [
      {
        id: 'emp-alpha',
        title: 'Alpha Analyst',
        engine: 'codex',
        kind: 'worker',
        cwd: path.join(tempHome, 'ws-alpha'),
        group: 'Research',
        managementRole: 'employee',
        permissionMode: 'default',
        createdAt: now,
      },
      {
        id: 'emp-mgr',
        title: 'Beta Manager',
        engine: 'codex',
        kind: 'worker',
        cwd: path.join(tempHome, 'ws-mgr'),
        group: 'Research',
        managementRole: 'manager',
        permissionMode: 'default',
        createdAt: now,
      },
      {
        id: 'sec-main',
        title: 'Chief Secretary',
        engine: 'codex',
        kind: 'worker',
        cwd: path.join(tempHome, 'ws-sec'),
        group: 'Executive',
        managementRole: 'secretary',
        permissionMode: 'default',
        createdAt: now,
      },
      {
        id: 'emp-deleting',
        title: 'Deleting Worker',
        engine: 'codex',
        kind: 'worker',
        cwd: path.join(tempHome, 'ws-del'),
        group: 'Research',
        managementRole: 'employee',
        permissionMode: 'default',
        deleting: true,
        createdAt: now,
      },
    ],
    groups: ['Research', 'Executive'],
  })

  const roSnapshot = mod.readStoreReadOnly()
  assert.equal(Object.isFrozen(roSnapshot), true, 'readStoreReadOnly() returns frozen zero-copy snapshot')

  // Watch lifecycle harness on mgmtTransport
  const watchState = {
    active: new Map(),
    failNextConnect: false,
    connectAttempts: 0,
  }
  mgmtTransport.watch = async (binding, options) => {
    watchState.connectAttempts += 1
    if (watchState.failNextConnect) {
      watchState.failNextConnect = false
      throw new Error('Transient watch connect failure')
    }
    const key = binding.nativeId || binding.remoteId
    const entry = { options, closed: false, wokenWith: [] }
    watchState.active.set(key, entry)
    return Object.assign(
      () => {
        entry.closed = true
      },
      {
        ready: Promise.resolve(),
        wake: (sentId) => entry.wokenWith.push(sentId),
      },
    )
  }

  mod.startBotWorkers()
  const syncRes = await runAsOperator(() => mod.botRequest('bot.sync', {}))
  const grokSync = syncRes.providers.find((p) => p.provider === 'grok')
  assert.equal(grokSync.connected, true)

  const listed = await runAsOperator(() => mod.botRequest('bot.list', {}))
  const seedBot = listed.find((b) => b.bot.nativeId === 'grok-seed-1')
  assert.ok(seedBot, 'Seed bot imported via bot.sync')
  await waitUntil(() => mod.watches.has(seedBot.id), 'Live watch registered in bot-workers-watches.watches')

  // Verify bot.access read-only query & update behavior
  const accessBefore = await runAsOperator(() => mod.botRequest('bot.access', { id: seedBot.id }))
  assert.equal(accessBefore.revision, 1)
  assert.deepEqual(accessBefore.employeeIds, [])
  assert.deepEqual(accessBefore.automaticRoles, ['secretary'])
  assert.deepEqual(
    accessBefore.employees.map((e) => e.id).sort(),
    ['emp-alpha', 'emp-mgr', 'sec-main'],
    'Deleting employees excluded from bot.access projection',
  )

  // Reject unknown or deleting employees
  await assert.rejects(
    () =>
      runAsOperator(() =>
        mod.botRequest('bot.access', {
          id: seedBot.id,
          employeeIds: ['emp-alpha', 'non-existent-emp'],
          expectedRevision: 1,
        }),
      ),
    /Choose existing employees/,
  )
  await assert.rejects(
    () =>
      runAsOperator(() =>
        mod.botRequest('bot.access', {
          id: seedBot.id,
          employeeIds: ['emp-deleting'],
          expectedRevision: 1,
        }),
      ),
    /Choose existing employees/,
  )

  // Grant access to emp-alpha + sec-main (Secretary must be stripped from persisted memberIds)
  const accessUpdated = await runAsOperator(() =>
    mod.botRequest('bot.access', {
      id: seedBot.id,
      employeeIds: ['emp-alpha', 'sec-main', 'emp-alpha'],
      expectedRevision: 1,
    }),
  )
  assert.equal(accessUpdated.revision, 2)
  assert.deepEqual(
    accessUpdated.employeeIds,
    ['emp-alpha'],
    'Deduplicated employeeIds and stripped secretary from explicit memberIds',
  )

  // Stale revision rejected
  await assert.rejects(
    () =>
      runAsOperator(() =>
        mod.botRequest('bot.access', {
          id: seedBot.id,
          employeeIds: ['emp-mgr'],
          expectedRevision: 1,
        }),
      ),
    /Bot access changed; reload before saving/,
  )

  // Granted employee & Secretary can read history/send; ungranted employee is rejected
  const alphaHist = await runAsEmployee('emp-alpha', () =>
    mod.botDirectRequest('direct.history', { employee: seedBot.id }),
  )
  assert.deepEqual(alphaHist.items, [])
  const secHist = await runAsEmployee('sec-main', () =>
    mod.botDirectRequest('direct.history', { employee: seedBot.id }),
  )
  assert.deepEqual(secHist.items, [])
  assert.throws(
    () => runAsEmployee('emp-mgr', () => mod.botDirectRequest('direct.history', { employee: seedBot.id })),
    /External Worker access required/,
  )
  pass('R2-PRF-01: bot.access uses single frozen readStoreReadOnly() snapshot and preserves secretary/employee ACL semantics')

  // Verify incoming message reconciliation, stream events, watch reconnect & disconnect across split modules
  const followedEvents = []
  const unfollow = runAsOperator(() => mod.followBot(seedBot.id, (ev) => followedEvents.push(ev)))

  const sendOut = await runAsEmployee('emp-alpha', () =>
    mod.sendBotMessage({
      employee: seedBot.id,
      text: 'Hello from split bot-workers-messaging!',
      clientMessageId: 'seat19-msg-1',
    }),
  )
  assert.equal(sendOut.status, 'accepted')

  const liveWatcher = watchState.active.get('grok-seed-1')
  assert.ok(liveWatcher, 'Active transport watcher bound')
  liveWatcher.options.onMessages([
    {
      id: 'assistant-reply-1',
      generating: false,
      revision: 'rev-a1',
      cursor: '101',
      role: 'assistant',
      text: 'Reconciled via bot-workers-watches.onIncomingBotMessage!',
      createdAt: Date.now(),
      files: [],
    },
  ])

  await waitUntil(
    () => mod.messagesReadOnly(seedBot.id).some((m) => m.bot?.remoteId === 'assistant-reply-1'),
    'Assistant reply persisted via bot-workers-watches.ts',
  )
  const replyState = mod.readBotReplyAfter(seedBot.id, sendOut.directMessageId)
  assert.equal(replyState?.status, 'done')
  assert.equal(replyState?.text, 'Reconciled via bot-workers-watches.onIncomingBotMessage!')
  assert.ok(followedEvents.some((e) => e.kind === 'message' && e.text.includes('Reconciled via')))
  assert.ok(followedEvents.some((e) => e.kind === 'done'))
  unfollow()

  // Test watch disconnect + reconnect timer scheduling & cleanup
  const attemptsBefore = watchState.connectAttempts
  watchState.failNextConnect = true
  mod.disconnect(seedBot.id)
  assert.equal(mod.watches.has(seedBot.id), false)
  assert.equal(liveWatcher.closed, true, 'disconnect() closes active watch cleanly')

  await mod.connect(seedBot.id)
  assert.equal(watchState.connectAttempts, attemptsBefore + 1)
  assert.equal(
    mod.watchRetryTimers.has(seedBot.id),
    true,
    'Failed connect schedules backoff timer in watchRetryTimers',
  )
  // Wait for 2s first retry backoff to reconnect automatically
  await waitUntil(() => mod.watches.has(seedBot.id), 'Watch reconnected via watchRetryTimers backoff', 5_000)
  assert.equal(mod.watchRetryTimers.has(seedBot.id), false, 'Retry timer cleared upon successful reconnect')
  pass('R2-CLN-19: bot-workers.ts + bot-workers-watches.ts + bot-workers-messaging.ts handle send, stream, reconciliation, and watch reconnect cleanly')

  // ===========================================================================
  // 5. R2-SEC-01: getExtensionPairingToken(), Relay Handshake & CHROME_RELAY_AUTH_REQUIRED
  // ===========================================================================
  mod.unregisterBotTransport(mgmtTransport.id)
  await mod.stopBotWorkers()
  await mod.stopBotRuntime()

  // Calling getExtensionPairingToken() before startBotRuntime()/ensureBotRuntime() must initialize
  // and return the exact same pairing token that ensureBotRuntime() subsequently listens with!
  const earlyToken = mod.getExtensionPairingToken()
  const rt = await mod.ensureBotRuntime()
  const activeToken = mod.getExtensionPairingToken()

  assert.ok(rt.boundExtPort > 0, 'ensureBotRuntime() bound loopback WS port after early getExtensionPairingToken()')
  if (typeof rt.extBridge.pairingToken === 'string') {
    assert.equal(earlyToken, rt.extBridge.pairingToken)
    assert.equal(activeToken, rt.extBridge.pairingToken)
    assert.ok(activeToken.length >= 32, 'Pairing token is >= 32 chars')
    const tokenFile = path.join(tempHome, 'chats-web', 'ext-bridge-token.json')
    assert.equal(fs.existsSync(tokenFile), true, 'ext-bridge-token.json persisted under chats-web')
    if (process.platform !== 'win32') {
      const mode = fs.statSync(tokenFile).mode & 0o777
      assert.equal(mode, 0o600, 'ext-bridge-token.json created with 0o600 permissions')
    }

    // Verify invalid authProof is rejected with 1008 and sets CHROME_RELAY_AUTH_REQUIRED
    const wsUrl = `ws://127.0.0.1:${rt.boundExtPort}/ext-ws`
    const badWs = new WebSocket(wsUrl, {
      headers: { origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    })
    openSockets.push(badWs)
    const badClose = await new Promise((resolve, reject) => {
      badWs.on('message', (raw) => {
        const msg = JSON.parse(String(raw))
        if (msg.type === 'challenge') {
          badWs.send(
            JSON.stringify({
              type: 'hello',
              client: mod.relayProtocol.client,
              version: '1.2.81',
              protocolVersion: mod.relayProtocol.version,
              implementation: mod.relayProtocol.implementation,
              capabilities: mod.relayProtocol.capabilities,
              clientNonce: '0123456789abcdef0123456789abcdef',
              authProof: '0'.repeat(64),
            }),
          )
        }
      })
      badWs.once('close', (code, reason) => resolve({ code, reason: String(reason) }))
      badWs.once('error', reject)
    })
    assert.equal(badClose.code, 1008)
    assert.equal(rt.extBridge.connected, false)

    // Verify syncBotChromeAuth surfaces CHROME_RELAY_AUTH_REQUIRED instead of generic blank disconnect
    mod.setNativeWebHost({
      isAvailable: () => true,
      getPartitionName: () => 'persist:chats-chatgpt',
      ensureView: async (key, providerId, url) => ({
        key,
        providerId,
        url: url || '',
        partition: 'persist:chats-chatgpt',
        attached: false,
        createdAt: '',
      }),
      destroyView: async () => {},
      executeInView: async () => null,
      fetchInSession: async () => ({ ok: false, status: 401, statusText: 'Unauthorized', url: '', headers: {}, bodyText: '' }),
      fetchBinaryInSession: async () => ({ ok: false, status: 401, headers: {}, data: new Uint8Array() }),
      streamFetchInSession: async () => ({ ok: false, status: 401, statusText: 'Unauthorized', url: '', headers: {} }),
      openWebSocketInView: async () => ({ id: 'ws', send: async () => {}, close: async () => {} }),
      installNetworkTap: async () => () => {},
      getCookies: async () => [],
      importCookies: async () => ({ imported: 0, skipped: 0, failed: 0 }),
      getAuthStatus: async (providerId) => ({
        providerId,
        authenticated: false,
        state: 'login_required',
        checkedAt: new Date().toISOString(),
      }),
      attachView: async (opts) => ({ key: opts.key, target: opts.target, id: opts.id, visible: false }),
      setBounds: async () => null,
      detachView: async () => ({ detached: false }),
      navigateView: async (key, url) => ({ key, url }),
      getActiveViewState: () => null,
      openAuthWindow: async (providerId, url) => ({ opened: false, providerId, url: url || '' }),
      dispose: () => {},
    })
    try {
      const authSyncFailed = await mod.syncBotChromeAuth('dots', { force: true })
      assert.equal(authSyncFailed.ok, false)
      assert.equal(authSyncFailed.errorCode, mod.CHROME_RELAY_AUTH_REQUIRED)
      assert.ok(authSyncFailed.error, 'Surfaces auth error detail on syncBotChromeAuth')
    } finally {
      mod.setNativeWebHost(null)
    }

    // Verify valid mutual HMAC challenge -> hello -> helloAck handshake succeeds using getExtensionPairingToken()
    const goodWs = new WebSocket(wsUrl, {
      headers: { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    })
    openSockets.push(goodWs)
    const clientNonce = crypto.randomBytes(16).toString('hex')
    let serverNonce = ''
    const helloAck = await new Promise((resolve, reject) => {
      goodWs.on('message', (raw) => {
        const msg = JSON.parse(String(raw))
        if (msg.type === 'challenge') {
          serverNonce = msg.serverNonce
          const authProof = crypto
            .createHmac('sha256', activeToken)
            .update(`client:${serverNonce}:${clientNonce}`, 'utf8')
            .digest('hex')
          goodWs.send(
            JSON.stringify({
              type: 'hello',
              client: mod.relayProtocol.client,
              version: '1.2.81',
              protocolVersion: mod.relayProtocol.version,
              implementation: mod.relayProtocol.implementation,
              capabilities: mod.relayProtocol.capabilities,
              clientNonce,
              authProof,
            }),
          )
          return
        }
        if (msg.type === 'helloAck') {
          resolve(msg)
        }
      })
      goodWs.once('error', reject)
    })
    const expectedServerProof = crypto
      .createHmac('sha256', activeToken)
      .update(`server:${clientNonce}:${serverNonce}`, 'utf8')
      .digest('hex')
    assert.equal(helloAck.serverProof, expectedServerProof)
    assert.equal(rt.extBridge.connected, true)
    goodWs.close()
    await waitUntil(() => !rt.extBridge.connected, 'Good WS closed cleanly')
  }

  // Also test transport-level CHROME_RELAY_AUTH_REQUIRED propagation in bot.sync & bot.refresh
  const authFailTransport = {
    id: 'seat19-auth-fail-transport',
    supports: (p) => p === 'dots',
    isReady: () => true,
    directory: async () => {
      throw new mod.ChromeRelayError(
        mod.CHROME_RELAY_AUTH_REQUIRED,
        'Chrome extension pairing authentication failed.',
        401,
      )
    },
    surface: async () => {},
    history: async () => {
      throw new mod.ChromeRelayError(
        mod.CHROME_RELAY_AUTH_REQUIRED,
        'Chrome extension pairing authentication failed.',
        401,
      )
    },
    send: async () => {
      throw new mod.ChromeRelayError(
        mod.CHROME_RELAY_AUTH_REQUIRED,
        'Chrome extension pairing authentication failed.',
        401,
      )
    },
    stop: async () => ({ stopped: false }),
    upload: async () => '',
    readAttachment: async () => ({ bytes: Buffer.alloc(0) }),
    composerOptions: async () => [],
    watch: async () => Object.assign(() => {}, { ready: Promise.resolve(), wake: () => {} }),
  }
  mod.registerBotTransport(authFailTransport)
  try {
    const syncAuthFail = await runAsOperator(() => mod.botRequest('bot.sync', {}))
    const dotsProvider = syncAuthFail.providers.find((p) => p.provider === 'dots')
    assert.equal(dotsProvider.connected, false)
    assert.equal(
      dotsProvider.errorCode,
      mod.CHROME_RELAY_AUTH_REQUIRED,
      'bot.sync surfaces errorCode: CHROME_RELAY_AUTH_REQUIRED',
    )

    // Seed a Chrome-linked Dot bot and verify bot.refresh & sendBotMessage stamp bot.issue.code === CHROME_RELAY_AUTH_REQUIRED
    const storeCat = mod.catalog()
    const authDotId = 'cg_' + randomUUID()
    storeCat.groups.push({
      id: authDotId,
      name: 'Auth Required Dot',
      ownerId: null,
      adminIds: [],
      memberIds: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      revision: 1,
      readSequence: 0,
      lastIncomingSequence: 0,
      bot: {
        provider: 'dots',
        remoteId: 'dot-auth-room-1',
        browserUrl: 'https://chatgpt.com/dots/c/dot-auth-room-1',
        browserLinkConfirmed: true,
        kind: 'private',
        role: 'worker',
      },
    })
    fs.mkdirSync(path.dirname(mod.indexFile), { recursive: true })
    fs.writeFileSync(mod.indexFile, JSON.stringify(storeCat, null, 2))

    await assert.rejects(
      () => runAsOperator(() => mod.botRequest('bot.refresh', { id: authDotId })),
      (err) => err.code === mod.CHROME_RELAY_AUTH_REQUIRED,
    )
    assert.equal(
      mod.botGroup(authDotId)?.bot?.issue?.code,
      mod.CHROME_RELAY_AUTH_REQUIRED,
      'syncMessages stamps bot.issue.code = CHROME_RELAY_AUTH_REQUIRED on auth failure',
    )

    await assert.rejects(
      () =>
        runAsOperator(() =>
          mod.sendBotMessage({
            employee: authDotId,
            text: 'Test message blocked by relay auth',
            clientMessageId: 'auth-fail-send-1',
          }),
        ),
      (err) => err.code === mod.CHROME_RELAY_AUTH_REQUIRED,
    )
    assert.equal(mod.botGroup(authDotId)?.bot?.issue?.code, mod.CHROME_RELAY_AUTH_REQUIRED)
  } finally {
    mod.unregisterBotTransport(authFailTransport.id)
  }
  pass('R2-SEC-01: getExtensionPairingToken(), mutual HMAC handshake, and CHROME_RELAY_AUTH_REQUIRED propagation verified')

  // ===========================================================================
  // 6. R2-CLN-19: syncDirectories() & syncStatuses() in bot-workers-watches.ts
  // ===========================================================================
  const prevSyncDisable = process.env.AEXUS_BOT_DISABLE_BOT_SYNC
  delete process.env.AEXUS_BOT_DISABLE_BOT_SYNC
  const dirBots = [
    {
      nativeId: 'grok-dir-a',
      messagingId: 'grok-dir-a',
      name: 'Grok Dir A',
      kind: 'private',
      url: 'https://grok.com/?agent=grok-dir-a',
    },
    {
      nativeId: 'grok-dir-b',
      messagingId: 'grok-dir-b',
      name: 'Grok Dir B',
      kind: 'private',
      url: 'https://grok.com/?agent=grok-dir-b',
    },
  ]
  let currentStatuses = [
    {
      agentId: 'grok-dir-a',
      isRunning: true,
      liveState: 'working',
      activity: 'Analyzing code',
      updatedAtMs: Date.now(),
    },
  ]
  const dirStatusTransport = {
    id: 'seat19-dir-status-native',
    supports: (p) => p === 'grok',
    isReady: () => true,
    directory: async () => [...dirBots],
    statuses: async () => [...currentStatuses],
    surface: async () => {},
    history: async () => [],
    send: async (_b, _t, r) => ({ id: r, accepted: true }),
    stop: async () => ({ stopped: true }),
    upload: async () => '',
    readAttachment: async () => ({ bytes: Buffer.alloc(0) }),
    composerOptions: async () => [],
    watch: async () => Object.assign(() => {}, { ready: Promise.resolve(), wake: () => {} }),
  }
  mod.registerBotTransport(dirStatusTransport)
  try {
    mod.setWatchesStopped(false)
    await mod.syncDirectories()
    const botA = (await runAsOperator(() => mod.botRequest('bot.list', {}))).find(
      (b) => b.bot.nativeId === 'grok-dir-a',
    )
    const botB = (await runAsOperator(() => mod.botRequest('bot.list', {}))).find(
      (b) => b.bot.nativeId === 'grok-dir-b',
    )
    assert.ok(botA && botB, 'syncDirectories() imported both native Grok bots')

    const statusStreamEvents = []
    const unsubStatus = mod.onBotStream((ev) => {
      if (ev.botId === botA.id) statusStreamEvents.push(ev)
    })
    await mod.syncStatuses()
    assert.equal(mod.botGroup(botA.id)?.bot?.liveState, 'working')
    assert.equal(mod.botGroup(botA.id)?.bot?.liveActivity, 'Analyzing code')
    assert.ok(statusStreamEvents.some((e) => e.kind === 'thinking' && e.status === 'working'))

    currentStatuses = [{ agentId: 'grok-dir-a', isRunning: false, updatedAtMs: Date.now() }]
    await mod.syncStatuses()
    assert.equal(mod.botGroup(botA.id)?.bot?.liveState, 'idle')
    unsubStatus()

    // Remove grok-dir-b from remote directory: 2 consecutive polls archive it
    dirBots.splice(1, 1)
    await mod.syncDirectories()
    assert.ok(mod.botGroup(botB.id), 'First missing strike retains bot')
    await mod.syncDirectories()
    assert.equal(mod.botGroup(botB.id), undefined, 'Second missing strike archives disappeared native bot')
  } finally {
    process.env.AEXUS_BOT_DISABLE_BOT_SYNC = prevSyncDisable
    mod.unregisterBotTransport(dirStatusTransport.id)
  }
  pass('R2-CLN-19: syncDirectories() and syncStatuses() reconcile directory, live statuses, and two-strike archival')

  console.log(`\nALL SEAT 19 REGRESSION TESTS PASSED (${passed} checks)`)
} finally {
  for (const ws of openSockets) {
    try {
      ws.terminate()
    } catch {}
  }
  await mod.stopBotWorkers?.().catch(() => {})
  await mod.stopBotRuntime?.().catch(() => {})
  fs.rmSync(tempHome, { recursive: true, force: true })
}
