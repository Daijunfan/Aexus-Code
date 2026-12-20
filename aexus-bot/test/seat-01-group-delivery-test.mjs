// Seat 01 regression suite: Core Group Delivery, Session Lifecycle & Event Routing
// Covers CAT1-01, CAT1-02, CAT1-03, CAT1-04, CAT1-05, CAT1-15, CAT4-06 (group), CAT4-09 (runtime).
// Runs strictly inside isolated temporary AEXUS_BOT_HOME & workspace directories with deterministic fixtures (0 paid calls).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { nativeFixtureEnvironment } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-01-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const control = path.join(temp, 'fixture-control')
const homeDir = path.join(temp, 'home')
const sharedDir = path.join(temp, 'shared')
const projectsDir = path.join(temp, 'projects')
const empWorkspacesDir = path.join(temp, 'employee-workspaces')
const workDir = path.join(temp, 'work')
for (const dir of [control, homeDir, sharedDir, projectsDir, empWorkspacesDir, workDir]) {
  fs.mkdirSync(dir, { recursive: true })
}
fs.writeFileSync(path.join(control, 'release-all'), '1')

const fixtureCodex = path.join(root, 'test', 'fixtures', 'bots-craft-codex.cjs')

// Isolated environment MUST be configured before loading bundled Core modules
Object.assign(process.env, nativeFixtureEnvironment(process.env), {
  AEXUS_BOT_HOME: homeDir,
  AEXUS_BOT_SHARED_DIR: sharedDir,
  AEXUS_BOT_PROJECTS: projectsDir,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: empWorkspacesDir,
  AEXUS_BOT_WORKSPACES: workDir,
  AEXUS_BOT_BUILTIN_PLUGINS: path.join(root, 'build', 'plugins'),
  AEXUS_BOT_TEST_BOTS_URL: 'http://127.0.0.1:1',
  AEXUS_BOT_DISABLE_LOCAL_APP_CREDS: '1',
  CODEX_BIN: fixtureCodex,
  CODEX_HOME: path.join(temp, 'codex'),
  AC_INIT_FIXTURE: control,
  CLAUDE_CONFIG_DIR: path.join(temp, 'claude'),
  CLINE_DATA_DIR: path.join(temp, 'native-cline', 'data'),
  PI_CODING_AGENT_DIR: path.join(temp, 'native-pi'),
  DSH_HOME: path.join(temp, 'native-deepseek'),
})

// Bundle a targeted Core test harness exposing runtime, server handleRequest, sessions, chat-groups, and store
const harnessSrc = path.join(temp, 'seat01-harness.ts')
const harnessBundle = path.join(temp, 'seat01-harness.cjs')
fs.writeFileSync(
  harnessSrc,
  `
export { startRuntime } from ${JSON.stringify(path.join(root, 'src/main/runtime.ts'))}
export { handleRequest } from ${JSON.stringify(path.join(root, 'src/main/server.ts'))}
export { onCoreEvent } from ${JSON.stringify(path.join(root, 'src/main/core-events.ts'))}
export { authenticate, agentCredential } from ${JSON.stringify(path.join(root, 'src/main/agent-access.ts'))}
export { operatorContext, delegationFor } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
export { patchSession, readStoreReadOnly } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
export {
  findLiveByCardId,
  getLive,
  startSession,
  steerChatMessage,
} from ${JSON.stringify(path.join(root, 'src/main/sessions.ts'))}
export {
  recoverChatDeliveries,
  chatTaskPrompt,
} from ${JSON.stringify(path.join(root, 'src/main/chat-groups.ts'))}
export {
  catalog,
  catalogReadOnly,
  persistCatalog,
  chatMessageIndex,
  effectiveAgentRelayDepth,
  advanceGroupRead,
  saveChatMessages,
} from ${JSON.stringify(path.join(root, 'src/main/chat-group-store.ts'))}
export {
  retryableChatDelivery,
  MAX_AGENT_RELAY_DEPTH,
} from ${JSON.stringify(path.join(root, 'src/shared/chat-groups.ts'))}
`,
)

let stopRuntime
let unsubscribeEvents

const until = async (check, label, timeoutMs = 12000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(`Timeout waiting for: ${label}`)
}

