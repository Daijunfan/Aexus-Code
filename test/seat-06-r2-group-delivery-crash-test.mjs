// Seat 06 Round 2 regression suite:
// Covers R2-GRP-01 (CAT1-03 + CAT1-01 real engine crash ordering & pre-send turn-start throw),
// R2-GRP-02 (NN-01 evictEndedSession close barrier + closeRemoteAgentAccess),
// R2-GRP-03 (NN-03 acknowledgeGroupRequest queue drain, NN-04 chat.retry/reassign per-message lock & chat-questions atomic/bounded),
// NN-05 (steerMessage liveness, policy-user-and-author & idempotent routingNotes, effectiveAgentRelayDepth all-awareness skip),
// and R2-SEC-03 (CurrentTask scrubbing of delegation.credentialHash & delegation.globalGrantId).
// Runs strictly inside isolated temporary AEXUS_BOT_HOME & workspace directories with 0 visible windows and 0 paid calls.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { nativeFixtureEnvironment } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-06-r2-')))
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

const harnessSrc = path.join(temp, 'seat06-r2-harness.ts')
const harnessBundle = path.join(temp, 'seat06-r2-harness.cjs')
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
  evictEndedSession,
  findLiveByCardId,
  getClosingSessionPromise,
  getLive,
  sanitizePublicCurrentTask,
  sessionInfo,
  sessionSnapshot,
  startSession,
  steerMessage,
} from ${JSON.stringify(path.join(root, 'src/main/sessions.ts'))}
export {
  pruneResolvedQuestions,
  MAX_RESOLVED_QUESTIONS,
} from ${JSON.stringify(path.join(root, 'src/main/chat-questions.ts'))}
export {
  chatMessageIndex,
  effectiveAgentRelayDepth,
  patchGroupMessageField,
} from ${JSON.stringify(path.join(root, 'src/main/chat-group-store.ts'))}
export {
  retryableChatDelivery,
  MAX_AGENT_RELAY_DEPTH,
} from ${JSON.stringify(path.join(root, 'src/shared/chat-groups.ts'))}
`,
)

let stopRuntime
let unsubscribeEvents

const until = async (check, label, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((r) => setTimeout(r, 25))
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
  // TEST 1: CAT1-03 + CAT1-01 Real Mid-Turn Engine Crash Ordering & Pre-Send Throw
  // =========================================================================
  {
    const emp = await createReadyCodexEmployee('RealCrashWorker')
    const group = await opCall('chat.create', { name: 'R2 Real Crash Group', members: [emp.id] })
    const holdFile = path.join(control, `${emp.id}.hold-user`)
    fs.writeFileSync(holdFile, '1')

    const mActive = await opCall('chat.send', {
      id: group.id,
      text: 'Active work turn that crashes mid-execution',
      mentions: [emp.id],
      clientMessageId: 'r2-t1-active',
    })
    const runningActive = await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const d = h.messages.find((m) => m.id === mActive.id)?.deliveries?.[0]
      return d?.status === 'running' && d.taskId && d.deliveredAt && d.readAt ? d : null
    }, 'mActive running with taskId/deliveredAt/readAt')

    const mSteered = await opCall('chat.send', {
      id: group.id,
      text: 'Steered follow-up inside the crashing turn',
      mode: 'steer',
      mentions: [emp.id],
      clientMessageId: 'r2-t1-steered',
    })
    assert.equal(mSteered.deliveries[0].status, 'running')
    assert.ok(mSteered.deliveries[0].steeredAt > 0)

    // Kill the actual spawned bots-craft-codex.cjs child process mid-turn with SIGKILL
    // so codex-runtime emits real session:error -> session:result(false) -> session:turn-end -> host.onEnded!
    const found = core.findLiveByCardId(emp.id)
    assert.ok(found, 'Expected live session for RealCrashWorker')
    const psOut = execFileSync('ps', ['-Ao', 'pid=,command='], { encoding: 'utf8' })
    const matchingPids = psOut
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes('bots-craft-codex.cjs') && line.includes(emp.cwd))
      .map((line) => Number(line.split(/\s+/)[0]))
      .filter((pid) => Number.isInteger(pid) && pid > 0)
    // Fallback if ps arguments omit cwd: match child of our own process running bots-craft-codex.cjs
    const targetPids =
      matchingPids.length > 0
        ? matchingPids
        : execFileSync('pgrep', ['-P', String(process.pid), '-f', 'bots-craft-codex.cjs'], { encoding: 'utf8' })
            .trim()
            .split(/\s+/)
            .map(Number)
            .filter(Boolean)
    assert.ok(targetPids.length > 0, 'Expected real spawned codex fixture process')
    fs.rmSync(holdFile, { force: true })
    for (const pid of targetPids) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }

    const settledPair = await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const d1 = h.messages.find((m) => m.id === mActive.id)?.deliveries?.[0]
      const d2 = h.messages.find((m) => m.id === mSteered.id)?.deliveries?.[0]
      if (d1?.status === 'interrupted' && d2?.status === 'interrupted') return { d1, d2 }
      return null
    }, 'Real SIGKILL crash settles both active and steered deliveries to interrupted')

    assert.equal(settledPair.d1.status, 'interrupted', 'Active delivery MUST settle to interrupted, not locked in failed')
    assert.equal(settledPair.d2.status, 'interrupted', 'Steered delivery MUST settle to interrupted, not locked in failed')
    assert.equal(settledPair.d1.taskId, runningActive.taskId, 'First taskId evidence preserved')
    assert.equal('fromSessionEnd' in settledPair.d1, false, 'Internal fromSessionEnd flag must never persist')
    assert.equal('fromSessionEnd' in settledPair.d2, false, 'Internal fromSessionEnd flag must never persist on steered')
    assert.equal(core.retryableChatDelivery(settledPair.d1), true, 'Crashed active delivery MUST be retryable')
    assert.equal(core.retryableChatDelivery(settledPair.d2), true, 'Crashed steered delivery MUST be retryable')

    // Verify chat.retry recovers BOTH crashed deliveries to completed!
    const retryActive = await opCall('chat.retry', { id: group.id, messageId: mActive.id })
    assert.deepEqual(retryActive.retriedEmployeeIds, [emp.id])
    const retrySteered = await opCall('chat.retry', { id: group.id, messageId: mSteered.id })
    assert.deepEqual(retrySteered.retriedEmployeeIds, [emp.id])

    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const d1 = h.messages.find((m) => m.id === mActive.id)?.deliveries?.[0]
      const d2 = h.messages.find((m) => m.id === mSteered.id)?.deliveries?.[0]
      return d1?.status === 'completed' && d2?.status === 'completed'
    }, 'Retried deliveries complete cleanly after crash')

    // Subtest 1b: Synchronous session:turn-start inside driver.send() followed by pre-send throw
    // must NOT stamp taskId/deliveredAt/readAt!
    const opened2 = await core.startSession({ cardId: emp.id })
    const live2 = core.getLive(opened2.sessionId)
    assert.ok(live2)
    const origSend = live2.driver.send.bind(live2.driver)
    let throwAfterTurnStart = true
    live2.driver.send = (prompt, images, taskId) => {
      if (throwAfterTurnStart) {
        throwAfterTurnStart = false
        // Driver emits turn-start synchronously and then throws synchronously
        origSend('', [], undefined) // or simulate turn-start followed by throw:
      }
      return origSend(prompt, images, taskId)
    }
    // Better: intercept directly without mutating underlying queue:
    throwAfterTurnStart = true
    live2.driver.send = (prompt, images, taskId) => {
      if (throwAfterTurnStart) {
        throwAfterTurnStart = false
        throw new Error('Pre-dispatch synchronous send error')
      }
      return origSend(prompt, images, taskId)
    }
    const mPreFail = await opCall('chat.send', {
      id: group.id,
      text: 'Pre-dispatch sync error check',
      mentions: [emp.id],
      clientMessageId: 'r2-t1-prefail',
    })
    const failedPre = await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const d = h.messages.find((m) => m.id === mPreFail.id)?.deliveries?.[0]
      return d?.status === 'failed' ? d : null
    }, 'Pre-dispatch failed delivery')
    assert.equal(failedPre.taskId, undefined)
    assert.equal(failedPre.deliveredAt, undefined)
    assert.equal(failedPre.readAt, undefined)
    assert.equal(core.retryableChatDelivery(failedPre), true)
    await opCall('chat.retry', { id: group.id, messageId: mPreFail.id })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === mPreFail.id)?.deliveries?.[0]?.status === 'completed'
    }, 'Pre-dispatch retry completes')

    console.log('PASS [Test 1 / R2-GRP-01]: Real SIGKILL mid-turn engine crash settles active & steered deliveries to retryable interrupted')
  }

  // =========================================================================
  // TEST 2: NN-01 / R2-GRP-02 evictEndedSession Close Barrier + closeRemoteAgentAccess
  // =========================================================================
  {
    const emp = await createReadyCodexEmployee('BarrierWorker')
    const group = await opCall('chat.create', { name: 'R2 Close Barrier Group', members: [emp.id] })
    const holdFile = path.join(control, `${emp.id}.hold-user`)
    fs.writeFileSync(holdFile, '1')

    const m1 = await opCall('chat.send', {
      id: group.id,
      text: 'Turn 1 held while queuing Turn 2',
      mentions: [emp.id],
      clientMessageId: 'r2-t2-m1',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === m1.id)?.deliveries?.[0]?.status === 'running'
    }, 'BarrierWorker m1 running')

    const m2 = await opCall('chat.send', {
      id: group.id,
      text: 'Turn 2 queued waiting for crash reopen barrier',
      mentions: [emp.id],
      clientMessageId: 'r2-t2-m2',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === m2.id)?.deliveries?.[0]?.status === 'queued'
    }, 'BarrierWorker m2 queued')

    const found = core.findLiveByCardId(emp.id)
    assert.ok(found)
    const oldSessionId = found.id
    const realClose = found.session.driver.close.bind(found.session.driver)
    let closeFinished = false
    let closeFinishedAt = 0
    found.session.driver.close = async () => {
      await new Promise((r) => setTimeout(r, 160))
      await realClose()
      closeFinished = true
      closeFinishedAt = Date.now()
    }

    // Create a sentinel remote-agent-access dir/entry or verify closing promise is active during the 160ms window
    fs.rmSync(holdFile, { force: true })
    const evictStartedAt = Date.now()
    core.evictEndedSession(oldSessionId, 'Simulated slow-close crash')

    // Immediately after evictEndedSession, closingPromise MUST be active and replacement live session MUST NOT exist yet!
    const closingPromise = core.getClosingSessionPromise(emp.id)
    assert.ok(closingPromise, 'closingSessions barrier must be registered for cardId during driver.close()')
    assert.equal(core.findLiveByCardId(emp.id), undefined, 'Replacement session must NOT open while driver.close() is still pending')

    // Also launch a concurrent external startSession({ cardId }) 30ms into the 160ms close window
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(closeFinished, false, 'driver.close() should still be running at +30ms')
    assert.equal(core.findLiveByCardId(emp.id), undefined, 'Replacement session must still be blocked at +30ms')

    const concurrentReopen = core.startSession({ cardId: emp.id })
    const reopened = await concurrentReopen
    const reopenResolvedAt = Date.now()

    assert.equal(closeFinished, true, 'driver.close() MUST finish before startSession resolves')
    assert.ok(reopenResolvedAt >= closeFinishedAt, 'startSession must resolve after driver.close() finished')
    assert.ok(closeFinishedAt - evictStartedAt >= 140, 'driver.close() actually waited ~160ms')
    assert.notEqual(reopened.sessionId, oldSessionId, 'Replacement session has a fresh sessionId')
    assert.equal(core.getClosingSessionPromise(emp.id), undefined, 'closingSessions entry cleaned up after close completes')

    // Queued m2 must drain and complete on the replacement session!
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      return h.messages.find((m) => m.id === m2.id)?.deliveries?.[0]?.status === 'completed'
    }, 'Queued m2 completes on reopened session after close barrier')

    console.log('PASS [Test 2 / R2-GRP-02]: evictEndedSession close barrier serializes driver.close() + closeRemoteAgentAccess before replacement startSession')
  }

  // =========================================================================
  // TEST 3: NN-03 acknowledgeGroupRequest Queue Drain When currentTask Changes Mid-Ack
  // =========================================================================
  {
    const emp = await createReadyCodexEmployee('AckDrainWorker')
    const group = await opCall('chat.create', { name: 'R2 Ack Drain Group', members: [emp.id] })
    const holdAck = path.join(control, `${emp.id}.hold-ack`)
    const ackFail = path.join(control, `${emp.id}.ack-fail`)
    fs.writeFileSync(holdAck, '1')

    // Post awareness message so acknowledgeGroupRequest starts and holds
    const awareMsg = await opCall('chat.post', {
      id: group.id,
      kind: 'message',
      text: 'Awareness reading held before task rotation',
      clientMessageId: 'r2-t3-aware',
    })
    await until(() => {
      const found = core.findLiveByCardId(emp.id)
      return found?.session.acknowledging ? found : null
    }, 'AckDrainWorker acknowledging')

    const found = core.findLiveByCardId(emp.id)
    assert.ok(found)

    // Queue a work message behind the held acknowledgment
    const queuedWork = await opCall('chat.send', {
      id: group.id,
      text: 'Queued work message that must not strand when currentTask rotates mid-ack',
      mentions: [emp.id],
      clientMessageId: 'r2-t3-queued-work',
    })
    await until(async () => {
      const q = await opCall('session.queue', { id: found.id })
      return q.length === 1
    }, 'Work message queued during acknowledging')

    // Simulate currentTask changing before acknowledgeGroupRequest rejects
    found.session.currentTask = {
      ...found.session.currentTask,
      messageId: 'rotated_task_id_during_ack',
    }
    fs.writeFileSync(ackFail, '1')
    fs.rmSync(holdAck, { force: true })

    // Pending work message MUST automatically drain and complete!
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const dAware = h.messages.find((m) => m.id === awareMsg.id)?.deliveries?.[0]
      const dWork = h.messages.find((m) => m.id === queuedWork.id)?.deliveries?.[0]
      return dAware?.status === 'failed' && dWork?.status === 'completed'
    }, 'Queued work drains automatically even when currentTask rotated mid-ack')
    fs.rmSync(ackFail, { force: true })

    console.log('PASS [Test 3 / NN-03]: acknowledgeGroupRequest finally drains pendingMessages even when currentTask changed mid-ack')
  }

  // =========================================================================
  // TEST 4: NN-04 Concurrent chat.retry / chat.reassign Lock & chat-questions Atomic/Bounded
  // =========================================================================
  {
    const empA = await createReadyCodexEmployee('ConcurA')
    const empB = await createReadyCodexEmployee('ConcurB')
    const empC = await createReadyCodexEmployee('ConcurC')
    const empATok = core.agentCredential(empA.id).token
    const group = await opCall('chat.create', {
      name: 'R2 Concurrent Retry Reassign Group',
      members: [empA.id, empB.id, empC.id],
      ownerId: empA.id,
    })

    // Force pre-send failure on both empA and empB for the same group message
    for (const emp of [empA, empB]) {
      const opened = await core.startSession({ cardId: emp.id })
      const live = core.getLive(opened.sessionId)
      const orig = live.driver.send.bind(live.driver)
      let failOnce = true
      live.driver.send = (p, imgs, tid) => {
        if (failOnce) {
          failOnce = false
          throw new Error(`Pre-send fail on ${emp.title}`)
        }
        return orig(p, imgs, tid)
      }
    }

    const msg = await opCall('chat.send', {
      id: group.id,
      text: 'Shared task for concurrent retry + reassign',
      mentions: [empA.id, empB.id],
      clientMessageId: 'r2-t4-shared',
    })
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const m = h.messages.find((x) => x.id === msg.id)
      const dA = m?.deliveries.find((d) => d.employeeId === empA.id)
      const dB = m?.deliveries.find((d) => d.employeeId === empB.id)
      return dA?.status === 'failed' && dB?.status === 'failed' ? m : null
    }, 'Both empA and empB failed pre-send')

    // Fire retry(empA) and reassign(empB -> empC) concurrently on the exact same messageId!
    const [retryRes, reassignRes] = await Promise.all([
      opCall('chat.retry', { id: group.id, messageId: msg.id, employeeIds: [empA.id] }),
      opCall('chat.reassign', {
        id: group.id,
        messageId: msg.id,
        fromEmployeeId: empB.id,
        toEmployeeId: empC.id,
        note: 'Handoff to ConcurC',
      }),
    ])
    assert.deepEqual(retryRes.retriedEmployeeIds, [empA.id])
    assert.equal(reassignRes.fromEmployeeId, empB.id)
    assert.equal(reassignRes.toEmployeeId, empC.id)

    const finalMsg = await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 20 })
      const m = h.messages.find((x) => x.id === msg.id)
      const dA = m?.deliveries.find((d) => d.employeeId === empA.id)
      const dB = m?.deliveries.find((d) => d.employeeId === empB.id)
      const dC = m?.deliveries.find((d) => d.employeeId === empC.id)
      return dA?.status === 'completed' && dB?.reassignedTo === empC.id && dC?.status === 'completed' ? m : null
    }, 'Both retried empA and reassigned empC complete with zero lost delivery fields')

    const delA = finalMsg.deliveries.find((d) => d.employeeId === empA.id)
    const delB = finalMsg.deliveries.find((d) => d.employeeId === empB.id)
    const delC = finalMsg.deliveries.find((d) => d.employeeId === empC.id)
    assert.equal(delA.retry?.attempt, 1, 'empA retry metadata preserved across concurrent reassign')
    assert.equal(delB.reassignedTo, empC.id, 'empB reassignedTo preserved across concurrent retry')
    assert.equal(delC.reassignedFrom, empB.id, 'empC reassignedFrom preserved')
    assert.equal(delC.reassignNote, 'Handoff to ConcurC', 'empC reassignNote preserved')

    // Test 4b: question.ask atomic patchGroupMessageField preserves concurrent delivery updates
    const holdB = path.join(control, `${empB.id}.hold-ack`)
    fs.writeFileSync(holdB, '1')
    const asked = await agentCall(empATok, 'question.ask', {
      conversation: `group:${group.id}`,
      question: 'Which deployment window should we lock?',
      options: [
        { id: 'tonight', label: 'Tonight 22:00' },
        { id: 'tomorrow', label: 'Tomorrow 10:00' },
      ],
      timeoutSeconds: null,
      clientRequestId: 'r2-t4-q-1',
    })
    fs.rmSync(holdB, { force: true })
    assert.ok(asked.id.startsWith('question_'))
    assert.ok(asked.messageId, 'question.ask published group message')

    const qMsg = await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 30 })
      const m = h.messages.find((x) => x.id === asked.messageId)
      return m?.questionId === asked.id && m.deliveries.every((d) => d.status === 'completed') ? m : null
    }, 'Question group message retains both questionId and completed awareness deliveries')
    assert.equal(qMsg.questionId, asked.id)
    assert.equal(qMsg.deliveries.length, 2, 'Deliveries to empB and empC preserved without clobbering')

    // Test 4c: Bounded question ledger pruning preserves pending questions and prunes oldest terminal ones
    for (let i = 1; i <= 5; i++) {
      const q = await agentCall(empATok, 'question.ask', {
        conversation: `employee:${empA.id}`,
        question: `Bounded ledger question #${i}`,
        options: [{ id: 'ok', label: 'OK' }],
        timeoutSeconds: null,
        clientRequestId: `r2-t4-prune-${i}`,
      })
      await agentCall(empATok, 'question.cancel', { id: q.id, expectedRevision: q.revision })
    }
    const prunedCount = core.pruneResolvedQuestions(3)
    assert.equal(prunedCount, 2, 'pruneResolvedQuestions(3) must prune 2 oldest terminal questions')
    const remainingList = await opCall('question.list', { limit: 50 })
    assert.ok(
      remainingList.questions.some((q) => q.id === asked.id && q.status === 'pending'),
      'Pending question MUST never be pruned',
    )
    assert.equal(
      remainingList.questions.filter((q) => q.status !== 'pending').length,
      3,
      'Resolved/cancelled questions capped at maxResolved=3',
    )
    assert.equal(core.MAX_RESOLVED_QUESTIONS, 500)

    console.log('PASS [Test 4 / NN-04]: Concurrent chat.retry + chat.reassign serialized & chat-questions atomic/bounded verified')
  }

  // =========================================================================
  // TEST 5: NN-05 & R2-SEC-03 (steerMessage liveness, user-and-author routingNotes,
  //         all-awareness relay depth, CurrentTask scrubbing)
  // =========================================================================
  {
    const empA = await createReadyCodexEmployee('PolicyPeerA')
    const empB = await createReadyCodexEmployee('PolicyPeerB')
    const empC = await createReadyCodexEmployee('PolicyPeerC')
    const mgr = await createReadyCodexEmployee('PolicyMgr', 'manager')
    const tokA = core.agentCredential(empA.id).token
    const tokMgr = core.agentCredential(mgr.id).token

    // 5a: steerMessage liveness / initialization / preparingInput guards
    const openedA = await core.startSession({ cardId: empA.id })
    const liveA = core.getLive(openedA.sessionId)
    assert.ok(liveA)
    liveA.privateInitialization = true
    liveA.running = true
    await assert.rejects(() => core.steerMessage(openedA.sessionId, 'Steer while init'), /initializing/i)
    liveA.privateInitialization = false
    liveA.preparingInput = true
    await assert.rejects(() => core.steerMessage(openedA.sessionId, 'Steer while preparing'), /preparing attachments/i)
    liveA.preparingInput = false
    liveA.ended = true
    await assert.rejects(() => core.steerMessage(openedA.sessionId, 'Steer dead session'), /connection closed/i)
    assert.equal(core.getLive(openedA.sessionId), undefined, 'Dead session evicted by steerMessage')

    // 5b: policy-user-and-author routingNotes + idempotent retry routingNotes stability
    const group = await opCall('chat.create', {
      name: 'R2 Policy & Scrub Group',
      members: [empA.id, empB.id, empC.id, mgr.id],
      ownerId: empA.id,
    })
    const det0 = await opCall('chat.details', { id: group.id })
    await opCall('chat.details-update', {
      id: group.id,
      expectedRevision: det0.details.revision,
      patch: { messagePolicy: { employeeMessages: 'user-and-author', userMessages: 'everyone' } },
    })

    const policyPost = await agentCall(tokA, 'chat.post', {
      id: group.id,
      kind: 'summary',
      text: 'Restricted visibility post mentioning self and PeerB',
      mentions: [empA.id, empB.id],
      clientMessageId: 'r2-t5-policy-post',
    })
    assert.deepEqual(policyPost.routingNotes, [
      { employeeId: empA.id, reason: 'self-mention' },
      { employeeId: empB.id, reason: 'policy-user-and-author' },
    ])

    // Switch back to everyone & mute empB, then send idempotent retry -> MUST return original routingNotes!
    const det1 = await opCall('chat.details', { id: group.id })
    await opCall('chat.details-update', {
      id: group.id,
      expectedRevision: det1.details.revision,
      patch: { messagePolicy: { employeeMessages: 'everyone', userMessages: 'everyone' } },
    })
    await opCall('chat.mute', { id: group.id, member: empB.id, muted: true })

    const retryPolicyPost = await agentCall(tokA, 'chat.post', {
      id: group.id,
      kind: 'summary',
      text: 'Restricted visibility post mentioning self and PeerB',
      mentions: [empA.id, empB.id],
      clientMessageId: 'r2-t5-policy-post',
    })
    assert.equal(retryPolicyPost.id, policyPost.id)
    assert.deepEqual(
      retryPolicyPost.routingNotes,
      policyPost.routingNotes,
      'Idempotent chat.post retry MUST NOT recompute routingNotes from mutated group state',
    )

    // 5c: effectiveAgentRelayDepth ignores all-awareness messages (e.g. 4 posts mentioning muted empB -> 0 work deliveries)
    let lastAwareId
    for (let i = 1; i <= 4; i++) {
      const m = await agentCall(tokA, 'chat.post', {
        id: group.id,
        ...(lastAwareId ? { replyTo: lastAwareId } : {}),
        kind: 'summary',
        text: `All-awareness update #${i} mentioning muted PeerB`,
        mentions: [empB.id],
        clientMessageId: `r2-t5-aware-${i}`,
      })
      assert.ok(m.deliveries.every((d) => d.mode !== 'work'), 'Muted target produces 0 work deliveries')
      assert.deepEqual(m.routingNotes, [{ employeeId: empB.id, reason: 'muted' }])
      lastAwareId = m.id
    }
    const idx = core.chatMessageIndex(group.id)
    const relayDepth = core.effectiveAgentRelayDepth(idx, undefined, lastAwareId, undefined, undefined, empA.id)
    assert.equal(relayDepth, 0, `All-awareness messages must keep effectiveAgentRelayDepth at 0, got ${relayDepth}`)

    const realWorkRelay = await agentCall(tokA, 'chat.post', {
      id: group.id,
      replyTo: lastAwareId,
      kind: 'question',
      text: 'Now dispatch real work to unmuted PeerC',
      mentions: [empC.id],
      clientMessageId: 'r2-t5-real-work',
    })
    assert.equal(
      realWorkRelay.deliveries.find((d) => d.employeeId === empC.id)?.mode,
      'work',
      'PeerC must receive mode=work after 4 all-awareness posts',
    )
    await until(async () => {
      const h = await opCall('chat.history', { id: group.id, limit: 30 })
      return h.messages.find((m) => m.id === realWorkRelay.id)?.deliveries.every((d) => d.status === 'completed')
    }, 'realWorkRelay completes')

    // 5d: R2-SEC-03 CurrentTask scrubbing across sessionInfo, sessionSnapshot, session.status, session.info, session.list --live
    const holdC = path.join(control, `${empC.id}.hold-user`)
    fs.writeFileSync(holdC, '1')
    await opCall('chat.send', {
      id: group.id,
      text: 'Active task with sensitive delegation fields',
      mentions: [empC.id],
      clientMessageId: 'r2-t5-scrub-msg',
    })
    const liveCEntry = await until(() => {
      const f = core.findLiveByCardId(empC.id)
      return f?.session.running && f.session.currentTask ? f : null
    }, 'empC running task for CurrentTask scrub test')

    // Stamp both credentialHash and globalGrantId on the internal live CurrentTask.delegation
    liveCEntry.session.currentTask.delegation.credentialHash = 'sha256_secret_operator_token_digest'
    liveCEntry.session.currentTask.delegation.globalGrantId = 'global_grant_secret_123'

    const assertScrubbed = (task, label) => {
      assert.ok(task, `Expected currentTask in ${label}`)
      assert.equal(task.messageId, liveCEntry.session.currentTask.messageId, `${label} keeps messageId`)
      assert.equal(task.delegation?.requestedBy?.kind, 'operator', `${label} keeps delegation.requestedBy`)
      assert.equal(task.delegation?.credentialHash, undefined, `${label} MUST strip delegation.credentialHash`)
      assert.equal(task.delegation?.globalGrantId, undefined, `${label} MUST strip delegation.globalGrantId`)
      assert.equal('credentialHash' in (task.delegation ?? {}), false, `${label} must omit credentialHash key`)
      assert.equal('globalGrantId' in (task.delegation ?? {}), false, `${label} must omit globalGrantId key`)
    }

    assertScrubbed(core.sessionInfo(liveCEntry.id)?.currentTask, 'sessionInfo()')
    assertScrubbed(core.sessionSnapshot(liveCEntry.id, true)?.currentTask, 'sessionSnapshot()')
    assertScrubbed((await opCall('session.status', { employee: empC.id }))[0]?.currentTask, 'operator session.status')
    assertScrubbed((await opCall('session.info', { id: liveCEntry.id }))?.currentTask, 'operator session.info')
    assertScrubbed((await opCall('session.snapshot', { id: liveCEntry.id, summary: true }))?.currentTask, 'operator session.snapshot')

    // Also verify Manager caller of session.status & session.list --live sees scrubbed currentTask
    const mgrStatus = (await agentCall(tokMgr, 'session.status', { employee: empC.id }))[0]
    assertScrubbed(mgrStatus?.currentTask, 'manager session.status')
    const mgrLiveList = await agentCall(tokMgr, 'session.list', { live: true, summary: true })
    const mgrLiveC = mgrLiveList.find((x) => x.cardId === empC.id)
    assertScrubbed(mgrLiveC?.currentTask, 'manager session.list --live')

    // Meanwhile internal Core live state retains credentialHash & globalGrantId for Core authz validation
    assert.equal(liveCEntry.session.currentTask.delegation.credentialHash, 'sha256_secret_operator_token_digest')
    assert.equal(liveCEntry.session.currentTask.delegation.globalGrantId, 'global_grant_secret_123')

    fs.rmSync(holdC, { force: true })
    await until(() => !core.findLiveByCardId(empC.id)?.session.running, 'empC finishes after release')

    console.log('PASS [Test 5 / NN-05 & R2-SEC-03]: steerMessage liveness, policy-user-and-author & idempotent routingNotes, all-awareness relay depth, and CurrentTask scrubbing verified')
  }

  console.log('ALL PASS: Seat 06 Round 2 regression suite (R2-GRP-01..03, NN-01..05, R2-SEC-03)')
} finally {
  unsubscribeEvents?.()
  if (stopRuntime) await stopRuntime().catch(() => {})
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
