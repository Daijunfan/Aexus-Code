// Round 6 — Seat 03 Regression Suite
// Covers: R6-REL-01
//   1) enqueueMessage defers dispatchQueued via queueMicrotask so enqueueMessage returns
//      synchronously while record.phase === 'queued' and entry is in pendingMessages;
//      synchronous / pre-commit inner sendMessage failures on idle text-only sessions
//      transition queued receipts & DM ledger to 'interrupted' (NEVER stranded in
//      'dispatching' / PRIVATE_SEND_UNCERTAIN).
//   2) handleDirectSend catch consults the live DM ledger state rather than the stale
//      frozen prepareDirectInput snapshot, never overwriting 'accepted' or 'interrupted'
//      DM entries with 'failed'.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r6-03-')))

const prevEnv = {
  AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
  AEXUS_BOT_HEADLESS: process.env.AEXUS_BOT_HEADLESS,
  AEXUS_BOT_HIDDEN: process.env.AEXUS_BOT_HIDDEN,
  AEXUS_BOT_DISABLE_LOCAL_APP_CREDS: process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS,
  AEXUS_BOT_DISABLE_BOT_SYNC: process.env.AEXUS_BOT_DISABLE_BOT_SYNC,
}

const unitHome = path.join(tempRoot, 'unit-home')
const unitWorkspace = path.join(tempRoot, 'unit-workspace')
fs.mkdirSync(unitHome, { recursive: true })
fs.mkdirSync(unitWorkspace, { recursive: true })

process.env.AEXUS_BOT_HOME = unitHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_HIDDEN = '1'
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'
process.env.AEXUS_BOT_DISABLE_BOT_SYNC = '1'

let f = null
let checks = 0
function pass(label) {
  checks += 1
  console.log(`PASS [${checks}] ${label}`)
}

const driverFaultFile = path.join(tempRoot, 'fault-driver-send-sync')
const preDriverFaultFile = path.join(tempRoot, 'fault-before-driver-send')

