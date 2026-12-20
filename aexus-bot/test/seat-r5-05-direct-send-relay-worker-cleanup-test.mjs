// Round 5 — Seat 05 Regression Suite
// Covers: R5-REL-04 (direct.send steer attachment guard, interrupted receipt retry, queued dispatch failure parity),
//         R5-REL-07 (relay-dispatch appendRound/updateRound throw cleanup of activeRuns, runBuffers & AbortSignal),
//         R5-REL-08a (native-worker-state update(..., true) & closeEntry/stopWorker timer cleanup).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r5-05-')))

const prevEnv = {
  AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
  AEXUS_BOT_HEADLESS: process.env.AEXUS_BOT_HEADLESS,
  AEXUS_BOT_HIDDEN: process.env.AEXUS_BOT_HIDDEN,
  AEXUS_BOT_DISABLE_LOCAL_APP_CREDS: process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS,
  AEXUS_BOT_DISABLE_BOT_SYNC: process.env.AEXUS_BOT_DISABLE_BOT_SYNC,
}

const unitHome = path.join(tempRoot, 'unit-home')
const workerWorkspace = path.join(tempRoot, 'worker-workspace')
fs.mkdirSync(unitHome, { recursive: true })
fs.mkdirSync(workerWorkspace, { recursive: true })

process.env.AEXUS_BOT_HOME = unitHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_HIDDEN = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'
process.env.AEXUS_BOT_DISABLE_BOT_SYNC = '1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createTrackedAbortController() {
  const ac = new AbortController()
  const signal = ac.signal
  let activeListeners = 0
  const tracked = new Set()
  const origAdd = signal.addEventListener.bind(signal)
  const origRemove = signal.removeEventListener.bind(signal)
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

let f = null
let checks = 0
function pass(label) {
  checks += 1
  console.log(`PASS [${checks}] ${label}`)
}