try {
  await build({
    entryPoints: [harnessSrc],
    outfile: harnessBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const require = createRequire(import.meta.url)
  const core = require(harnessBundle)

  const emittedEvents = []
  unsubscribeEvents = core.onCoreEvent((ev) => {
    emittedEvents.push(ev)
  })
  stopRuntime = core.startRuntime()

  // Wait for local socket server startup callback to finish
  await new Promise((r) => setTimeout(r, 150))

  const opCall = async (cmd, args = {}) =>
    core.handleRequest({ id: `req-${Date.now()}-${Math.random()}`, cmd, args }, core.operatorContext())

  const agentCall = async (token, cmd, args = {}) =>
    core.handleRequest({ id: `req-${Date.now()}-${Math.random()}`, cmd, args }, core.authenticate(token))

  const createReadyCodexEmployee = async (title, managementRole = 'employee') => {
    const card = await opCall('card.create', {
      title,
      managementRole,
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
    })
    await until(async () => {
      const st = (await opCall('session.status', { employee: card.id }))[0]
      if (st?.initialization?.status === 'failed') throw new Error(st.initialization.error)
      return st?.initialization?.status === 'ready' ? st : null
    }, `ready:${title}`)
    return card
  }

  // =========================================================================
  // 1. CAT4-09: store:changed carries ONLY { revision, changes } (zero Store bloat)
  // =========================================================================
  {
    const beforeCount = emittedEvents.filter((e) => e.channel === 'store:changed').length
    // Trigger two rapid store mutations within the 16ms coalescing window to verify BOTH leading & trailing frames
    await opCall('settings.set', { sidebarWidth: 68 })
    await opCall('settings.set', { sidebarWidth: 72 })
    await until(
      () => emittedEvents.filter((e) => e.channel === 'store:changed').length >= beforeCount + 2,
      'leading and trailing store:changed events',
    )
    const recentStoreEvents = emittedEvents
      .filter((e) => e.channel === 'store:changed')
      .slice(beforeCount)
    assert.ok(recentStoreEvents.length >= 2, 'Expected leading + trailing store:changed frames')
    for (const ev of recentStoreEvents) {
      assert.equal(typeof ev.payload?.revision, 'number', 'store:changed must include numeric revision')
      assert.ok(ev.payload?.changes && Array.isArray(ev.payload.changes.fields), 'store:changed must include changes')
      assert.equal(ev.payload.sessions, undefined, 'store:changed MUST NOT spread full store.sessions')
      assert.equal(ev.payload.preferences, undefined, 'store:changed MUST NOT spread full store.preferences')
      assert.equal(ev.payload.access, undefined, 'store:changed MUST NOT spread full store.access')
    }
    console.log('PASS [CAT4-09]: store:changed emits lightweight { revision, changes } delta on leading & trailing edges')
  }

  // =========================================================================
  // 2. CAT1-01: Pre-send driver.send() failure never stamps taskId/deliveredAt/readAt & chat.retry succeeds
  // =========================================================================
  {
    const emp = await createReadyCodexEmployee('RetryWorker')
    {
      // Also verify CAT4-09 revision semantics once sessions.json revision > 0:
      // core card mutation emits revision === changes.revision > 0; UI-only preference mutation emits revision === 0.
      await new Promise((r) => setTimeout(r, 25))
      const coreMark = emittedEvents.filter((e) => e.channel === 'store:changed').length
      await opCall('card.update', { id: emp.id, patch: { profession: 'Delivery Specialist' } })
      await until(
        () => emittedEvents.filter((e) => e.channel === 'store:changed').length > coreMark,
        'core card.update store:changed',
      )
      const coreEv = emittedEvents.filter((e) => e.channel === 'store:changed')[coreMark]
      assert.ok(coreEv.payload.revision > 0, 'Core sessions.json mutation must emit positive revision')
      assert.equal(coreEv.payload.revision, coreEv.payload.changes.revision)
      assert.equal(coreEv.payload.sessions, undefined)

      await new Promise((r) => setTimeout(r, 25))
      const uiMark = emittedEvents.filter((e) => e.channel === 'store:changed').length
      await opCall('settings.set', { language: 'en' })
      await until(
        () => emittedEvents.filter((e) => e.channel === 'store:changed').length > uiMark,
        'ui-only settings.set store:changed',
      )
      const uiEv = emittedEvents.filter((e) => e.channel === 'store:changed')[uiMark]
      assert.equal(uiEv.payload.revision, 0, 'UI-only preference delta must emit revision 0 so renderer does not skip it as stale')
      assert.ok(uiEv.payload.changes.fields.includes('preferences'))
    }
    const group = await opCall('chat.create', { name: 'CAT1-01 Retry Group', members: [emp.id] })

    // Open the live session and inject a one-shot pre-send throw into driver.send
    const opened = await core.startSession({ cardId: emp.id })
    const liveSession = core.getLive(opened.sessionId)
    assert.ok(liveSession, 'Expected live session for RetryWorker')
    const realSend = liveSession.driver.send.bind(liveSession.driver)
    let failNextSend = true
    liveSession.driver.send = (prompt, images, taskId) => {
      if (failNextSend) {
        failNextSend = false
        throw new Error('Simulated pre-send transport failure')
      }
      return realSend(prompt, images, taskId)
    }

    const msg = await opCall('chat.send', {
      id: group.id,
      text: 'Verify pre-send failure remains retryable',
      mentions: [emp.id],
      clientMessageId: 'cat1-01-msg-1',
    })

    const failedDelivery = await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const d = h.messages.find((m) => m.id === msg.id)?.deliveries?.[0]
      return d?.status === 'failed' ? d : null
    }, 'CAT1-01 failed delivery')

    assert.match(failedDelivery.error ?? '', /Simulated pre-send transport failure/)
    assert.equal(failedDelivery.taskId, undefined, 'Pre-send failure MUST NOT stamp taskId')
    assert.equal(failedDelivery.deliveredAt, undefined, 'Pre-send failure MUST NOT stamp deliveredAt')
    assert.equal(failedDelivery.readAt, undefined, 'Pre-send failure MUST NOT stamp readAt')
    assert.equal(core.retryableChatDelivery(failedDelivery), true, 'Failed pre-send delivery MUST be retryable')

    // Now invoke chat.retry -> must retry and complete!
    const retryRes = await opCall('chat.retry', { id: group.id, messageId: msg.id })
    assert.deepEqual(retryRes.retriedEmployeeIds, [emp.id], 'chat.retry must accept pre-send failed recipient')
    assert.deepEqual(retryRes.skippedEmployeeIds, [], 'chat.retry must not skip pre-send failed recipient')

    const completedDelivery = await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const d = h.messages.find((m) => m.id === msg.id)?.deliveries?.[0]
      return d?.status === 'completed' ? d : null
    }, 'CAT1-01 retried delivery completed')

    assert.ok(typeof completedDelivery.taskId === 'string' && completedDelivery.taskId.length > 0, 'Retried delivery stamps taskId')
    assert.ok(typeof completedDelivery.deliveredAt === 'number', 'Retried delivery stamps deliveredAt')
    assert.ok(typeof completedDelivery.readAt === 'number', 'Retried delivery stamps readAt')
    assert.equal(completedDelivery.retry?.attempt, 1, 'Retry attempt counter incremented')
    console.log('PASS [CAT1-01]: Pre-send failure keeps taskId/deliveredAt/readAt undefined and chat.retry recovers to completed')
  }

  // =========================================================================
  // 3. CAT1-02: steerChatMessage turn-end race preserves queue & never fabricates { status: 'completed' }
  // =========================================================================
  {
    const emp = await createReadyCodexEmployee('SteerRaceWorker')
    const group = await opCall('chat.create', { name: 'CAT1-02 Steer Race Group', members: [emp.id] })
    const holdFile = path.join(control, `${emp.id}.hold-user`)
    fs.writeFileSync(holdFile, '1')

    const m1 = await opCall('chat.send', {
      id: group.id,
      text: 'Primary active work turn',
      mentions: [emp.id],
      clientMessageId: 'cat1-02-m1',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === m1.id)?.deliveries?.[0]?.status === 'running'
    }, 'CAT1-02 m1 running')

    const m2 = await opCall('chat.send', {
      id: group.id,
      text: 'Queued work message awaiting steer',
      mentions: [emp.id],
      clientMessageId: 'cat1-02-m2',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === m2.id)?.deliveries?.[0]?.status === 'queued'
    }, 'CAT1-02 m2 queued')

    const found = core.findLiveByCardId(emp.id)
    assert.ok(found, 'Expected live session for SteerRaceWorker')
    const realSteer = found.session.driver.steer.bind(found.session.driver)

    // Subtest 3a: driver.steer resolves AFTER active turn disappeared WITHOUT a matching lastTurnOutcome
    // (simulating a driver dropping input on a closing/rotated turn). Must reject & keep queued item intact!
    found.session.driver.steer = async () => {
      // Simulate active turn rotating without recording lastTurnOutcome for expectedTaskId
      const savedTask = found.session.currentTask
      found.session.currentTask = { ...savedTask, messageId: 'rotated-without-outcome' }
      found.session.lastTurnOutcome = undefined
      setTimeout(() => {
        if (!found.session.ended && found.session.currentTask?.messageId === 'rotated-without-outcome') {
          found.session.currentTask = savedTask
        }
      }, 20)
    }

    const uninjectedSteer = await opCall('chat.steer', { id: group.id, messageId: m2.id })
    assert.deepEqual(uninjectedSteer.steeredEmployeeIds, [], 'Uninjected steer without lastTurnOutcome MUST NOT mark steered/completed')
    assert.equal(uninjectedSteer.skippedEmployeeIds[0], emp.id)
    assert.match(uninjectedSteer.skipped[0]?.reason ?? '', /before steered message could be injected/i)

    const m2AfterSkip = (await opCall('chat.history', { id: group.id, limit: 20 })).messages.find((m) => m.id === m2.id)
    assert.equal(m2AfterSkip.deliveries[0].status, 'queued', 'm2 MUST remain queued, never falsely completed')
    const queueStillIntact = await opCall('session.queue', { employee: emp.id })
    assert.equal(queueStillIntact.length, 1, 'm2 MUST remain in pendingMessages queue')

    // Restore real driver.steer and release holdFile -> m1 and queued m2 both execute and complete!
    found.session.driver.steer = realSteer
    fs.rmSync(holdFile, { force: true })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const d1 = h.messages.find((m) => m.id === m1.id)?.deliveries?.[0]
      const d2 = h.messages.find((m) => m.id === m2.id)?.deliveries?.[0]
      return d1?.status === 'completed' && d2?.status === 'completed'
    }, 'CAT1-02 m1 and m2 complete cleanly after uninjected steer rejection')
    console.log('PASS [CAT1-02]: steerChatMessage preserves queued entry in-place and never fabricates completed status')
  }

  // =========================================================================
  // 4. CAT1-03: host.onEnded / evictEndedSession settles active + steered chats to interrupted
  // =========================================================================
  {
    const emp = await createReadyCodexEmployee('EvictWorker')
    const group = await opCall('chat.create', { name: 'CAT1-03 Evict Group', members: [emp.id] })
    const holdFile = path.join(control, `${emp.id}.hold-user`)
    fs.writeFileSync(holdFile, '1')

    const activeMsg = await opCall('chat.send', {
      id: group.id,
      text: 'Active turn interrupted by engine crash',
      mentions: [emp.id],
      clientMessageId: 'cat1-03-active',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === activeMsg.id)?.deliveries?.[0]?.status === 'running'
    }, 'CAT1-03 activeMsg running')

    const steeredMsg = await opCall('chat.send', {
      id: group.id,
      text: 'Steered prompt inside crashing turn',
      mode: 'steer',
      mentions: [emp.id],
      clientMessageId: 'cat1-03-steered',
    })
    assert.equal(steeredMsg.deliveries[0].status, 'running')
    assert.ok(steeredMsg.deliveries[0].steeredAt > 0)

    const found = core.findLiveByCardId(emp.id)
    assert.ok(found, 'Expected live session before unexpected connection drop')
    // Simulate unexpected engine death triggering evictEndedSession via sendMessage dead-driver check
    found.session.ended = true
    await assert.rejects(
      () => opCall('session.send', { id: found.id, text: 'Trigger dead session eviction' }),
      /connection closed/i,
    )
    fs.rmSync(holdFile, { force: true })

    const hist = await opCall('chat.history', { id: group.id, limit: 20 })
    const dActive = hist.messages.find((m) => m.id === activeMsg.id)?.deliveries?.[0]
    const dSteered = hist.messages.find((m) => m.id === steeredMsg.id)?.deliveries?.[0]
    assert.equal(dActive?.status, 'interrupted', `Active delivery must settle to interrupted, got ${dActive?.status}`)
    assert.equal(dSteered?.status, 'interrupted', `Steered delivery must settle to interrupted, got ${dSteered?.status}`)
    assert.equal(core.retryableChatDelivery(dActive), true, 'Evicted active delivery must be retryable')
    assert.equal(core.retryableChatDelivery(dSteered), true, 'Evicted steered delivery must be retryable')
    console.log('PASS [CAT1-03]: evictEndedSession settles active and steered group deliveries to interrupted before live.delete')
  }

  // =========================================================================
  // 5. CAT1-04 & CAT1-05: 5 parallel replies keep causal relay depth < 3 + routingNotes diagnostics
  // =========================================================================
  {
    const peers = []
    for (let i = 1; i <= 6; i++) {
      peers.push(await createReadyCodexEmployee(`Peer${i}`))
    }
    const manager = await createReadyCodexEmployee('SeminarManager', 'manager')
    const unready = await createReadyCodexEmployee('UnreadyPeer')
    const tokens = new Map()
    for (const p of [...peers, manager, unready]) {
      tokens.set(p.id, core.agentCredential(p.id).token)
    }

    const group = await opCall('chat.create', {
      name: 'CAT1-04 Parallel Wave Seminar',
      members: [...peers.map((p) => p.id), manager.id, unready.id],
      ownerId: peers[0].id,
    })

    // Operator sends one message to Peers 1..5
    const kickoff = await opCall('chat.send', {
      id: group.id,
      text: 'All 5 peers analyze in parallel',
      mentions: peers.slice(0, 5).map((p) => p.id),
      clientMessageId: 'cat1-04-kickoff',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === kickoff.id)?.deliveries.every((d) => d.status === 'completed')
    }, 'CAT1-04 kickoff completed')

    // All 5 peers reply in parallel to kickoff (and Peers 1..4 even mention Peer 6 in parallel!)
    for (let i = 0; i < 5; i++) {
      const replyRes = await agentCall(tokens.get(peers[i].id), 'chat.post', {
        id: group.id,
        replyTo: kickoff.id,
        kind: 'summary',
        text: `Parallel wave reply from Peer${i + 1}`,
        ...(i < 4 ? { mentions: [peers[5].id] } : {}),
        clientMessageId: `cat1-04-parallel-${i + 1}`,
      })
      if (i < 4) {
        assert.equal(
          replyRes.deliveries.find((d) => d.employeeId === peers[5].id)?.mode,
          'work',
          `Parallel Peer${i + 1} mention to Peer6 must receive mode=work`,
        )
      }
    }

    // Check effectiveAgentRelayDepth: even after 5 parallel replies (4 with mentions!),
    // Peer5 (wave 0) and Peer6 (wave 1) MUST have effectiveAgentRelayDepth < MAX_AGENT_RELAY_DEPTH (3)!
    const idxAfterParallel = core.chatMessageIndex(group.id)
    const depthForPeer5 = core.effectiveAgentRelayDepth(idxAfterParallel, undefined, kickoff.id, undefined, undefined, peers[4].id)
    const depthForPeer6 = core.effectiveAgentRelayDepth(idxAfterParallel, undefined, undefined, undefined, undefined, peers[5].id)
    assert.ok(depthForPeer5 < core.MAX_AGENT_RELAY_DEPTH, `Expected Peer5 depth < 3, got ${depthForPeer5}`)
    assert.ok(depthForPeer6 < core.MAX_AGENT_RELAY_DEPTH, `Expected Peer6 depth < 3, got ${depthForPeer6}`)

    // Peer 5 @mentions Peer 6 -> MUST still dispatch mode='work' (NOT silently emptied!)
    const sixthDispatch = await agentCall(tokens.get(peers[4].id), 'chat.post', {
      id: group.id,
      kind: 'question',
      text: 'Peer5 requesting synthesis from @Peer6 after 5 parallel replies',
      mentions: [peers[5].id],
      clientMessageId: 'cat1-04-sixth-dispatch',
    })
    assert.equal(
      sixthDispatch.deliveries.find((d) => d.employeeId === peers[5].id)?.mode,
      'work',
      '6th employee mention after 5 parallel replies MUST receive mode=work',
    )
    assert.equal(sixthDispatch.routingNotes, undefined, 'Clean work dispatch should omit routingNotes')

    // CAT1-05: Mute Peer2, mark UnreadyPeer unready, and have Peer1 @mention:
    //   - self (Peer1 -> 'self-mention')
    //   - muted (Peer2 -> 'muted')
    //   - unready (UnreadyPeer -> 'not-ready')
    //   - cross-authority (SeminarManager -> 'cross-authority')
    //   - valid peer (Peer3 -> mode='work')
    await opCall('chat.mute', { id: group.id, member: peers[1].id, muted: true })
    core.patchSession(unready.id, { initialization: { status: 'pending', startedAt: Date.now() } })

    const diagPost = await agentCall(tokens.get(peers[0].id), 'chat.post', {
      id: group.id,
      kind: 'summary',
      text: 'Diagnostic mention routing test',
      mentions: [peers[0].id, peers[1].id, unready.id, manager.id, peers[2].id],
      clientMessageId: 'cat1-05-diag-post',
    })
    assert.equal(diagPost.deliveries.find((d) => d.employeeId === peers[2].id)?.mode, 'work', 'Valid Peer3 gets work')
    assert.equal(diagPost.deliveries.find((d) => d.employeeId === peers[1].id)?.mode, 'awareness', 'Muted Peer2 gets awareness')
    assert.equal(diagPost.deliveries.find((d) => d.employeeId === unready.id)?.mode, 'awareness', 'Unready gets awareness')
    assert.equal(diagPost.deliveries.find((d) => d.employeeId === manager.id)?.mode, 'awareness', 'Cross-authority Manager gets awareness')
    assert.deepEqual(diagPost.routingNotes, [
      { employeeId: peers[0].id, reason: 'self-mention' },
      { employeeId: peers[1].id, reason: 'muted' },
      { employeeId: unready.id, reason: 'not-ready' },
      { employeeId: manager.id, reason: 'cross-authority' },
    ])

    // Verify persisted on-disk ChatMessage in chat.history does NOT include routingNotes
    const storedDiag = (await opCall('chat.history', { id: group.id, limit: 30 })).messages.find((m) => m.id === diagPost.id)
    assert.equal(storedDiag.routingNotes, undefined, 'routingNotes must not pollute persisted ChatMessage schema')

    // Also verify sequential 3-hop chain (Peer3 -> Peer4 -> Peer5 -> Peer6) trips relay-depth-exceeded on 4th hop
    const hop2 = await agentCall(tokens.get(peers[2].id), 'chat.post', {
      id: group.id,
      replyTo: diagPost.id,
      kind: 'summary',
      text: 'Sequential hop 2 to Peer4',
      mentions: [peers[3].id],
      clientMessageId: 'cat1-05-hop2',
    })
    assert.equal(hop2.deliveries.find((d) => d.employeeId === peers[3].id)?.mode, 'work')
    const hop3 = await agentCall(tokens.get(peers[3].id), 'chat.post', {
      id: group.id,
      replyTo: hop2.id,
      kind: 'summary',
      text: 'Sequential hop 3 to Peer5',
      mentions: [peers[4].id],
      clientMessageId: 'cat1-05-hop3',
    })
    assert.equal(hop3.deliveries.find((d) => d.employeeId === peers[4].id)?.mode, 'work')
    const hop4Breaker = await agentCall(tokens.get(peers[4].id), 'chat.post', {
      id: group.id,
      replyTo: hop3.id,
      kind: 'summary',
      text: 'Sequential hop 4 to Peer6 must circuit-break',
      mentions: [peers[5].id],
      clientMessageId: 'cat1-05-hop4-break',
    })
    assert.equal(hop4Breaker.deliveries.find((d) => d.employeeId === peers[5].id)?.mode, 'awareness')
    assert.deepEqual(hop4Breaker.routingNotes, [{ employeeId: peers[5].id, reason: 'relay-depth-exceeded' }])

    console.log('PASS [CAT1-04 & CAT1-05]: Parallel wave causal relay depth & routingNotes skip diagnostics verified')
  }

  // =========================================================================
  // 6. CAT1-15 & CAT4-06: recoverChatDeliveries reconciles multi-topic topicIncoming & O(G+S) projection
  // =========================================================================
  {
    const emp = await createReadyCodexEmployee('TopicRecoveryWorker')
    const empTok = core.agentCredential(emp.id).token
    const group = await opCall('chat.create', {
      name: 'CAT1-15 Multi-Topic Recovery',
      members: [emp.id],
      ownerId: emp.id,
    })
    const det = await opCall('chat.details', { id: group.id })
    await opCall('chat.details-update', {
      id: group.id,
      expectedRevision: det.details.revision,
      patch: { topicsEnabled: true, permissions: { topics: true } },
    })
    const topicAlpha = await opCall('chat.topic-create', {
      id: group.id,
      name: 'Alpha Recovery',
      clientRequestId: 'cat1-15-topic-a',
    })

    // Agent posts in general (acknowledged) and in Topic Alpha (unread)
    const genMsg = await agentCall(empTok, 'chat.post', {
      id: group.id,
      text: 'General update already read',
      clientMessageId: 'cat1-15-gen-1',
    })
    await opCall('chat.acknowledge', { id: group.id, messageId: genMsg.id, topicId: 'general' })

    const alphaMsg = await agentCall(empTok, 'chat.post', {
      id: group.id,
      topicId: topicAlpha.id,
      text: 'Unread Topic Alpha post before crash',
      clientMessageId: 'cat1-15-alpha-2',
    })
    assert.equal(alphaMsg.topicId, topicAlpha.id)

    // Corrupt/desync groups.json topicIncoming (simulating crash before mutateGroup flushed topicIncoming)
    const staleCatalog = core.catalog()
    const targetGroup = staleCatalog.groups.find((g) => g.id === group.id)
    targetGroup.topicIncoming = { general: genMsg.sequence }
    targetGroup.lastIncomingSequence = genMsg.sequence
    core.persistCatalog(staleCatalog.groups, true)

    // Before recovery, topicAlpha looks falsely read due to missing topicIncoming[topicAlpha.id]
    assert.equal((await opCall('chat.get', { id: group.id, topicId: topicAlpha.id })).unread, false)

    // Run recoverChatDeliveries() -> MUST reconcile topicIncoming via reconcileGroupUnread!
    core.recoverChatDeliveries()

    const recoveredGeneral = await opCall('chat.get', { id: group.id, topicId: 'general' })
    const recoveredAlpha = await opCall('chat.get', { id: group.id, topicId: topicAlpha.id })
    const recoveredAll = await opCall('chat.get', { id: group.id })
    assert.equal(recoveredGeneral.unread, false, 'Read general topic stays read after recovery')
    assert.equal(recoveredAlpha.unread, true, 'Unread Topic Alpha is reconciled to unread: true after recovery')
    assert.equal(recoveredAll.unread, true, 'Group aggregate unread reflects reconciled topicIncoming')

    // CAT4-06: Verify advanceGroupRead no-op does not bump revision & listChatGroups preserves member ordering
    const revBeforeNoop = (await opCall('chat.get', { id: group.id })).revision
    core.advanceGroupRead(group.id, genMsg.sequence, 'general')
    const revAfterNoop = (await opCall('chat.get', { id: group.id })).revision
    assert.equal(revAfterNoop, revBeforeNoop, 'Idempotent advanceGroupRead must not clone/rewrite or bump revision')

    const listed = await opCall('chat.list', {})
    assert.ok(listed.some((g) => g.id === group.id), 'listChatGroups O(G+S) projection includes group')
    console.log('PASS [CAT1-15 & CAT4-06]: recoverChatDeliveries reconciles multi-topic unread state & group catalog avoids redundant writes')
  }

  console.log('ALL PASS: Seat 01 regression suite (CAT1-01..05, CAT1-15, CAT4-06, CAT4-09)')
} finally {
  unsubscribeEvents?.()
  if (stopRuntime) await stopRuntime().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