try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempRoot, 'node_modules'), 'dir')

  // ===========================================================================
  // 1. Real isolated Core E2E: direct.send(mode='enqueue') on idle session
  //    with synchronous inner dispatch failures & first-turn errors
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
    plugins: [
      {
        name: 'seat-r6-03-send-fault-injection',
        setup(build) {
          build.onLoad({ filter: /src[\\/]main[\\/]sessions\.ts$/ }, (args) => {
            const source = fs.readFileSync(args.path, 'utf8')
            const driverCall = 's.driver.send(prompt,images,taskId)'
            const preDriverCall = 'const engineText=nativeControl?'
            assert.ok(source.includes(driverCall), 'Expected s.driver.send call site in sessions.ts')
            assert.ok(source.includes(preDriverCall), 'Expected engineText preparation site in sessions.ts')
            const patched =
              `import { existsSync as __r6Exists, unlinkSync as __r6Unlink } from 'node:fs'\n` +
              source
                .replace(
                  preDriverCall,
                  `if (__r6Exists(${JSON.stringify(preDriverFaultFile)})) { __r6Unlink(${JSON.stringify(preDriverFaultFile)}); throw new Error('Simulated pre-driver continueDelivery sync failure') }\n      ` +
                    preDriverCall,
                )
                .replace(
                  driverCall,
                  `if (__r6Exists(${JSON.stringify(driverFaultFile)})) { __r6Unlink(${JSON.stringify(driverFaultFile)}); throw new Error('Simulated driver.send sync rejection on idle turn') }\n    ` +
                    driverCall,
                )
            return { loader: 'ts', contents: patched }
          })
        },
      },
    ],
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
  const receiptRecords = (employeeId) => {
    const p = path.join(f.env.AEXUS_BOT_HOME, 'message-receipts', `${employeeId}.json`)
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {}
  }
  const findReceiptByKey = (employeeId, hashedOrRawKey) =>
    Object.values(receiptRecords(employeeId)).find((r) => r.clientMessageId === hashedOrRawKey)
  const waitIdle = (id) => f.until(async () => !(await f.status(id)).busy, `employee ${id} idle`)

  const emp = await f.create('R6Seat03Target')
  // Warm/open idle session first so session is already live and idle with text-only local input
  await rpc('session.open', { cardId: emp.id })
  await waitIdle(emp.id)

  // 1a. Idle session, mode: 'enqueue', text-only local input, s.driver.send throws synchronously
  {
    fs.writeFileSync(driverFaultFile, '')
    const clientMessageId = 'r6-03-idle-driver-sync-fail-1'
    const res = await f.request(null, 'direct.send', {
      employee: emp.id,
      mode: 'enqueue',
      text: 'IDLE_TEXT_ONLY_DRIVER_THROW',
      clientMessageId,
    })

    // Must NEVER fail with PRIVATE_SEND_UNCERTAIN: either returns queued before background transition
    // or rejects cleanly as PRIVATE_SEND_INTERRUPTED once queued dispatch settles.
    if (res.ok) {
      assert.equal(res.data.status, 'queued', 'Clean return must report queued status')
    } else {
      assert.notEqual(
        res.code,
        'PRIVATE_SEND_UNCERTAIN',
        `Must never throw PRIVATE_SEND_UNCERTAIN (got ${res.code}: ${res.error})`,
      )
      assert.equal(res.code, 'PRIVATE_SEND_INTERRUPTED')
    }

    await f.until(async () => {
      const row = (await directItems(emp.id)).find((i) => i.text === 'IDLE_TEXT_ONLY_DRIVER_THROW')
      return row?.delivery?.state === 'interrupted'
    }, 'DM ledger settles to interrupted after idle driver.send synchronous failure')

    const allReceipts = Object.values(receiptRecords(emp.id))
    assert.equal(
      allReceipts.some((r) => r.phase === 'dispatching'),
      false,
      'No private-send-receipts record may remain stranded in phase="dispatching"',
    )

    const dmRow = (await directItems(emp.id)).find((i) => i.text === 'IDLE_TEXT_ONLY_DRIVER_THROW')
    assert.ok(dmRow, 'DM entry persisted')
    assert.equal(
      dmRow.delivery?.state,
      'interrupted',
      "DM ledger must transition cleanly to 'interrupted' (never overwritten with 'failed')",
    )

    await deny(
      'direct.send-status',
      { employee: emp.id, clientMessageId },
      'PRIVATE_SEND_INTERRUPTED',
    )

    // Retry with same clientMessageId must also report PRIVATE_SEND_INTERRUPTED and keep 'interrupted'
    await deny(
      'direct.send',
      {
        employee: emp.id,
        mode: 'enqueue',
        text: 'IDLE_TEXT_ONLY_DRIVER_THROW',
        clientMessageId,
      },
      'PRIVATE_SEND_INTERRUPTED',
    )
    const dmRowAfterRetry = (await directItems(emp.id)).find((i) => i.id === dmRow.id)
    assert.equal(dmRowAfterRetry?.delivery?.state, 'interrupted')

    pass("R6-REL-01(1a): Idle mode='enqueue' with sync driver.send throw never strands 'dispatching'/PRIVATE_SEND_UNCERTAIN and settles DM ledger to 'interrupted'")
  }

  // 1b. Idle session, mode: 'enqueue', text-only local input, continueDelivery throws before invokeDriverSend
  {
    fs.writeFileSync(preDriverFaultFile, '')
    const clientMessageId = 'r6-03-idle-predriver-sync-fail-1'
    const res = await f.request(null, 'direct.send', {
      employee: emp.id,
      mode: 'enqueue',
      text: 'IDLE_TEXT_ONLY_PREDRIVER_THROW',
      clientMessageId,
    })

    if (res.ok) {
      assert.equal(res.data.status, 'queued')
    } else {
      assert.equal(res.code, 'PRIVATE_SEND_INTERRUPTED')
    }

    await f.until(async () => {
      const row = (await directItems(emp.id)).find((i) => i.text === 'IDLE_TEXT_ONLY_PREDRIVER_THROW')
      return row?.delivery?.state === 'interrupted'
    }, 'DM ledger settles to interrupted after pre-driver continueDelivery failure')

    assert.equal(
      Object.values(receiptRecords(emp.id)).some((r) => r.phase === 'dispatching'),
      false,
      'Pre-driver continueDelivery throw must never strand receipt in phase="dispatching"',
    )
    await deny(
      'direct.send-status',
      { employee: emp.id, clientMessageId },
      'PRIVATE_SEND_INTERRUPTED',
    )

    pass("R6-REL-01(1b): Idle mode='enqueue' pre-driver continueDelivery throw transitions cleanly to 'interrupted'")
  }

  // 1c. Verify session.enqueue with clientMessageId on idle session also never strands 'dispatching'
  {
    fs.writeFileSync(driverFaultFile, '')
    const clientMessageId = 'r6-03-session-enqueue-idle-fail-1'
    const res = await f.request(null, 'session.enqueue', {
      employee: emp.id,
      text: 'IDLE_SESSION_ENQUEUE_DRIVER_THROW',
      clientMessageId,
    })
    if (!res.ok) {
      assert.equal(res.code, 'PRIVATE_SEND_INTERRUPTED')
    }
    await f.until(() => {
      const rec = findReceiptByKey(emp.id, clientMessageId)
      return rec?.phase === 'interrupted'
    }, 'session.enqueue receipt settles to interrupted')
    const rec = findReceiptByKey(emp.id, clientMessageId)
    assert.equal(rec?.phase, 'interrupted')

    // Subsequent healthy direct.send(mode='enqueue') on the same idle session succeeds cleanly
    const healthy = await rpc('direct.send', {
      employee: emp.id,
      mode: 'enqueue',
      text: 'IDLE_HEALTHY_AFTER_FAULTS',
      clientMessageId: 'r6-03-idle-healthy-after-1',
    })
    assert.equal(healthy.sent, true)
    assert.ok(['accepted', 'queued'].includes(healthy.status))
    await waitIdle(emp.id)
    const healthyRow = (await directItems(emp.id)).find((i) => i.id === healthy.directMessageId)
    assert.equal(healthyRow?.delivery?.state, 'accepted')

    pass("R6-REL-01(1c): session.enqueue receipt settles to 'interrupted' on sync driver failure and session recovers cleanly for subsequent direct.send")
  }

  await f.close()
  f = null

  // ===========================================================================
  // 2. Deterministic Unit Verification:
  //    - enqueueMessage returns synchronously while record.phase === 'queued'
  //    - handleDirectSend catch never overwrites 'accepted' or 'interrupted'
  //      DM ledger entries with 'failed'
  // ===========================================================================
  const unitEntry = path.join(tempRoot, 'seat-r6-03-unit-entry.ts')
  const unitBundle = path.join(tempRoot, 'seat-r6-03-unit-bundle.cjs')
  fs.writeFileSync(
    unitEntry,
    `
export {
  enqueueMessage,
  getLive,
  privateSendQueued,
  queuedMessages,
  setEmitter,
  startSession,
  closeAll,
} from ${JSON.stringify(path.join(root, 'src/main/sessions.ts'))}
export {
  lookupPrivateSendReceipt,
  withPrivateSendReceipt,
} from ${JSON.stringify(path.join(root, 'src/main/private-send-receipts.ts'))}
export { handleDirectSend } from ${JSON.stringify(path.join(root, 'src/main/server-follow.ts'))}
export {
  directHistory,
  directSendKey,
  flushAllPendingDirectMessages,
  readDirectStateReadOnly,
} from ${JSON.stringify(path.join(root, 'src/main/direct-messages.ts'))}
export { operatorContext, withCaller } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}
export { patchSession, updateStore } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
export { readyInitialization } from ${JSON.stringify(path.join(root, 'src/main/initialization-state.ts'))}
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

  // Provide deterministic codex fixture binary & isolated CODEX_HOME for startSession in unitHome
  const unitControl = path.join(tempRoot, 'unit-fixture-control')
  fs.mkdirSync(unitControl, { recursive: true })
  fs.writeFileSync(path.join(unitControl, 'release-all'), '')
  process.env.CODEX_BIN = path.join(root, 'test/fixtures/initialization-codex.cjs')
  process.env.CODEX_HOME = path.join(tempRoot, 'unit-codex')
  process.env.AC_INIT_FIXTURE = unitControl
  process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = unitWorkspace
  const mod = require(unitBundle)
  const op = mod.operatorContext()
  const runAsOp = (fn) => mod.withCaller(op, fn)

  const unitEmpId = 'emp_r6_03_unit'
  const empWs = path.join(unitWorkspace, 'emp-r6-03')
  fs.mkdirSync(empWs, { recursive: true })
  runAsOp(() => {
    mod.updateStore((store) => {
      store.preferences = {
        ...(store.preferences ?? {}),
        centralizedWorkspacesRoot: unitWorkspace,
      }
      store.sessions.push({
        id: unitEmpId,
        title: 'Unit Ledger Guard Employee',
        engine: 'codex',
        kind: 'worker',
        workspaceMode: 'local',
        cwd: empWs,
        createdAt: Date.now(),
        managementRole: 'employee',
        accessMode: 'trusted',
        permissionMode: 'bypassPermissions',
        thinking: false,
        initialization: mod.readyInitialization({ mode: 'local', docsVerified: true }),
      })
    })
  })

  // 2a. Direct enqueueMessage synchronous return contract: phase === 'queued' before microtask dispatchQueued
  {
    const opened = await runAsOp(() => mod.startSession({ cardId: unitEmpId }))
    const liveSession = mod.getLive(opened.sessionId)
    assert.ok(liveSession, 'Expected live session')
    assert.equal(liveSession.running, false, 'Expected idle live session')

    const origDriverSend = liveSession.driver.send.bind(liveSession.driver)
    let driverSendCalls = 0
    liveSession.driver.send = () => {
      driverSendCalls += 1
      throw new Error('Unit synchronous driver.send rejection')
    }

    let phaseRightAfterEnqueue = null
    let queueLenRightAfterEnqueue = 0
    let isQueuedRightAfterEnqueue = false

    await assert.rejects(
      () =>
        runAsOp(() =>
          mod.withPrivateSendReceipt(
            unitEmpId,
            { text: 'SYNC_ENQUEUE_PHASE_CHECK', clientMessageId: 'unit-sync-phase-1' },
            async (attempt) => {
              const queuedEntry = mod.enqueueMessage(
                opened.sessionId,
                'SYNC_ENQUEUE_PHASE_CHECK',
                [],
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                [],
                attempt,
                'messages',
              )
              phaseRightAfterEnqueue = attempt.phase
              queueLenRightAfterEnqueue = mod.queuedMessages(opened.sessionId).length
              isQueuedRightAfterEnqueue = mod.privateSendQueued(unitEmpId, queuedEntry.id)
              assert.equal(driverSendCalls, 0, 'dispatchQueued must not run synchronously inside enqueueMessage')
            },
            mod.privateSendQueued,
          ),
        ),
      (err) => err?.code === 'PRIVATE_SEND_INTERRUPTED',
    )

    assert.equal(phaseRightAfterEnqueue, 'queued', "enqueueMessage must return with attempt.phase === 'queued'")
    assert.equal(queueLenRightAfterEnqueue, 1, 'enqueueMessage must keep entry in pendingMessages synchronously')
    assert.equal(isQueuedRightAfterEnqueue, true, 'privateSendQueued must return true synchronously upon enqueueMessage return')
    assert.equal(driverSendCalls, 1, 'Deferred microtask dispatched sendMessage once')

    liveSession.driver.send = origDriverSend
    await mod.closeAll()
    pass("R6-REL-01(2a): enqueueMessage returns synchronously with phase === 'queued' before microtask dispatchQueued runs")
  }

  // 2b. handleDirectSend catch NEVER overwrites 'accepted' DM ledger entry with 'failed'
  {
    let capturedDmId = null
    await assert.rejects(
      () =>
        runAsOp(() =>
          mod.handleDirectSend(
            {
              employee: unitEmpId,
              mode: 'send',
              text: 'ACCEPTED_THEN_POST_THROW',
              clientMessageId: 'unit-accepted-guard-1',
            },
            unitEmpId,
            op,
            async (_req, _args, _target, _caller, privateSend) => {
              capturedDmId = privateSend.directMessageId
              privateSend.dispatching('task_acc_guard_1')
              privateSend.accepted('task_acc_guard_1')
              throw new Error('Post-acceptance downstream error')
            },
          ),
        ),
      /Post-acceptance downstream error/,
    )

    assert.ok(capturedDmId, 'Captured directMessageId')
    const rawEntry = mod.readDirectStateReadOnly(unitEmpId).entries.find((e) => e.id === capturedDmId)
    assert.equal(
      rawEntry?.delivery?.state,
      'accepted',
      "handleDirectSend catch must NEVER overwrite an 'accepted' DM entry with 'failed'",
    )
    const historyItem = runAsOp(() => mod.directHistory({ employee: unitEmpId, limit: 50 })).items.find(
      (i) => i.id === capturedDmId,
    )
    assert.equal(historyItem?.delivery?.state, 'accepted')
    pass("R6-REL-01(2b): handleDirectSend catch preserves 'accepted' DM ledger entry when rejection occurs after decorated.accepted")
  }

  // 2c. handleDirectSend catch NEVER overwrites 'interrupted' DM ledger entry with 'failed'
  //     when rejection occurs after decorated.failed (with queueId) with a non-PRIVATE_SEND_INTERRUPTED error
  {
    let capturedDmId = null
    await assert.rejects(
      () =>
        runAsOp(() =>
          mod.handleDirectSend(
            {
              employee: unitEmpId,
              mode: 'enqueue',
              text: 'INTERRUPTED_VIA_QUEUED_FAILED_THEN_THROW',
              clientMessageId: 'unit-interrupted-guard-1',
            },
            unitEmpId,
            op,
            async (_req, _args, _target, _caller, privateSend) => {
              capturedDmId = privateSend.directMessageId
              privateSend.queued('q_guard_1')
              privateSend.failed(new Error('Queued pre-turn failure'))
              // Throw a plain Error (code !== 'PRIVATE_SEND_INTERRUPTED')
              throw new Error('Plain wrapper error after decorated.failed')
            },
          ),
        ),
      /Plain wrapper error after decorated.failed/,
    )

    assert.ok(capturedDmId, 'Captured directMessageId')
    const rawEntry = mod.readDirectStateReadOnly(unitEmpId).entries.find((e) => e.id === capturedDmId)
    assert.equal(
      rawEntry?.delivery?.state,
      'interrupted',
      "handleDirectSend catch must NEVER overwrite an 'interrupted' DM entry with 'failed'",
    )
    pass("R6-REL-01(2c): handleDirectSend catch preserves 'interrupted' DM ledger entry after decorated.failed(with queueId)")
  }

  // 2d. handleDirectSend catch transitions queued DM entry to 'interrupted' (matching receipt)
  //     even if dispatchAuthorized throws raw error after decorated.queued without calling decorated.failed
  {
    let capturedDmId = null
    await assert.rejects(
      () =>
        runAsOp(() =>
          mod.handleDirectSend(
            {
              employee: unitEmpId,
              mode: 'enqueue',
              text: 'QUEUED_THEN_RAW_THROW',
              clientMessageId: 'unit-queued-raw-throw-1',
            },
            unitEmpId,
            op,
            async (_req, _args, _target, _caller, privateSend) => {
              capturedDmId = privateSend.directMessageId
              privateSend.queued('q_raw_throw_1')
              throw new Error('Raw throw right after queued')
            },
          ),
        ),
      /Raw throw right after queued/,
    )

    const rawEntry = mod.readDirectStateReadOnly(unitEmpId).entries.find((e) => e.id === capturedDmId)
    assert.equal(
      rawEntry?.delivery?.state,
      'interrupted',
      "Queued entry that is no longer in pendingMessages transitions to 'interrupted' to match receipt ledger",
    )
    assert.throws(
      () =>
        runAsOp(() =>
          mod.lookupPrivateSendReceipt(
            unitEmpId,
            mod.directSendKey('unit-queued-raw-throw-1'),
            mod.privateSendQueued,
          ),
        ),
      (err) => err?.code === 'PRIVATE_SEND_INTERRUPTED',
    )
    pass("R6-REL-01(2d): handleDirectSend catch keeps DM ledger & receipt ledger consistent ('interrupted') on post-queue throw")
  }

  await mod.flushAllPendingDirectMessages()
  console.log(`ALL ${checks} SEAT-03 ROUND 6 REGRESSION CHECKS PASSED`)
} finally {
  if (f) {
    await f.close().catch(() => {})
  }
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  delete process.env.CODEX_BIN
  delete process.env.CODEX_HOME
  delete process.env.AC_INIT_FIXTURE
  delete process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