try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempRoot, 'node_modules'), 'dir')

  // ===========================================================================
  // 1. R5-REL-04: Real isolated Core E2E tests for direct.send & receipts
  // ===========================================================================
  const daemonBundle = path.join(tempRoot, 'daemon.cjs')
  await esbuild({
    entryPoints: [path.join(root, 'src/main/daemon.ts')],
    outfile: daemonBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  f = await fixtureCore({}, daemonBundle)

  const rpc = async (cmd, args = {}, auth = null) => {
    const res = await f.request(auth, cmd, args)
    assert.equal(res.ok, true, `${cmd} failed: ${res.error}`)
    return res.data
  }
  const deny = async (cmd, args = {}, expectedCode = undefined, auth = null) => {
    const res = await f.request(auth, cmd, args)
    assert.equal(res.ok, false, `${cmd} expected rejection`)
    if (expectedCode !== undefined) {
      assert.equal(res.code, expectedCode, `Expected code ${expectedCode}, got ${res.code} (${res.error})`)
    }
    return res
  }
  const directItems = async (employeeId) =>
    (await rpc('direct.history', { employee: employeeId, limit: 200 })).items
  const hold = (id) => fs.writeFileSync(path.join(f.control, `${id}.hold-user`), '')
  const release = (id) => fs.rmSync(path.join(f.control, `${id}.hold-user`), { force: true })
  const waitIdle = (id) => f.until(async () => !(await f.status(id)).busy, `employee ${id} idle`)

  const emp = await f.create('DirectSendReliabilityTarget')
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
  fs.writeFileSync(path.join(emp.cwd, 'sample.png'), Buffer.from(pngBase64, 'base64'))
  fs.writeFileSync(path.join(emp.cwd, 'sample.txt'), 'attachment payload')

  // 1a. direct.send with mode: 'steer' and attachments rejects cleanly and NEVER leaves DM stuck in 'preparing'
  {
    const errImg = await deny('direct.send', {
      employee: emp.id,
      mode: 'steer',
      text: 'Steer with image',
      images: ['sample.png'],
      clientMessageId: 'steer-att-img-1',
    })
    assert.match(errImg.error, /Queue attachments instead of steering them/)

    const errFile = await deny('direct.send', {
      employee: emp.id,
      mode: 'steer',
      text: 'Steer with file',
      files: ['sample.txt'],
      clientMessageId: 'steer-att-file-1',
    })
    assert.match(errFile.error, /Queue attachments instead of steering them/)

    const itemsAfterSteerAtt = await directItems(emp.id)
    assert.equal(
      itemsAfterSteerAtt.some((item) => item.delivery?.state === 'preparing'),
      false,
      'direct.send mode: steer with attachments must never leave a DM entry in preparing state',
    )
    assert.equal(itemsAfterSteerAtt.length, 0, 'Rejected pre-validation steer attachment creates no orphan DM entry')
    pass("R5-REL-04(a): direct.send mode='steer' with attachments rejects without leaving DM stuck in 'preparing'")
  }

  // 1b. Pre-queue 'preparing' failure (mode: 'send' while busy) records 'failed' and allows clean retry
  {
    hold(emp.id)
    await rpc('session.send', { employee: emp.id, text: 'BUSY_HOLDER_1' })
    await f.until(async () => (await f.status(emp.id)).busy, 'emp busy for pre-queue failure check')

    const busyFail = await deny('direct.send', {
      employee: emp.id,
      mode: 'send',
      text: 'PRE_QUEUE_BUSY_SEND',
      clientMessageId: 'dm-prequeue-busy-1',
    })
    assert.match(busyFail.error, /busy/i)

    const itemsDuringBusy = await directItems(emp.id)
    const preQueueEntry = itemsDuringBusy.find((i) => i.text === 'PRE_QUEUE_BUSY_SEND')
    assert.ok(preQueueEntry, 'DM entry created for attempted mode=send')
    assert.equal(preQueueEntry.delivery?.state, 'failed', 'Pre-queue failure records failed state in direct.history')
    assert.equal(
      await rpc('direct.send-status', { employee: emp.id, clientMessageId: 'dm-prequeue-busy-1' }),
      undefined,
      'Pre-queue rejected receipt returns undefined from direct.send-status so caller can retry',
    )

    release(emp.id)
    await waitIdle(emp.id)

    const retried = await rpc('direct.send', {
      employee: emp.id,
      mode: 'send',
      text: 'PRE_QUEUE_BUSY_SEND',
      clientMessageId: 'dm-prequeue-busy-1',
    })
    assert.equal(retried.status, 'accepted')
    await waitIdle(emp.id)
    const afterRetryEntry = (await directItems(emp.id)).find((i) => i.id === preQueueEntry.id)
    assert.equal(afterRetryEntry?.delivery?.state, 'accepted')
    pass("R5-REL-04(b): Pre-queue failure records 'failed' and transitions cleanly to 'accepted' on retry")
  }

  // 1c. Retrying an interrupted clientMessageId preserves 'interrupted' (never overwrites with 'failed')
  {
    hold(emp.id)
    await rpc('session.send', { employee: emp.id, text: 'BUSY_HOLDER_2' })
    await f.until(async () => (await f.status(emp.id)).busy, 'emp busy for dequeue interrupt check')

    const queuedDm = await rpc('direct.send', {
      employee: emp.id,
      mode: 'enqueue',
      text: 'CANCELLED_QUEUED_DM',
      clientMessageId: 'dm-interrupted-keep-1',
    })
    assert.equal(queuedDm.status, 'queued')
    const sessionId = (await f.status(emp.id)).sessionId
    await rpc('session.dequeue', { id: sessionId, messageId: queuedDm.queueId })

    let dmRow = (await directItems(emp.id)).find((i) => i.id === queuedDm.directMessageId)
    assert.equal(dmRow?.delivery?.state, 'interrupted', 'Dequeued DM transitions to interrupted')
    await deny(
      'direct.send-status',
      { employee: emp.id, clientMessageId: 'dm-interrupted-keep-1' },
      'PRIVATE_SEND_INTERRUPTED',
    )

    // Retry direct.send with the same interrupted clientMessageId
    await deny(
      'direct.send',
      {
        employee: emp.id,
        mode: 'enqueue',
        text: 'CANCELLED_QUEUED_DM',
        clientMessageId: 'dm-interrupted-keep-1',
      },
      'PRIVATE_SEND_INTERRUPTED',
    )

    dmRow = (await directItems(emp.id)).find((i) => i.id === queuedDm.directMessageId)
    assert.equal(
      dmRow?.delivery?.state,
      'interrupted',
      "Retrying an interrupted clientMessageId must preserve 'interrupted' instead of overwriting with 'failed'",
    )

    release(emp.id)
    await waitIdle(emp.id)
    pass("R5-REL-04(c): Retrying interrupted clientMessageId preserves 'interrupted' delivery state")
  }

  // 1d. Queued dispatch failure yields consistent 'interrupted' terminal state across direct.send-status & direct.history
  {
    const transientFile = path.join(emp.cwd, 'vanishing-queued.txt')
    fs.writeFileSync(transientFile, 'exists when queued, disappears before dispatch')

    hold(emp.id)
    await rpc('session.send', { employee: emp.id, text: 'BUSY_HOLDER_3' })
    await f.until(async () => (await f.status(emp.id)).busy, 'emp busy for queued dispatch failure check')

    const queuedMissing = await rpc('direct.send', {
      employee: emp.id,
      mode: 'enqueue',
      text: 'QUEUED_DISPATCH_FAIL_DM',
      files: ['vanishing-queued.txt'],
      clientMessageId: 'dm-queued-dispatch-fail-1',
    })
    assert.equal(queuedMissing.status, 'queued')

    // Remove the workspace file while message is still queued, then release active turn
    fs.rmSync(transientFile, { force: true })
    release(emp.id)

    await f.until(async () => {
      const row = (await directItems(emp.id)).find((i) => i.id === queuedMissing.directMessageId)
      return row?.delivery?.state && row.delivery.state !== 'queued'
    }, 'queued DM reaches terminal state after missing file dispatch error')
    await waitIdle(emp.id)

    const historyRow = (await directItems(emp.id)).find((i) => i.id === queuedMissing.directMessageId)
    assert.equal(
      historyRow?.delivery?.state,
      'interrupted',
      "Queued dispatch failure must record 'interrupted' in direct.history to match receipt ledger",
    )
    await deny(
      'direct.send-status',
      { employee: emp.id, clientMessageId: 'dm-queued-dispatch-fail-1' },
      'PRIVATE_SEND_INTERRUPTED',
    )

    // Also confirm retrying this clientMessageId keeps 'interrupted'
    await deny(
      'direct.send',
      {
        employee: emp.id,
        mode: 'enqueue',
        text: 'QUEUED_DISPATCH_FAIL_DM',
        files: ['vanishing-queued.txt'],
        clientMessageId: 'dm-queued-dispatch-fail-1',
      },
      'PRIVATE_SEND_INTERRUPTED',
    )
    const historyRowAfterRetry = (await directItems(emp.id)).find((i) => i.id === queuedMissing.directMessageId)
    assert.equal(historyRowAfterRetry?.delivery?.state, 'interrupted')
    pass("R5-REL-04(d): Queued dispatch failure records consistent 'interrupted' state across direct.history & direct.send-status")
  }

  // 1e. Preserve private-send-receipts.ts:65 invariant for session.enqueue queued attachment failure (phase === 'interrupted')
  {
    const sessionTransient = path.join(emp.cwd, 'vanishing-session-queued.txt')
    fs.writeFileSync(sessionTransient, 'queued session file')

    hold(emp.id)
    await rpc('session.send', { employee: emp.id, text: 'BUSY_HOLDER_4' })
    await f.until(async () => (await f.status(emp.id)).busy, 'emp busy for session.enqueue receipt check')

    const enqRes = await rpc('session.enqueue', {
      employee: emp.id,
      text: 'SESSION_QUEUE_FILE_REMOVED',
      files: ['vanishing-session-queued.txt'],
      clientMessageId: 'session-queued-file-gone-1',
    })
    assert.equal(enqRes.status, 'queued')

    fs.rmSync(sessionTransient, { force: true })
    release(emp.id)

    const receiptFile = path.join(f.env.AEXUS_BOT_HOME, 'message-receipts', `${emp.id}.json`)
    await f.until(() => {
      const all = JSON.parse(fs.readFileSync(receiptFile, 'utf8'))
      const rec = Object.values(all).find((v) => v.clientMessageId === 'session-queued-file-gone-1')
      return rec?.phase === 'interrupted'
    }, 'session.enqueue missing attachment transitions receipt phase to interrupted')
    await waitIdle(emp.id)

    await deny(
      'session.send',
      {
        employee: emp.id,
        text: 'SESSION_QUEUE_FILE_REMOVED',
        files: ['vanishing-session-queued.txt'],
        clientMessageId: 'session-queued-file-gone-1',
      },
      'PRIVATE_SEND_INTERRUPTED',
    )
    pass("R5-REL-04(e): private-send-receipts.ts:65 preserves phase='interrupted' & PRIVATE_SEND_INTERRUPTED on session.enqueue failure")
  }

  await f.close()
  f = null

  // ===========================================================================
  // Bundle target modules for deterministic unit verification of R5-REL-07 & R5-REL-08a
  // ===========================================================================
  const unitEntry = path.join(tempRoot, 'seat-r5-05-unit-entry.ts')
  const unitBundle = path.join(tempRoot, 'seat-r5-05-unit-bundle.cjs')
  fs.writeFileSync(
    unitEntry,
    `
export { sendToCharactersImpl } from ${JSON.stringify(path.join(root, 'src/main/chats/relay-dispatch.ts'))}
export { getFollowSnapshotImpl } from ${JSON.stringify(path.join(root, 'src/main/chats/relay-run-buffers.ts'))}
export { withCaller, operatorContext } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
export {
  entries as workerEntries,
  hydrate as hydrateWorker,
  get as getWorker,
  update as updateWorker,
  closeEntry as closeWorkerEntry,
  setWorkerEmitter,
} from ${JSON.stringify(path.join(root, 'src/main/native-worker-state.ts'))}
export { createWorker, stopWorker } from ${JSON.stringify(path.join(root, 'src/main/native-worker-lifecycle.ts'))}
export { workerDeltaFile } from ${JSON.stringify(path.join(root, 'src/main/native-worker-history.ts'))}
`,
    'utf8',
  )

  await esbuild({
    entryPoints: [unitEntry],
    outfile: unitBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const mod = require(unitBundle)

  // ===========================================================================
  // 2. R5-REL-07: relay-dispatch cleanup when appendRound / updateRound throws
  // ===========================================================================
  {
    const makeMockRelayContext = ({ failAppendOnCharId = null, failUpdateRound = false } = {}) => {
      const chars = new Map([
        [
          'cc_alpha',
          {
            id: 'cc_alpha',
            name: 'Alpha',
            providerId: 'fixture',
            rounds: [
              {
                id: 'cr_failed_prev',
                prompt: 'old prompt',
                attachments: [],
                assistantText: '',
                status: 'error',
                error: 'prior failure',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            ],
          },
        ],
        [
          'cc_beta',
          {
            id: 'cc_beta',
            name: 'Beta',
            providerId: 'fixture',
            rounds: [],
          },
        ],
      ])
      const events = []
      const ctx = {
        config: { attachmentsDir: path.join(tempRoot, 'chats-att') },
        adapters: [{ id: 'fixture', name: 'Fixture' }],
        activeRuns: new Map(),
        runBuffers: new Map(),
        sending: new Map(),
        nativeSending: new Map(),
        researchPlans: new Map(),
        nativeDrivers: new Map(),
        logger: { log: () => {}, error: () => {} },
        emitEvent: (channel, payload) => events.push({ channel, payload }),
        _isTransportConnected: () => true,
        _isFixtureProvider: () => true,
        _useNativeDriver: () => false,
        _withCharacterLock: async (_id, fn) => fn(),
        composerScope: (id) => id,
        fixtureDriver: {
          runPrompt: async () => ({ fullText: 'fixture ok', currentUrl: null }),
        },
        store: {
          get: (id) => {
            const found = chars.get(id)
            if (!found) throw new Error(`Unknown character ${id}`)
            return found
          },
          getOptional: (id) => chars.get(id) ?? null,
          appendRound: async (charId, round) => {
            if (failAppendOnCharId === charId) {
              throw new Error(`Simulated appendRound failure on ${charId}`)
            }
            const c = chars.get(charId)
            c.rounds.push({ ...round })
          },
          updateRound: async (charId, roundId, patch) => {
            if (failUpdateRound) {
              throw new Error(`Simulated updateRound failure on ${charId}/${roundId}`)
            }
            const c = chars.get(charId)
            const idx = c.rounds.findIndex((r) => r.id === roundId)
            if (idx >= 0) c.rounds[idx] = { ...c.rounds[idx], ...patch }
          },
          update: async () => {},
        },
      }
      return { ctx, chars, events }
    }

    // 2a. Multi-character send where appendRound succeeds on cc_alpha then throws on cc_beta
    {
      const { ctx, chars } = makeMockRelayContext({ failAppendOnCharId: 'cc_beta' })
      const tracked = createTrackedAbortController()

      await assert.rejects(
        () =>
          mod.sendToCharactersImpl(ctx, {
            characterIds: ['cc_alpha', 'cc_beta'],
            prompt: 'Hello multi-char failure',
            signal: tracked.signal,
            async: true,
          }),
        /Simulated appendRound failure on cc_beta/,
      )

      assert.equal(ctx.activeRuns.size, 0, 'ctx.activeRuns must be empty after appendRound throw')
      assert.equal(
        [...ctx.runBuffers.values()].some((b) => b.status === 'running'),
        false,
        'No runBuffer may remain in status="running" after appendRound throw',
      )
      assert.equal(
        tracked.getActiveListenerCount(),
        0,
        'AbortSignal listener must be removed when appendRound throws',
      )
      const alphaLastRound = chars.get('cc_alpha').rounds.at(-1)
      assert.equal(
        alphaLastRound.status,
        'error',
        'Previously persisted sibling round must be settled out of streaming on setup failure',
      )
      const snap = mod.getFollowSnapshotImpl(ctx, { characterId: 'cc_alpha' })
      assert.equal(snap.active, false, 'chats.follow snapshot must not report stuck active run')
    }

    // 2b. Single-character regenerate where updateRound throws
    {
      const { ctx } = makeMockRelayContext({ failUpdateRound: true })
      const tracked = createTrackedAbortController()

      await assert.rejects(
        () =>
          mod.sendToCharactersImpl(ctx, {
            characterIds: ['cc_alpha'],
            prompt: 'Retry failed round',
            branchAction: 'regenerate',
            regeneratedFromRoundId: 'cr_failed_prev',
            signal: tracked.signal,
          }),
        /Simulated updateRound failure/,
      )

      assert.equal(ctx.activeRuns.size, 0, 'ctx.activeRuns must be empty after updateRound throw')
      assert.equal(
        [...ctx.runBuffers.values()].some((b) => b.status === 'running'),
        false,
        'No runBuffer may remain in status="running" after updateRound throw',
      )
      assert.equal(
        tracked.getActiveListenerCount(),
        0,
        'AbortSignal listener must be removed when updateRound throws',
      )
    }

    pass('R5-REL-07: relay-dispatch cleans up activeRuns, runBuffers, sibling rounds & AbortSignal on store errors')
  }

  // ===========================================================================
  // 3. R5-REL-08a: native-worker-state timer & saveTimer cleanup on immediate update & stopWorker(id, true)
  // ===========================================================================
  {
    const runAsOp = (fn) => mod.withCaller(mod.operatorContext(), fn)
    const emittedWorkerIds = []
    mod.setWorkerEmitter((id) => {
      if (id) emittedWorkerIds.push(id)
    })

    const created = runAsOp(() =>
      mod.createWorker({
        engine: 'codex',
        title: 'Timer Cleanup Worker',
        cwd: workerWorkspace,
      }),
    )
    const record = runAsOp(() => mod.getWorker(created.id))
    const entry = mod.hydrateWorker(record)

    // 3a. Arm timers via non-immediate update, then verify update(id, entry, true) clears both
    mod.updateWorker(created.id, entry, false)
    assert.ok(entry.timer !== undefined, 'Expected 60ms timer armed by update(..., false)')
    assert.ok(entry.saveTimer !== undefined, 'Expected 1000ms saveTimer armed by update(..., false)')

    mod.updateWorker(created.id, entry, true)
    assert.equal(entry.timer, undefined, 'update(..., true) must clear entry.timer')
    assert.equal(entry.saveTimer, undefined, 'update(..., true) must clear entry.saveTimer')

    // 3b. Arm timers again via non-immediate update, then call stopWorker(id, true)
    mod.updateWorker(created.id, entry, false)
    assert.ok(entry.timer !== undefined, 'Expected 60ms timer re-armed before stopWorker')
    assert.ok(entry.saveTimer !== undefined, 'Expected 1000ms saveTimer re-armed before stopWorker')

    await runAsOp(() => mod.stopWorker(created.id, true))
    assert.equal(entry.timer, undefined, 'stopWorker(id, true) / closeEntry must clear entry.timer')
    assert.equal(entry.saveTimer, undefined, 'stopWorker(id, true) / closeEntry must clear entry.saveTimer')
    assert.equal(mod.workerEntries.has(created.id), false, 'Removed worker entry deleted from entries map')

    // Clear recorded events and wait >1.1s to prove neither 60ms timer nor 1000ms saveTimer fires post-stop
    emittedWorkerIds.length = 0
    const deltaPath = mod.workerDeltaFile(created.id)
    fs.rmSync(deltaPath, { force: true })

    await sleep(1150)

    assert.equal(
      emittedWorkerIds.filter((id) => id === created.id).length,
      0,
      'Zero post-stop changed(id) notifications may fire after stopWorker(id, true)',
    )
    assert.equal(
      fs.existsSync(deltaPath),
      false,
      'Zero post-stop streaming delta JSONL writes may fire after stopWorker(id, true)',
    )

    mod.setWorkerEmitter(undefined)
    pass('R5-REL-08a: update(..., true) and stopWorker(id, true) clear entry.timer & entry.saveTimer with zero post-stop emissions')
  }

  console.log(`ALL ${checks} SEAT-05 REGRESSION CHECKS PASSED`)
} finally {
  if (f) {
    await f.close().catch(() => {})
  }
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
