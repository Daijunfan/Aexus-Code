// Seat 06 Round 6 Regression Suite (R6-ENG-02, R6-ENG-03):
// 1. R6-ENG-02 (pi-client.ts): createJsonlRpcClient onError is wired to options.onError and emits
//    redacted { type: 'process_error', error } via options.onEvent even when the Pi child process
//    does not exit (e.g. malformed RPC JSON or non-exiting stream error), without emitting spurious
//    process_error on intentional close().
// 2. R6-ENG-02 (pi-runtime.ts & worker-runtime.ts): when Pi acks `prompt` and then emits invalid JSON
//    (either delayed or in the same stdout chunk) or encounters a stream error without exiting,
//    openPi rejects `settled`, settles `state.finished`, clears `state.running`, reaps the broken
//    Pi child process, and invokes `host.onEnded` cleanly instead of hanging forever.
// 3. R6-ENG-03 (codex-native-connection.ts): `closeInternal` wraps worker teardown in `try/finally`
//    so `lines.close()`, `requests.clearTimers()`, and `closeExecutor()` always execute and close
//    the loopback WebSocketServer even when `closeWorkerProcesses` rejects.
// 4. R6-ENG-03 (codex-native-connection.ts): pre-turn `abort()` while `working === false`
//    (e.g. hung `thread/start` / `environment/info` on a SIGTERM-ignoring process) triggers the 2s
//    `killTimer` `close()` escalation instead of waiting for the 30s RPC timeout.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { writeNativeProfiles } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r6-06-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const isolatedHome = path.join(temp, 'app-home')
fs.mkdirSync(isolatedHome, { recursive: true })
const savedEnv = { ...process.env }
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_HIDDEN = '1'
process.env.CODEX_HOME = path.join(temp, 'codex-home')
process.env.PI_CODING_AGENT_DIR = path.join(temp, 'native-pi')
process.env.DSH_HOME = path.join(temp, 'native-deepseek')
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true })
writeNativeProfiles(process.env, { engines: ['pi'] })
process.env.DEEPSEEK_API_KEY = 'fixture-r6-06-secret-key-998877'

const unhandledRejections = []
const uncaughtExceptions = []
const onUnhandledRejection = (reason) => {
  unhandledRejections.push(reason)
}
const onUncaughtException = (error) => {
  uncaughtExceptions.push(error)
}
process.on('unhandledRejection', onUnhandledRejection)
process.on('uncaughtException', onUncaughtException)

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

async function waitForPidExit(pid, timeoutMs = 4500) {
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
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, 'utf8').trim()
      if (text.length > 0) return text
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for file: ${filePath}`)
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

async function waitForPortClosed(port, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await checkPortClosed(port)) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return checkPortClosed(port)
}

async function withTimeout(promise, timeoutMs, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const spawnedPidsForCleanup = new Set()

try {
  const executorRealPath = path.join(root, 'src/main/codex-executor.ts')
  const workerProcessesRealPath = path.join(root, 'src/main/worker-processes.ts')
  const protocolLinesRealPath = path.join(root, 'src/main/protocol-lines.ts')
  const mockClaudeSdk = path.join(temp, 'mock-claude-sdk.mjs')
  fs.writeFileSync(
    mockClaudeSdk,
    `export function createSdkMcpServer(cfg) { return cfg }
