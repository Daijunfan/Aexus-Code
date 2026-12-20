// Seat 05 Round 4 Regression Suite (R4-REL-02):
// 1. closeNativeCodexSession(id) during in-flight startNativeCodexSession / connect() mid-handshake (initialize)
//    aborts startup immediately, terminates child + grandchild tree, suppresses spurious onNativeCodexExit, and leaves sessions clean.
// 2. closeNativeCodexSession(id) during in-flight runNativeCodexTurn mid-handshake (model/list) aborts startup,
//    clears startingTurns + pendingSessionAborts, leaves zero stranded session, and permits immediate reconnect on same id.
// 3. Pre-aborted AbortSignal short-circuits connect() before spawning any child process or opening any executor;
//    beginPendingSession() contract & externalSignal forwarding verified directly.
// 4. Synchronous and asynchronous spawn failures after openCodexExecutor() (deleted employeeId throw, invalid\0binary sync throw,
//    and missing-codex-binary / invalid cwd ENOENT) always invoke executor.close() and release the loopback WebSocket port.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r4-05-')))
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
    await new Promise((r) => setTimeout(r, 20))
  }
  return !isPidAlive(pid)
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true
    await new Promise((r) => setTimeout(r, 15))
  }
  return fs.existsSync(filePath)
}

function checkPortClosed(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => {
      socket.destroy()
      resolve(true)
    })
  })
}

