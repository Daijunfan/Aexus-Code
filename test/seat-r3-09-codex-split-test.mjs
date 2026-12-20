// Seat 09 Round 3 Regression Suite:
// 1. Module LOC (<= 600 LOC, barrel <= 140 LOC), readStoreReadOnly hygiene, & zero-cycle architecture gate
// 2. Barrel export parity across all 10 public exports of src/main/codex-native.ts
// 3. onNativeCodexExit (idle death vs intentional close + stale unsubscribe guard), forkNativeCodexWorker,
//    AbortController terminateTree (child + grandchild cleanup before turnId), and maxLineBytes overflow + startingTurns cleanup
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r3-09-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const isolatedHome = path.join(temp, 'app-home')
fs.mkdirSync(isolatedHome, { recursive: true })
const savedEnv = { ...process.env }
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.CODEX_HOME = path.join(temp, 'codex-home')
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true })

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

async function waitForPidExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !isPidAlive(pid)
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return fs.existsSync(filePath)
}

try {
  // ---------------------------------------------------------------------------
  // Test 1: Module LOC, readStoreReadOnly hygiene, and zero runtime cycles
  // ---------------------------------------------------------------------------
  {
    const expectedModules = [
      { rel: 'src/main/codex-native.ts', maxLoc: 140 },
      { rel: 'src/main/codex-native-types.ts', maxLoc: 600 },
      { rel: 'src/main/codex-native-state.ts', maxLoc: 600 },
      { rel: 'src/main/codex-native-events.ts', maxLoc: 600 },
      { rel: 'src/main/codex-native-connection.ts', maxLoc: 600 },
    ]
    const discovered = fs
      .readdirSync(path.join(root, 'src/main'))
      .filter((name) => /^codex-native(?:-[a-z0-9-]+)?\.ts$/.test(name))
      .map((name) => `src/main/${name}`)
      .sort()

    assert.deepEqual(
      discovered,
      expectedModules.map((m) => m.rel).sort(),
      'All codex-native split modules must match expected set',
    )

    for (const { rel, maxLoc } of expectedModules) {
      const full = path.join(root, rel)
      const content = fs.readFileSync(full, 'utf8')
      const loc = content.replace(/\n$/, '').split('\n').length
      assert.ok(loc <= maxLoc, `${rel} must be <= ${maxLoc} LOC (got ${loc})`)
      assert.ok(loc <= 600, `${rel} must be <= 600 LOC (got ${loc})`)
      assert.ok(!/\breadStore\s*\(/.test(content), `${rel} must use readStoreReadOnly() instead of readStore()`)
    }

    const archRaw = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
      cwd: root,
      encoding: 'utf8',
    })
    const archJson = JSON.parse(archRaw)
    assert.deepEqual(archJson.after.cycles, [], 'architecture-boundaries-test must report cycles: []')
    pass('Test 1: codex-native modules satisfy LOC limits (<= 600 LOC, entry <= 140 LOC), hygiene, and cycles: []')
  }

  // ---------------------------------------------------------------------------
  // Test 2: Barrel Export Parity
  // ---------------------------------------------------------------------------
  const bundleOut = path.join(temp, 'seat-r3-09-bundle.cjs')
  await build({
    entryPoints: [path.join(root, 'src/main/codex-native.ts')],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const codexNative = await import(pathToFileURL(bundleOut).href)
  const ns = codexNative.default ?? codexNative
  {
    const requiredExports = [
      'nativeExecutionConfig',
      'hasNativeCodexSession',
      'nativeCodexBusy',
      'nativeCodexPid',
      'onNativeCodexExit',
      'closeNativeCodexSession',
      'nativeCodexRequest',
      'forkNativeCodexWorker',
      'runNativeCodexTurn',
      'startNativeCodexSession',
    ]
    for (const name of requiredExports) {
      assert.equal(typeof ns[name], 'function', `Expected function export ${name} on codex-native.ts`)
    }
    const cfg = ns.nativeExecutionConfig()
    assert.ok(Array.isArray(cfg) && cfg.includes('mcp_servers={}'), 'nativeExecutionConfig() must return CLI flags')
    pass('Test 2: codex-native.ts preserves all 10 public exports with exact function contracts')
  }

  // ---------------------------------------------------------------------------
  // Test 3: onNativeCodexExit, forkNativeCodexWorker, terminateTree on abort, & maxLineBytes overflow
  // ---------------------------------------------------------------------------
  {
    const workspaceDir = path.join(temp, 'workspace')
    fs.mkdirSync(workspaceDir, { recursive: true })
    const abortGrandchildPidFile = path.join(temp, 'abort-grandchild.pid')
    const abortChildPidFile = path.join(temp, 'abort-child.pid')

    const fixtureCodexBin = path.join(temp, 'fixture-codex-r3-09.cjs')
    fs.writeFileSync(
      fixtureCodexBin,
      `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
const threadId = 'thread-r3-09-main'

rl.on('line', (line) => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.id === undefined) return
  if (req.method === 'initialize') {
    return send({ id: req.id, result: { userAgent: 'r3-09-fixture' } })
  }
  if (req.method === 'config/read') {
    return send({ id: req.id, result: { config: { model: 'gpt-6-luna' } } })
  }
  if (req.method === 'model/list') {
    return send({
      id: req.id,
      result: { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', isDefault: true }], nextCursor: null },
    })
  }
  if (req.method === 'thread/start' || req.method === 'thread/resume') {
    return send({ id: req.id, result: { thread: { id: threadId, turns: [] } } })
  }
  if (req.method === 'thread/fork') {
    return send({ id: req.id, result: { thread: { id: 'thread-r3-09-forked' } } })
  }
  if (req.method === 'thread/name/set') {
    return send({ id: req.id, result: {} })
  }
  if (req.method === 'thread/settings/update') {
    return send({ id: req.id, result: {} })
  }
  if (req.method === 'turn/steer') {
    return send({ id: req.id, result: { steered: true, expectedTurnId: req.params?.expectedTurnId, threadId: req.params?.threadId } })
  }
  if (req.method === 'turn/start') {
    const promptText = (req.params?.input ?? []).map((x) => x.text || '').join('')
    if (promptText.includes('STEER_GATE_TEST')) {
      setTimeout(() => {
        send({ id: req.id, result: { turn: { id: 'turn_steerable', status: 'inProgress' } } })
        send({ method: 'turn/started', params: { threadId, turn: { id: 'turn_steerable' } } })
        setTimeout(() => {
          send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_steerable', status: 'completed' } } })
        }, 120)
      }, 60)
      return
    }
    if (promptText.includes('THREAD_CLOSED_TEST')) {
      send({ id: req.id, result: { turn: { id: 'turn_closing', status: 'inProgress' } } })
      send({ method: 'turn/started', params: { threadId, turn: { id: 'turn_closing' } } })
      setTimeout(() => {
        send({ method: 'thread/closed', params: { threadId } })
      }, 30)
      return
    }
    if (promptText.includes('SERVER_REQ_RESOLVE_TEST')) {
      send({ id: req.id, result: { turn: { id: 'turn_srvreq', status: 'inProgress' } } })
      send({ method: 'turn/started', params: { threadId, turn: { id: 'turn_srvreq' } } })
      send({
        id: 'srv_req_42',
        method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId: 'turn_srvreq', command: 'echo hi' },
      })
      setTimeout(() => {
        send({ method: 'serverRequest/resolved', params: { threadId, requestId: 'srv_req_42' } })
        send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_srvreq', status: 'completed' } } })
      }, 40)
      return
    }
    if (promptText.includes('HOLD_BEFORE_TURN_ID')) {
      const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      fs.writeFileSync(${JSON.stringify(abortChildPidFile)}, String(process.pid))
      fs.writeFileSync(${JSON.stringify(abortGrandchildPidFile)}, String(sleeper.pid))
      // Deliberately hold without returning turn.id so abort exercises terminateTree(child, false)
      return
    }
    if (promptText.includes('OVERFLOW_STDOUT')) {
      send({ id: req.id, result: { turn: { id: 'turn_overflow', status: 'inProgress' } } })
      send({ method: 'turn/started', params: { threadId, turn: { id: 'turn_overflow' } } })
      // Emit 17 MiB without newline (> 16 MiB DEFAULT_MAX_PROTOCOL_LINE_BYTES)
      const chunk = Buffer.alloc(1024 * 1024, 0x58)
      for (let i = 0; i < 17; i++) process.stdout.write(chunk)
      return
    }
    send({ id: req.id, result: { turn: { id: 'turn_ok', status: 'inProgress' } } })
    send({ method: 'turn/started', params: { threadId, turn: { id: 'turn_ok' } } })
    send({
      method: 'item/agentMessage/delta',
      params: { threadId, turnId: 'turn_ok', itemId: 'msg_1', delta: 'HELLO_' },
    })
    send({
      method: 'item/completed',
      params: {
        threadId,
        turnId: 'turn_ok',
        item: { id: 'msg_1', type: 'agentMessage', text: 'HELLO_WORLD', phase: 'final_answer' },
      },
    })
    send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_ok', status: 'completed' } } })
  }
})
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )

    // 3A. Complete a normal turn, fork worker, test stale unsubscribe guard, idle death callback, & intentional close
    const connIdle = 'conn_idle_r3_09'
    const turnEvents = []
    await ns.runNativeCodexTurn(fixtureCodexBin, {
      connectionId: connIdle,
      prompt: 'NORMAL_TURN',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: (ev) => turnEvents.push(ev),
    })

    assert.equal(ns.hasNativeCodexSession(connIdle), true)
    assert.equal(ns.nativeCodexBusy(connIdle), false)
    assert.ok(turnEvents.some((e) => e.kind === 'thread' && e.threadId === 'thread-r3-09-main'))
    assert.ok(turnEvents.some((e) => e.kind === 'input-receipt' && e.stage === 'delivered'))
    assert.ok(turnEvents.some((e) => e.kind === 'input-receipt' && e.stage === 'read'))
    assert.ok(turnEvents.some((e) => e.kind === 'text-delta' && e.text === 'HELLO_'))
    assert.ok(turnEvents.some((e) => e.kind === 'text' && e.text === 'HELLO_WORLD'))

    const forked = await ns.forkNativeCodexWorker(connIdle, 'Forked Worker', workspaceDir)
    assert.equal(forked.nativeSessionId, 'thread-r3-09-forked')

    let staleCalls = 0
    const exitReasons = []
    const unsubStale = ns.onNativeCodexExit(connIdle, () => {
      staleCalls++
    })
    const unsubActive = ns.onNativeCodexExit(connIdle, (reason) => {
      exitReasons.push(reason)
    })
    // Calling stale unsubscribe must NOT remove the newer active handler
    unsubStale()

    const idlePid = ns.nativeCodexPid(connIdle)
    assert.ok(Number.isInteger(idlePid) && idlePid > 0)
    process.kill(idlePid, 'SIGKILL')

    for (let i = 0; i < 100 && exitReasons.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(staleCalls, 0)
    assert.equal(exitReasons.length, 1, 'onNativeCodexExit must fire once on unexpected idle child death')
    assert.ok(exitReasons[0].length > 0)
    assert.equal(ns.hasNativeCodexSession(connIdle), false)
    unsubActive()

    // Intentional close via closeNativeCodexSession MUST NOT invoke onNativeCodexExit
    const connIntentional = 'conn_intentional_r3_09'
    let intentionalExitCalls = 0
    await ns.startNativeCodexSession(fixtureCodexBin, {
      connectionId: connIntentional,
      prompt: '',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: () => {},
    })
    assert.equal(ns.hasNativeCodexSession(connIntentional), true)
    const intentionalPid = ns.nativeCodexPid(connIntentional)
    ns.onNativeCodexExit(connIntentional, () => {
      intentionalExitCalls++
    })
    await ns.closeNativeCodexSession(connIntentional)
    assert.equal(await waitForPidExit(intentionalPid, 4000), true)
    assert.equal(ns.hasNativeCodexSession(connIntentional), false)
    assert.equal(intentionalExitCalls, 0, 'Intentional closeNativeCodexSession must not trigger onNativeCodexExit')
    ns.onNativeCodexExit(connIntentional)
    pass('Test 3A: turn events, forkNativeCodexWorker, stale unsubscribe guard, idle exit notification, and intentional close verified')

    // 3B. Abort before turnId arrives exercises terminateTree(child, false) and reaps both child and grandchild
    const connAbort = 'conn_abort_r3_09'
    const abortCtrl = new AbortController()
    const abortEvents = []
    const turnPromise = ns.runNativeCodexTurn(fixtureCodexBin, {
      connectionId: connAbort,
      prompt: 'HOLD_BEFORE_TURN_ID',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: abortCtrl.signal,
      onEvent: (ev) => abortEvents.push(ev),
    })

    assert.equal(await waitForFile(abortGrandchildPidFile, 5000), true, 'Fixture grandchild PID file must appear')
    const abortChildPid = Number(fs.readFileSync(abortChildPidFile, 'utf8').trim())
    const abortGrandchildPid = Number(fs.readFileSync(abortGrandchildPidFile, 'utf8').trim())
    assert.equal(isPidAlive(abortGrandchildPid), true)

    abortCtrl.abort()
    await turnPromise

    assert.equal(await waitForPidExit(abortChildPid, 5000), true, 'Aborted child process must terminate')
    assert.equal(
      await waitForPidExit(abortGrandchildPid, 5000),
      true,
      'Aborted grandchild process must be reaped via terminateTree',
    )
    assert.equal(
      abortEvents.filter((e) => e.kind === 'notice' && e.level === 'error').length,
      0,
      'Aborted turn must not emit error notice',
    )
    assert.equal(ns.hasNativeCodexSession(connAbort), false)
    pass('Test 3B: abort before turnId terminates both child and background grandchild cleanly via terminateTree')

    // 3C. maxLineBytes overflow (>16 MiB single line without newline) fails cleanly & clears sessions/startingTurns
    const connOverflow = 'conn_overflow_r3_09'
    const overflowEvents = []
    await ns.runNativeCodexTurn(fixtureCodexBin, {
      connectionId: connOverflow,
      prompt: 'OVERFLOW_STDOUT',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: (ev) => overflowEvents.push(ev),
    })

    const errorNotice = overflowEvents.find((e) => e.kind === 'notice' && e.level === 'error')
    assert.ok(errorNotice, 'maxLineBytes overflow must surface an error notice')
    assert.match(errorNotice.text, /exceeded maximum length|stopped/i)
    assert.equal(ns.hasNativeCodexSession(connOverflow), false)

    // Confirm startingTurns gate was cleaned up (no 15s hang on turn/steer)
    const steerStart = Date.now()
    await assert.rejects(
      () => ns.nativeCodexRequest(connOverflow, 'turn/steer', { input: [] }),
      /当前没有已连接的 Codex 会话/,
    )
    assert.ok(Date.now() - steerStart < 2000, 'startingTurns gate must be cleared immediately in finally')
    pass('Test 3C: maxLineBytes overflow fails closed without OOM/hang and releases sessions & startingTurns')

    // 3D. startingTurns turn/steer gate, thread/closed state accessor reset + reload, and serverRequest/resolved cancellation
    const connSteer = 'conn_steer_r3_09'
    const steerTurnPromise = ns.runNativeCodexTurn(fixtureCodexBin, {
      connectionId: connSteer,
      prompt: 'STEER_GATE_TEST',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: () => {},
    })
    // Dispatch turn/steer immediately while connect() + turn/start are still starting
    const steerResult = await ns.nativeCodexRequest(connSteer, 'turn/steer', {
      input: [{ type: 'text', text: 'FOLLOW_UP' }],
    })
    assert.deepEqual(steerResult, {
      steered: true,
      expectedTurnId: 'turn_steerable',
      threadId: 'thread-r3-09-main',
    })
    await steerTurnPromise

    // thread/closed resets loaded/working/turnId via ctx setters and allows subsequent turn recovery on same connection
    const closedEvents = []
    await ns.runNativeCodexTurn(fixtureCodexBin, {
      connectionId: connSteer,
      prompt: 'THREAD_CLOSED_TEST',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: (ev) => closedEvents.push(ev),
    })
    assert.ok(
      closedEvents.some((e) => e.kind === 'notice' && e.level === 'error' && e.text.includes('原生会话已关闭')),
      'thread/closed must reject active turn with session-closed notice',
    )
    assert.equal(ns.nativeCodexBusy(connSteer), false)
    assert.equal(ns.hasNativeCodexSession(connSteer), true)

    // Next turn on same connection checks serverRequest/resolved aborting incoming approval request
    let observedReqSignalAborted = false
    const recoverEvents = []
    await ns.runNativeCodexTurn(fixtureCodexBin, {
      connectionId: connSteer,
      prompt: 'SERVER_REQ_RESOLVE_TEST',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: (ev) => recoverEvents.push(ev),
      onRequest: (_method, _params, reqSignal) =>
        new Promise((resolve) => {
          reqSignal.addEventListener(
            'abort',
            () => {
              observedReqSignalAborted = true
              resolve({ decision: 'cancelled' })
            },
            { once: true },
          )
        }),
    })
    assert.equal(observedReqSignalAborted, true, 'serverRequest/resolved must abort pending incoming request signal')
    assert.ok(recoverEvents.some((e) => e.kind === 'input-receipt' && e.stage === 'read'))
    await ns.closeNativeCodexSession(connSteer)
    pass('Test 3D: startingTurns steer gate, thread/closed accessor reset + reload, and serverRequest/resolved verified')
  }

  console.log(`\nALL ${checks.length} SEAT-R3-09 CHECKS PASSED`)
} finally {
  Object.keys(process.env).forEach((k) => {
    if (!(k in savedEnv)) delete process.env[k]
  })
  Object.assign(process.env, savedEnv)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