export function tool(name, description, schema, handler) { return { name, description, schema, handler } }
export async function forkSession(id) { return { sessionId: id + '-fork' } }
export async function deleteSession() {}
export function query() { throw new Error('Mock Claude SDK unused in Seat 06') }
`,
  )

  const bundleOut = path.join(temp, 'seat-r6-06-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export { piClient } from './src/main/engines/pi-client'
        export { openPi } from './src/main/engines/pi-runtime'
        export { openWorkerRuntime } from './src/main/engines/worker-runtime'
        export { connect as connectCodexNative } from './src/main/codex-native-connection'
        export {
          runNativeCodexTurn,
          startNativeCodexSession,
          closeNativeCodexSession,
          hasNativeCodexSession,
        } from './src/main/codex-native'
        export { writeStore, readStoreReadOnly } from './src/main/store'
        export {
          __r6Hooks,
          __executorRecords,
          __requestMapRecords,
          __linesRecords,
        } from '__seat_r6_06_instrumentation__'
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
        name: 'seat-r6-06-instrumentation',
        setup(b) {
          b.onLoad({ filter: /src\/main\/engines\/claude-sdk\.ts$/ }, () => ({
            contents: `export function claudeSdkPath(){return ${JSON.stringify(mockClaudeSdk)}}
export function exposeClaudeSdk(){}
export async function loadClaudeSdk(){return import(${JSON.stringify(pathToFileURL(mockClaudeSdk).href)})}`,
            loader: 'ts',
          }))
          b.onResolve({ filter: /^__seat_r6_06_instrumentation__$/ }, () => ({
            path: 'instrumentation',
            namespace: 'r6-06-tracker',
          }))
          b.onLoad({ filter: /.*/, namespace: 'r6-06-tracker' }, () => ({
            contents: `
              export const __r6Hooks = {
                failCloseWorkerProcesses: null as null | (() => Error),
              }
              export const __executorRecords: Array<{ url: string; port: number; closeCalls: number }> = []
              export const __requestMapRecords: Array<{ clearTimersCalls: number; failAllCalls: number }> = []
              export const __linesRecords: Array<{ closeCalls: number }> = []
            `,
            loader: 'ts',
          }))
          b.onResolve({ filter: /^\.\/codex-executor$/ }, (args) => {
            if (args.namespace === 'r6-06-exec-wrap') return { path: executorRealPath }
            return { path: executorRealPath, namespace: 'r6-06-exec-wrap' }
          })
          b.onLoad({ filter: /.*/, namespace: 'r6-06-exec-wrap' }, () => ({
            contents: `
              import { codexControlCwd, openCodexExecutor as realOpenCodexExecutor } from './codex-executor'
              import { __executorRecords } from '__seat_r6_06_instrumentation__'
              export { codexControlCwd }
              export async function openCodexExecutor(target: any) {
                const real = await realOpenCodexExecutor(target)
                const parsed = new URL(real.url)
                const rec = { url: real.url, port: Number(parsed.port), closeCalls: 0 }
                __executorRecords.push(rec)
                return {
                  ...real,
                  async close() {
                    rec.closeCalls += 1
                    return real.close()
                  },
                }
              }
            `,
            resolveDir: path.join(root, 'src/main'),
            loader: 'ts',
          }))
          b.onResolve({ filter: /^\.\/worker-processes$/ }, (args) => {
            if (args.namespace === 'r6-06-wp-wrap') return { path: workerProcessesRealPath }
            return { path: workerProcessesRealPath, namespace: 'r6-06-wp-wrap' }
          })
          b.onLoad({ filter: /.*/, namespace: 'r6-06-wp-wrap' }, () => ({
            contents: `
              import { closeWorkerProcesses as realCloseWorkerProcesses } from './worker-processes'
              import { __r6Hooks } from '__seat_r6_06_instrumentation__'
              export async function closeWorkerProcesses(children: any[], close: () => Promise<unknown>) {
                if (__r6Hooks.failCloseWorkerProcesses) {
                  throw __r6Hooks.failCloseWorkerProcesses()
                }
                return realCloseWorkerProcesses(children, close)
              }
            `,
            resolveDir: path.join(root, 'src/main'),
            loader: 'ts',
          }))
          b.onResolve({ filter: /^\.\/protocol-lines$/ }, (args) => {
            if (args.namespace === 'r6-06-pl-wrap') return { path: protocolLinesRealPath }
            if (!args.importer.endsWith('codex-native-connection.ts')) return { path: protocolLinesRealPath }
            return { path: protocolLinesRealPath, namespace: 'r6-06-pl-wrap' }
          })
          b.onLoad({ filter: /.*/, namespace: 'r6-06-pl-wrap' }, () => ({
            contents: `
              import {
                DEFAULT_MAX_PROTOCOL_LINE_BYTES,
                protocolJson,
                safeWriteJsonLine,
                protocolLines as realProtocolLines,
                createJsonlRequestMap as realCreateJsonlRequestMap,
              } from './protocol-lines'
              import { __requestMapRecords, __linesRecords } from '__seat_r6_06_instrumentation__'
              export { DEFAULT_MAX_PROTOCOL_LINE_BYTES, protocolJson, safeWriteJsonLine }
              export function protocolLines(input: any, options?: any) {
                const real = realProtocolLines(input, options)
                const rec = { closeCalls: 0 }
                __linesRecords.push(rec)
                const origClose = real.close.bind(real)
                real.close = () => {
                  rec.closeCalls += 1
                  return origClose()
                }
                return real
              }
              export function createJsonlRequestMap(options: any) {
                const real = realCreateJsonlRequestMap(options)
                const rec = { clearTimersCalls: 0, failAllCalls: 0 }
                __requestMapRecords.push(rec)
                return {
                  ...real,
                  failAll(err: Error) {
                    rec.failAllCalls += 1
                    return real.failAll(err)
                  },
                  clearTimers() {
                    rec.clearTimersCalls += 1
                    return real.clearTimers()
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

  // ===========================================================================
  // Fake Pi script: acks `prompt` and then emits invalid JSON WITHOUT exiting
  // ===========================================================================
  const piLatestPidFile = path.join(temp, 'fake-pi-latest.pid')
  const fakePiBin = path.join(temp, 'fake-pi-r6-06.cjs')
  fs.writeFileSync(
    fakePiBin,
    `#!${process.execPath}
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(piLatestPidFile)}, String(process.pid))
process.stdin.resume()
let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8')
  let idx
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).replace(/\\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    const method = msg.type || msg.method
    if (method === 'get_state') {
      process.stdout.write(JSON.stringify({
        id: msg.id,
        type: 'response',
        success: true,
        data: {
          sessionId: 'pi_r6_06',
          sessionFile: process.cwd() + '/pi-r6-06.jsonl',
          thinkingLevel: 'off',
          model: { id: 'deepseek-chat', provider: 'deepseek' },
        },
      }) + '\\n')
      if (process.env.R6_06_PI_IDLE_CORRUPT === '1') {
        setTimeout(() => {
          process.stdout.write('<<<IDLE_INVALID_JSON_WITHOUT_EXIT>>>\\n')
        }, 60)
      }
      continue
    }
    if (method === 'get_available_models') {
      process.stdout.write(JSON.stringify({
        id: msg.id,
        type: 'response',
        success: true,
        data: { models: [{ id: 'deepseek-chat', provider: 'deepseek', name: 'DeepSeek', input: ['text'] }] },
      }) + '\\n')
      continue
    }
    if (method === 'get_commands') {
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { commands: [] } }) + '\\n')
      continue
    }
    if (method === 'get_available_thinking_levels') {
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { levels: ['off'] } }) + '\\n')
      continue
    }
    if (method === 'prompt') {
      const text = msg.message || ''
      if (text.includes('INVALID_JSON_SAME_CHUNK')) {
        process.stdout.write(
          JSON.stringify({ id: msg.id, type: 'response', success: true, data: {} }) +
          '\\n<<<INVALID_JSON_SAME_CHUNK_NO_EXIT>>>\\n'
        )
        continue
      }
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: {} }) + '\\n')
      if (text.includes('INVALID_JSON_AFTER_ACK')) {
        setTimeout(() => {
          process.stdout.write('<<<INVALID_JSON_AFTER_ACK_NO_EXIT>>>\\n')
        }, 25)
        continue
      }
      if (text.includes('HOLD_WITHOUT_SETTLE')) {
        // Deliberately stay alive without emitting agent_settled
        continue
      }
      process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'OK' } }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n')
      continue
    }
    process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: {} }) + '\\n')
  }
})
process.on('SIGTERM', () => process.exit(0))
// Stay alive indefinitely until explicitly terminated (does NOT exit on stdin EOF alone!)
setInterval(() => {}, 1000)
`,
    { mode: 0o755 },
  )
  process.env.PI_BIN = fakePiBin

  // ===========================================================================
  // Test 1: R6-ENG-02 piClient forwards onError -> process_error & redacts secrets
  // ===========================================================================
  {
    const seenEvents = []
    const seenErrors = []
    let childRef = null
    let gotProcessErrorResolve
    const gotProcessError = new Promise((r) => {
      gotProcessErrorResolve = r
    })

    const pi = ns.piClient({
      cwd: temp,
      directory: path.join(temp, 'pi-client-onerror'),
      sigtermDelayMs: 40,
      env: { DEEPSEEK_API_KEY: 'fixture-r6-06-secret-key-998877' },
      onProcess: (ch) => {
        childRef = ch
        if (ch.pid) spawnedPidsForCleanup.add(ch.pid)
      },
      onError: (err) => {
        seenErrors.push(err)
      },
      onEvent: (ev) => {
        seenEvents.push(ev)
        if (ev.type === 'process_error') gotProcessErrorResolve(ev)
      },
    })

    await pi.call('prompt', { message: 'INVALID_JSON_AFTER_ACK' })
    const errEvent = await withTimeout(gotProcessError, 2000, 'piClient did not emit process_error on invalid JSON')
    assert.match(errEvent.error, /Pi emitted invalid RPC JSON/)
    assert.equal(seenErrors.length, 1, 'options.onError callback must be invoked once')
    assert.match(seenErrors[0].message, /Pi emitted invalid RPC JSON/)
    assert.equal(isPidAlive(childRef.pid), true, 'Fake Pi child must still be alive when process_error fires')

    // Also verify stream error redaction before close, and that close() suppresses subsequent teardown errors
    let streamErrResolve
    const gotStreamErr = new Promise((r) => {
      streamErrResolve = r
    })
    const countBeforeStreamErr = seenEvents.filter((e) => e.type === 'process_error').length
    childRef.stdout.emit('error', new Error('Broken stdout leak=fixture-r6-06-secret-key-998877'))
    await new Promise((r) => setTimeout(r, 15))
    const pErrs = seenEvents.filter((e) => e.type === 'process_error')
    assert.equal(pErrs.length, countBeforeStreamErr + 1)
    assert.ok(
      pErrs.at(-1).error.includes('[redacted]') && !pErrs.at(-1).error.includes('fixture-r6-06-secret-key-998877'),
      'process_error from stream error must redact secrets',
    )
    void streamErrResolve

    const countBeforeClose = seenEvents.filter((e) => e.type === 'process_error').length
    await pi.close()
    assert.equal(
      seenEvents.filter((e) => e.type === 'process_error').length,
      countBeforeClose,
      'Intentional pi.close() must not emit additional process_error events',
    )
    assert.equal(await waitForPidExit(childRef.pid, 2500), true, 'Pi child must exit after close()')
    pass('Test 1 (R6-ENG-02): piClient wires onError -> redacted process_error without exiting child and keeps close() silent')
  }

  // ===========================================================================
  // Test 2: R6-ENG-02 openPi (pi-runtime.ts) & openPiWorker settle instead of hanging forever
  // ===========================================================================
  {
    const makeHostHarness = () => {
      let state = null
      let open = true
      const emitted = []
      const metas = []
      const ended = []
      const host = {
        register: (_id, st) => {
          state = st
        },
        isOpen: () => open,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: (channel, payload) => {
          emitted.push({ channel, payload })
        },
        rememberMeta: (_id, meta) => {
          metas.push(meta)
        },
        rememberTerminalCommands: () => {},
        sessionInfo: () => ({ models: [], commands: [] }),
        dispatchQueued: () => {},
        onEnded: (id, reason) => {
          open = false
          ended.push({ id, reason, preErrors: emitted.filter((e) => e.channel === 'session:error' || e.channel === 'session:turn-end').length })
        },
      }
      return { host, getState: () => state, emitted, metas, ended }
    }

    const cardId = 'emp_pi_r6_06'
    const empCwd = path.join(temp, 'emp-pi-r6-06')
    fs.mkdirSync(empCwd, { recursive: true })
    const card = {
      id: cardId,
      title: 'Pi R6-06',
      cwd: empCwd,
      engine: 'pi',
      createdAt: Date.now(),
      managementRole: 'employee',
    }
    ns.writeStore({ sessions: [card] })

    // 2A. Delayed invalid JSON after prompt ack (child does NOT exit on its own)
    fs.rmSync(piLatestPidFile, { force: true })
    const h1 = makeHostHarness()
    await ns.openPi({
      args: { cardId, engine: 'pi' },
      card,
      kind: 'worker',
      engine: 'pi',
      cardId,
      sessionId: 'sess_pi_r6_delayed_bad_json',
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: h1.host,
    })
    const pid1 = Number(await waitForFile(piLatestPidFile, 3000))
    spawnedPidsForCleanup.add(pid1)
    const st1 = h1.getState()

    st1.driver.send('INVALID_JSON_AFTER_ACK', [], 'task_pi_bad_1')
    assert.equal(st1.running, true)
    await withTimeout(
      st1.driver.whenIdle(),
      2000,
      'openPi hung on await settled after invalid JSON without child exit (R6-ENG-02)',
    )
    assert.equal(st1.running, false, 'state.running must clear to false after process_error')
    assert.equal(st1.ended, true, 'state.ended must flip to true after process_error')
    assert.equal(st1.driver.isAlive(), false, 'driver.isAlive() must return false after process_error')
    assert.equal(h1.metas.at(-1)?.busy, false, 'busy metadata must reset to false')
    assert.equal(h1.ended.length, 1, 'host.onEnded must be called once')
    assert.match(h1.ended[0].reason, /Pi emitted invalid RPC JSON/)
    assert.equal(h1.ended[0].preErrors, 0, 'host.onEnded must fire without preceding session:error or session:turn-end')
    assert.equal(await waitForPidExit(pid1, 4000), true, 'Broken non-exiting Pi child must be reaped automatically')
    await st1.driver.close()

    // 2B. Same-chunk prompt ack + invalid JSON (verifying zero unhandledRejection)
    fs.rmSync(piLatestPidFile, { force: true })
    const h2 = makeHostHarness()
    await ns.openPi({
      args: { cardId, engine: 'pi' },
      card,
      kind: 'worker',
      engine: 'pi',
      cardId,
      sessionId: 'sess_pi_r6_samechunk_bad_json',
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: h2.host,
    })
    const pid2 = Number(await waitForFile(piLatestPidFile, 3000))
    spawnedPidsForCleanup.add(pid2)
    const st2 = h2.getState()

    st2.driver.send('INVALID_JSON_SAME_CHUNK', [], 'task_pi_bad_2')
    await withTimeout(st2.driver.whenIdle(), 2000, 'openPi hung on same-chunk prompt ack + invalid JSON')
    assert.equal(st2.running, false)
    assert.equal(st2.driver.isAlive(), false)
    assert.equal(h2.ended.length, 1)
    assert.match(h2.ended[0].reason, /Pi emitted invalid RPC JSON/)
    assert.equal(unhandledRejections.length, 0, 'Same-chunk settled rejection must not trigger unhandledRejection')
    assert.equal(await waitForPidExit(pid2, 4000), true)
    await st2.driver.close()

    // 2C. Idle invalid JSON after openPi registration + openPiWorker mid-turn invalid JSON settlement
    process.env.R6_06_PI_IDLE_CORRUPT = '1'
    try {
      fs.rmSync(piLatestPidFile, { force: true })
      const hIdle = makeHostHarness()
      await ns.openPi({
        args: { cardId, engine: 'pi' },
        card,
        kind: 'worker',
        engine: 'pi',
        cardId,
        sessionId: 'sess_pi_r6_idle_bad_json',
        cwd: empCwd,
        remote: null,
        permissionMode: 'bypassPermissions',
        host: hIdle.host,
      })
      const pidIdle = Number(await waitForFile(piLatestPidFile, 3000))
      spawnedPidsForCleanup.add(pidIdle)
      const stIdle = hIdle.getState()
      for (let i = 0; i < 60 && hIdle.ended.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
      assert.equal(hIdle.ended.length, 1, 'Idle process_error without exit must invoke host.onEnded once')
      assert.match(hIdle.ended[0].reason, /Pi emitted invalid RPC JSON/)
      assert.equal(stIdle.driver.isAlive(), false)
      assert.equal(await waitForPidExit(pidIdle, 4000), true)
      await stIdle.driver.close()
    } finally {
      delete process.env.R6_06_PI_IDLE_CORRUPT
    }

    // Also verify openPiWorker (worker-runtime.ts) settles send() on invalid JSON without exiting
    const workerDir = path.join(temp, 'pi-worker-r6-06')
    fs.mkdirSync(workerDir, { recursive: true })
    let workerPid = null
    const piWorker = await ns.openWorkerRuntime({
      id: 'w_pi_r6_06',
      engine: 'pi',
      cwd: workerDir,
      directory: path.join(workerDir, 'profile'),
      permissionMode: 'bypassPermissions',
      signal: new AbortController().signal,
      turnSignal: () => new AbortController().signal,
      onProcess: (ch) => {
        workerPid = ch.pid
        if (workerPid) spawnedPidsForCleanup.add(workerPid)
      },
      event: () => {},
      info: () => {},
      changed: () => {},
    })
    await assert.rejects(
      () => withTimeout(piWorker.send('INVALID_JSON_AFTER_ACK', new AbortController().signal), 2000, 'openPiWorker hung on invalid JSON'),
      /Pi emitted invalid RPC JSON/,
    )
    await piWorker.close()
    if (workerPid) assert.equal(await waitForPidExit(workerPid, 4000), true)

    pass('Test 2 (R6-ENG-02): openPi & openPiWorker settle promptly, clear running, invoke host.onEnded, and reap non-exiting child')
  }

  // ===========================================================================
  // Test 3: R6-ENG-03 codex-native-connection closeInternal try/finally when closeWorkerProcesses rejects
  // ===========================================================================
  {
    const codexNormalPidFile = path.join(temp, 'codex-close-throw.pid')
    const codexCloseBin = path.join(temp, 'fixture-codex-close-r6-06.cjs')
    fs.writeFileSync(
      codexCloseBin,
      `#!${process.execPath}
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
fs.writeFileSync(${JSON.stringify(codexNormalPidFile)}, String(process.pid))
rl.on('line', (line) => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.id === undefined) return
  if (req.method === 'initialize') return send({ id: req.id, result: { userAgent: 'r6-06-close' } })
  if (req.method === 'config/read') return send({ id: req.id, result: { config: { model: 'gpt-6-luna' } } })
  if (req.method === 'custom/hang') {
    // Intentionally leave RPC pending with an active 30s request timer
    return
  }
})
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )

    const remoteTarget = {
      hostId: 'h_r6_06_close_throw',
      host: '127.0.0.1',
      port: 22,
      user: 'tester',
      os: 'linux',
      authType: 'agent',
      directory: '/tmp/r6-06-remote',
    }
    const execIdx = ns.__executorRecords.length
    const reqIdx = ns.__requestMapRecords.length
    const linesIdx = ns.__linesRecords.length

    const conn = await ns.connectCodexNative(codexCloseBin, {
      connectionId: 'conn_r6_06_close_throw',
      prompt: '',
      cwd: temp,
      remote: remoteTarget,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: () => {},
    })

    const childPid = Number(await waitForFile(codexNormalPidFile, 3000))
    spawnedPidsForCleanup.add(childPid)

    assert.equal(ns.__executorRecords.length, execIdx + 1, 'Remote connection must allocate openCodexExecutor')
    const execRec = ns.__executorRecords[execIdx]
    const reqRec = ns.__requestMapRecords[reqIdx]
    const linesRec = ns.__linesRecords[linesIdx]
    assert.equal(await checkPortClosed(execRec.port), false, 'Executor WebSocketServer must be listening before close')

    // Start a pending RPC call to arm a 30s timer inside requests
    const pendingCall = conn.call('custom/hang', {})
    const clearCallsBefore = reqRec.clearTimersCalls

    // Force closeWorkerProcesses to throw BEFORE invoking finish()
    ns.__r6Hooks.failCloseWorkerProcesses = () => new Error('Simulated closeWorkerProcesses rejection')
    try {
      await assert.rejects(() => conn.close(), /Simulated closeWorkerProcesses rejection/)
    } finally {
      ns.__r6Hooks.failCloseWorkerProcesses = null
    }

    await assert.rejects(() => pendingCall, /Codex connection closed/)
    assert.ok(linesRec.closeCalls >= 1, 'lines.close() must run in finally even when closeWorkerProcesses throws before finish()')
    assert.equal(
      reqRec.clearTimersCalls,
      clearCallsBefore + 1,
      'requests.clearTimers() must run in finally when closeWorkerProcesses rejects',
    )
    assert.equal(
      execRec.closeCalls,
      1,
      'closeExecutor() must run in finally when closeWorkerProcesses rejects',
    )
    assert.equal(
      await waitForPortClosed(execRec.port, 2000),
      true,
      'Executor loopback WebSocketServer port must close when closeWorkerProcesses rejects',
    )

    // Clean up the test child that was spared by the simulated closeWorkerProcesses throw
    try {
      process.kill(childPid, 'SIGKILL')
    } catch {}
    assert.equal(await waitForPidExit(childPid, 2000), true)
    assert.equal(unhandledRejections.length, 0)
    pass('Test 3 (R6-ENG-03): closeInternal try/finally runs lines.close(), requests.clearTimers(), and closeExecutor() when closeWorkerProcesses rejects')
  }

  // ===========================================================================
  // Test 4: R6-ENG-03 Pre-turn abort() (working === false) triggers 2s killTimer close() escalation
  // ===========================================================================
  {
    const preTurnEnteredFile = path.join(temp, 'codex-preturn-entered.json')
    const preTurnCodexBin = path.join(temp, 'fixture-codex-preturn-abort.cjs')
    fs.writeFileSync(
      preTurnCodexBin,
      `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
const sleeper = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' })
// Deliberately ignore SIGTERM so only the 2s killTimer -> close() escalation can reap the process tree & reject the hung RPC!
process.on('SIGTERM', () => {})

rl.on('line', (line) => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.id === undefined) return
  if (req.method === 'initialize') return send({ id: req.id, result: { userAgent: 'r6-06-preturn' } })
  if (req.method === 'config/read') return send({ id: req.id, result: { config: { model: 'gpt-6-luna' } } })
  if (req.method === 'thread/start') {
    // Record entry into pre-turn thread/start while working === false, then hang without replying!
    fs.writeFileSync(${JSON.stringify(preTurnEnteredFile)}, JSON.stringify({ pid: process.pid, grandchildPid: sleeper.pid }))
    return
  }
})
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )

    const remoteTarget = {
      hostId: 'h_r6_06_preturn_abort',
      host: '127.0.0.1',
      port: 22,
      user: 'tester',
      os: 'linux',
      authType: 'agent',
      directory: '/tmp/r6-06-preturn-remote',
    }
    const execIdx = ns.__executorRecords.length

    const conn = await ns.connectCodexNative(preTurnCodexBin, {
      connectionId: 'conn_r6_06_preturn_abort',
      prompt: '',
      cwd: temp,
      remote: remoteTarget,
      sandbox: 'workspace-write',
      signal: new AbortController().signal,
      onEvent: () => {},
    })
    const execRec = ns.__executorRecords[execIdx]

    const turnAbort = new AbortController()
    const runPromise = conn.run({
      connectionId: 'conn_r6_06_preturn_abort',
      prompt: 'HANG_ON_PRETURN_THREAD_START',
      cwd: temp,
      // Omit remote on run() so we skip environment/info and hit thread/start directly while keeping connect's executor alive to verify closeExecutor() too
      sandbox: 'workspace-write',
      signal: turnAbort.signal,
      onEvent: () => {},
    })

    const info = JSON.parse(await waitForFile(preTurnEnteredFile, 5000))
    spawnedPidsForCleanup.add(info.pid)
    spawnedPidsForCleanup.add(info.grandchildPid)

    assert.equal(conn.busy(), false, 'working must be false during pre-turn thread/start setup')
    assert.equal(isPidAlive(info.pid), true)
    assert.equal(isPidAlive(info.grandchildPid), true)

    const t0 = Date.now()
    turnAbort.abort(new Error('Pre-turn abort escalation R6-ENG-03'))

    await assert.rejects(
      () => withTimeout(runPromise, 8000, 'Pre-turn abort hung past 2s killTimer escalation window'),
      /Pre-turn abort escalation R6-ENG-03|Codex connection closed|Working process stopped/,
    )
    const elapsedMs = Date.now() - t0
    assert.ok(
      elapsedMs >= 1800 && elapsedMs < 6500,
      `Pre-turn abort on SIGTERM-ignoring Codex child must escalate via 2s killTimer (took ${elapsedMs}ms, NOT 30s)`,
    )

    // Await conn.close() (returns the in-flight closing promise initiated by killTimer) to confirm full tree + executor teardown
    await conn.close()
    assert.equal(conn.alive(), false, 'Connection must be closed after 2s killTimer escalation')
    assert.equal(await waitForPidExit(info.pid, 3000), true, 'SIGTERM-ignoring Codex child must be reaped via SIGKILL escalation')
    assert.equal(await waitForPidExit(info.grandchildPid, 3000), true, 'SIGTERM-ignoring grandchild must be reaped via SIGKILL escalation')
    assert.equal(execRec.closeCalls, 1, 'closeExecutor() must run during killTimer close() escalation')
    assert.equal(await waitForPortClosed(execRec.port, 2000), true, 'Executor WebSocket port must be closed')
    assert.equal(unhandledRejections.length, 0)

    pass('Test 4 (R6-ENG-03): pre-turn abort() (working === false) triggers 2s killTimer close() escalation and reaps SIGTERM-ignoring tree')
  }

  assert.equal(unhandledRejections.length, 0, 'Suite must finish with zero unhandled rejections')
  assert.equal(uncaughtExceptions.length, 0, 'Suite must finish with zero uncaught exceptions')
  console.log(`\nALL ${checks.length} SEAT-R6-06 CHECKS PASSED`)
} finally {
  process.off('unhandledRejection', onUnhandledRejection)
  process.off('uncaughtException', onUncaughtException)
  for (const pid of spawnedPidsForCleanup) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
  }
  Object.keys(process.env).forEach((k) => {
    if (!(k in savedEnv)) delete process.env[k]
  })
  Object.assign(process.env, savedEnv)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