try {
  // Build test bundle with an instrumentation wrapper around src/main/codex-executor.ts
  // that delegates 100% to the real openCodexExecutor while tracking executor instances & close() calls.
  const executorRealPath = path.join(root, 'src/main/codex-executor.ts')
  const bundleOut = path.join(temp, 'seat-r4-05-bundle.cjs')

  await build({
    stdin: {
      contents: `
        export * from './src/main/codex-native'
        export {
          sessions,
          startingTurns,
          pendingSessionAborts,
          beginPendingSession,
        } from './src/main/codex-native-state'
        export { __executorRecords } from '__instrumented_executor_tracker__'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
    plugins: [
      {
        name: 'instrument-codex-executor',
        setup(b) {
          b.onResolve({ filter: /^__instrumented_executor_tracker__$/ }, () => ({
            path: 'tracker',
            namespace: 'exec-tracker',
          }))
          b.onLoad({ filter: /.*/, namespace: 'exec-tracker' }, () => ({
            contents: `export const __executorRecords = []`,
            loader: 'ts',
          }))
          b.onResolve({ filter: /^\.\/codex-executor$/ }, (args) => {
            if (args.namespace === 'exec-wrapper') {
              return { path: executorRealPath }
            }
            return { path: executorRealPath, namespace: 'exec-wrapper' }
          })
          b.onLoad({ filter: /.*/, namespace: 'exec-wrapper' }, () => ({
            contents: `
              import { codexControlCwd, openCodexExecutor as realOpenCodexExecutor } from './codex-executor'
              import { __executorRecords } from '__instrumented_executor_tracker__'
              export { codexControlCwd }
              export async function openCodexExecutor(target: any) {
                const real = await realOpenCodexExecutor(target)
                const parsed = new URL(real.url)
                const record = {
                  url: real.url,
                  port: Number(parsed.port),
                  closeCalls: 0,
                }
                __executorRecords.push(record)
                return {
                  ...real,
                  async close() {
                    record.closeCalls += 1
                    return real.close()
                  },
                }
              }
            `,
            resolveDir: path.join(root, 'src/main'),
            loader: 'ts',
          }))
        },
      },
    ],
  })

  const mod = await import(pathToFileURL(bundleOut).href)
  const ns = mod.default ?? mod

  const workspaceDir = path.join(temp, 'workspace')
  fs.mkdirSync(workspaceDir, { recursive: true })

  const initChildPidFile = path.join(temp, 'init-child.pid')
  const initGrandchildPidFile = path.join(temp, 'init-grandchild.pid')
  const modelListPidFile = path.join(temp, 'modellist-child.pid')
  const spawnedMarkerFile = path.join(temp, 'preaborted-spawned.marker')

  const fixtureCodexBin = path.join(temp, 'fixture-codex-r4-05.cjs')
  fs.writeFileSync(
    fixtureCodexBin,
    `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
const mode = process.env.R4_05_FIXTURE_MODE || 'normal'

if (mode === 'mark-spawn') {
  fs.writeFileSync(${JSON.stringify(spawnedMarkerFile)}, String(process.pid))
}

rl.on('line', (line) => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.id === undefined) return

  if (req.method === 'initialize') {
    if (mode === 'hold-initialize') {
      const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      fs.writeFileSync(${JSON.stringify(initGrandchildPidFile)}, String(sleeper.pid))
      fs.writeFileSync(${JSON.stringify(initChildPidFile)}, String(process.pid))
      return
    }
    return send({ id: req.id, result: { userAgent: 'r4-05-fixture' } })
  }

  if (req.method === 'config/read') {
    if (mode === 'hold-modellist') {
      return send({ id: req.id, result: { config: {} } })
    }
    return send({ id: req.id, result: { config: { model: 'gpt-6-luna' } } })
  }

  if (req.method === 'model/list') {
    if (mode === 'hold-modellist') {
      fs.writeFileSync(${JSON.stringify(modelListPidFile)}, String(process.pid))
      return
    }
    return send({
      id: req.id,
      result: { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', isDefault: true }], nextCursor: null },
    })
  }

  if (req.method === 'thread/start' || req.method === 'thread/resume') {
    return send({ id: req.id, result: { thread: { id: 'thread-r4-05', turns: [] } } })
  }
  if (req.method === 'thread/settings/update') {
    return send({ id: req.id, result: {} })
  }
  if (req.method === 'turn/start') {
    send({ id: req.id, result: { turn: { id: 'turn_r4_05', status: 'inProgress' } } })
    send({ method: 'turn/started', params: { threadId: 'thread-r4-05', turn: { id: 'turn_r4_05' } } })
    send({
      method: 'item/completed',
      params: {
        threadId: 'thread-r4-05',
        turnId: 'turn_r4_05',
        item: { id: 'msg_1', type: 'agentMessage', text: 'RECONNECTED_OK', phase: 'final_answer' },
      },
    })
    send({ method: 'turn/completed', params: { threadId: 'thread-r4-05', turn: { id: 'turn_r4_05', status: 'completed' } } })
  }
})
setInterval(() => {}, 1000)
`,
    { mode: 0o755 },
  )

  // ---------------------------------------------------------------------------
  // Test 1: closeNativeCodexSession(id) during startNativeCodexSession mid-initialize
  // ---------------------------------------------------------------------------
  {
    process.env.R4_05_FIXTURE_MODE = 'hold-initialize'
    const connId = 'conn_r4_05_init_race'
    let spuriousExitCalls = 0
    const unsubExit = ns.onNativeCodexExit(connId, () => {
      spuriousExitCalls += 1
    })

    const startPromise = ns.startNativeCodexSession(fixtureCodexBin, {
      connectionId: connId,
      prompt: '',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: () => {},
    })

    assert.equal(await waitForFile(initChildPidFile, 5000), true, 'Fixture child PID must be recorded during initialize')
    assert.equal(await waitForFile(initGrandchildPidFile, 5000), true, 'Fixture grandchild PID must be recorded')
    const childPid = Number(fs.readFileSync(initChildPidFile, 'utf8').trim())
    const grandchildPid = Number(fs.readFileSync(initGrandchildPidFile, 'utf8').trim())
    assert.equal(isPidAlive(childPid), true)
    assert.equal(isPidAlive(grandchildPid), true)
    assert.equal(ns.pendingSessionAborts.has(connId), true, 'pendingSessionAborts must track active startup')

    await ns.closeNativeCodexSession(connId)

    await assert.rejects(
      () => startPromise,
      /closed during startup|connection closed/i,
      'startNativeCodexSession must reject when closeNativeCodexSession aborts startup',
    )

    assert.equal(await waitForPidExit(childPid, 4000), true, 'Child process must terminate after closeNativeCodexSession')
    assert.equal(
      await waitForPidExit(grandchildPid, 4000),
      true,
      'Grandchild process must be reaped after closeNativeCodexSession',
    )
    assert.equal(ns.hasNativeCodexSession(connId), false, 'No stranded session may remain active')
    assert.equal(ns.sessions.has(connId), false, 'sessions map must not contain closed connectionId')
    assert.equal(ns.pendingSessionAborts.has(connId), false, 'pendingSessionAborts must be cleaned up')
    assert.equal(spuriousExitCalls, 0, 'Intentional startup close must not invoke onNativeCodexExit')
    unsubExit()
    pass('Test 1: closeNativeCodexSession during mid-initialize aborts startup, reaps child tree, and leaves sessions clean')
  }

  // ---------------------------------------------------------------------------
  // Test 2: closeNativeCodexSession(id) during runNativeCodexTurn mid-model/list + clean reconnect
  // ---------------------------------------------------------------------------
  {
    process.env.R4_05_FIXTURE_MODE = 'hold-modellist'
    const connId = 'conn_r4_05_modellist_race'
    const events = []
    const turnPromise = ns.runNativeCodexTurn(fixtureCodexBin, {
      connectionId: connId,
      prompt: 'RACE_ON_MODEL_LIST',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: (ev) => events.push(ev),
    })

    assert.equal(await waitForFile(modelListPidFile, 5000), true, 'Fixture must reach model/list')
    const modelListPid = Number(fs.readFileSync(modelListPidFile, 'utf8').trim())
    assert.equal(isPidAlive(modelListPid), true)

    await ns.closeNativeCodexSession(connId)
    await turnPromise

    assert.equal(await waitForPidExit(modelListPid, 4000), true, 'Child waiting on model/list must exit')
    assert.equal(ns.hasNativeCodexSession(connId), false, 'No session may be registered after close during model/list')
    assert.equal(ns.sessions.has(connId), false, 'sessions map must be empty for closed turn startup')
    assert.equal(ns.startingTurns.has(connId), false, 'startingTurns gate must be cleared')
    assert.equal(ns.pendingSessionAborts.has(connId), false, 'pendingSessionAborts must be cleared')

    // Reconnect immediately on the exact same connectionId in normal mode
    process.env.R4_05_FIXTURE_MODE = 'normal'
    const reconnectEvents = []
    await ns.runNativeCodexTurn(fixtureCodexBin, {
      connectionId: connId,
      prompt: 'RECONNECT_AFTER_ABORT',
      cwd: workspaceDir,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: (ev) => reconnectEvents.push(ev),
    })
    assert.equal(ns.hasNativeCodexSession(connId), true, 'Subsequent turn on same connectionId must connect cleanly')
    assert.ok(
      reconnectEvents.some((e) => e.kind === 'text' && e.text === 'RECONNECTED_OK'),
      'Subsequent turn must complete normally',
    )
    await ns.closeNativeCodexSession(connId)
    assert.equal(ns.hasNativeCodexSession(connId), false)
    pass('Test 2: closeNativeCodexSession during mid-model/list prevents stranded registration and allows clean reconnect')
  }

  // ---------------------------------------------------------------------------
  // Test 3: beginPendingSession helper & pre-aborted signal short-circuit before spawn
  // ---------------------------------------------------------------------------
  {
    const ext = new AbortController()
    const pending = ns.beginPendingSession('unit_pending_id', ext.signal)
    assert.equal(pending.isCancelled(), false)
    assert.equal(ns.pendingSessionAborts.get('unit_pending_id'), pending.controller)
    ext.abort(new Error('external-cancel'))
    assert.equal(pending.signal.aborted, true)
    assert.equal(pending.isCancelled(), true)
    pending.finish()
    assert.equal(ns.pendingSessionAborts.has('unit_pending_id'), false)

    const pending2 = ns.beginPendingSession('unit_pending_close')
    assert.equal(pending2.isCancelled(), false)
    // Calling closeNativeCodexSession cancels pending2; finish() resolves settlement
    const closePromise = ns.closeNativeCodexSession('unit_pending_close')
    assert.equal(pending2.isCancelled(), true)
    assert.equal(pending2.signal.aborted, true)
    pending2.finish()
    await closePromise
    assert.equal(ns.pendingSessionAborts.has('unit_pending_close'), false)

    // Pre-aborted signal passed to startNativeCodexSession must NEVER spawn child or open executor
    process.env.R4_05_FIXTURE_MODE = 'mark-spawn'
    fs.rmSync(spawnedMarkerFile, { force: true })
    const beforeExecutors = ns.__executorRecords.length
    const preAborted = new AbortController()
    preAborted.abort(new Error('pre-aborted-startup'))

    await assert.rejects(
      () =>
        ns.startNativeCodexSession(fixtureCodexBin, {
          connectionId: 'conn_preaborted',
          prompt: '',
          cwd: workspaceDir,
          remote: {
            hostId: 'h_pre',
            host: '127.0.0.1',
            port: 22,
            user: 'tester',
            os: 'linux',
            authType: 'agent',
            directory: '/tmp/remote',
          },
          sandbox: 'workspace-write',
          signal: preAborted.signal,
          onEvent: () => {},
        }),
      /pre-aborted-startup/,
    )
    assert.equal(fs.existsSync(spawnedMarkerFile), false, 'Pre-aborted signal must not spawn child process')
    assert.equal(ns.__executorRecords.length, beforeExecutors, 'Pre-aborted signal must not leak or open executor')
    assert.equal(ns.sessions.has('conn_preaborted'), false)
    pass('Test 3: beginPendingSession contract and pre-aborted signal zero-spawn/zero-executor short-circuit verified')
  }

  // ---------------------------------------------------------------------------
  // Test 4: Synchronous & asynchronous spawn failures after openCodexExecutor always call executor.close()
  // ---------------------------------------------------------------------------
  {
    const remoteTarget = {
      hostId: 'h_exec_leak_test',
      host: '127.0.0.1',
      port: 22,
      user: 'tester',
      os: 'linux',
      authType: 'agent',
      directory: '/tmp/remote-workspace',
    }

    // 4A. Synchronous throw inside spawnEmployeeProcess -> employeeProcessOptions('nonexistent-emp')
    const countBefore4A = ns.__executorRecords.length
    await assert.rejects(
      () =>
        ns.startNativeCodexSession(fixtureCodexBin, {
          connectionId: 'conn_exec_sync_emp_throw',
          employeeId: 'nonexistent_employee_r4_05',
          prompt: '',
          cwd: workspaceDir,
          remote: remoteTarget,
          sandbox: 'workspace-write',
          signal: new AbortController().signal,
          onEvent: () => {},
        }),
      /Employee no longer exists/,
    )
    assert.equal(ns.__executorRecords.length, countBefore4A + 1, 'openCodexExecutor must have been invoked (4A)')
    const rec4A = ns.__executorRecords[countBefore4A]
    assert.equal(rec4A.closeCalls, 1, 'executor.close() must run once on synchronous employeeProcessOptions throw')
    assert.equal(await checkPortClosed(rec4A.port), true, 'Executor loopback WebSocket port must be closed (4A)')
    assert.equal(ns.sessions.has('conn_exec_sync_emp_throw'), false)

    // 4B. Synchronous throw inside child_process.spawn (NUL byte in binary path -> ERR_INVALID_ARG_VALUE)
    const countBefore4B = ns.__executorRecords.length
    await assert.rejects(
      () =>
        ns.startNativeCodexSession('codex\0invalid-binary', {
          connectionId: 'conn_exec_sync_spawn_throw',
          prompt: '',
          cwd: workspaceDir,
          remote: remoteTarget,
          sandbox: 'workspace-write',
          signal: new AbortController().signal,
          onEvent: () => {},
        }),
      /null bytes|ERR_INVALID_ARG_VALUE/i,
    )
    assert.equal(ns.__executorRecords.length, countBefore4B + 1, 'openCodexExecutor must have been invoked (4B)')
    const rec4B = ns.__executorRecords[countBefore4B]
    assert.equal(rec4B.closeCalls, 1, 'executor.close() must run once on synchronous spawn ERR_INVALID_ARG_VALUE')
    assert.equal(await checkPortClosed(rec4B.port), true, 'Executor loopback WebSocket port must be closed (4B)')
    assert.equal(ns.sessions.has('conn_exec_sync_spawn_throw'), false)

    // 4C. Asynchronous ENOENT failure (missing-codex-binary) after openCodexExecutor
    const countBefore4C = ns.__executorRecords.length
    const missingBin = path.join(temp, 'missing-codex-binary-r4-05')
    await assert.rejects(
      () =>
        ns.startNativeCodexSession(missingBin, {
          connectionId: 'conn_exec_async_enoent',
          prompt: '',
          cwd: path.join(temp, 'nonexistent-cwd-r4-05'),
          remote: remoteTarget,
          sandbox: 'workspace-write',
          signal: new AbortController().signal,
          onEvent: () => {},
        }),
      /ENOENT|closed|stopped/i,
    )
    assert.equal(ns.__executorRecords.length, countBefore4C + 1, 'openCodexExecutor must have been invoked (4C)')
    const rec4C = ns.__executorRecords[countBefore4C]
    assert.equal(rec4C.closeCalls, 1, 'executor.close() must run once on missing-codex-binary ENOENT failure')
    assert.equal(await checkPortClosed(rec4C.port), true, 'Executor loopback WebSocket port must be closed (4C)')
    assert.equal(ns.sessions.has('conn_exec_async_enoent'), false)

    pass('Test 4: synchronous and asynchronous spawn failures after openCodexExecutor cleanly close executor and release port')
  }

  console.log(`\nALL ${checks.length} SEAT-R4-05 CHECKS PASSED`)
} finally {
  Object.keys(process.env).forEach((k) => {
    if (!(k in savedEnv)) delete process.env[k]
  })
  Object.assign(process.env, savedEnv)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
