// Seat 07 Round 6 Regression Suite (R6-ENG-04, R6-ENG-06):
// 1. R6-ENG-04 (jsonl-rpc-client.ts, worker-runtime.ts, cline-runtime.ts, opencode-runtime.ts):
//    - JsonlRpcClient.tryNotify() & tryNotifyRpc() return false without throwing when stdin is destroyed/ended
//      (while keeping notify() backwards-compatible).
//    - openAcpWorker AbortSignal 'abort' & interrupt(), openPiWorker interrupt(), cline-runtime interrupt(),
//      and opencode-runtime interrupt() never throw synchronously on closed stdin and still await turn settlement.
//    - openClaudeWorker.steer() waits for SDK echo confirmation (user_message_uuid / user_message_uuids / type:'user'),
//      retracts unpulled steers from AsyncQueue on result/interrupt/close, and recycles pulled-unconfirmed steers
//      so unconsumed steers never replay as untracked background turns while activeSend === false.
// 2. R6-ENG-06 (scheduler/time.ts):
//    - windowEnd() clamps spring-forward DST gap window.end (e.g. 02:30 on 2026-03-08 America/New_York) to the
//      exact DST transition instant (03:00 EDT / 07:00Z) rather than shifting +1h (03:30 EDT / 07:30Z), and
//      resolves fall-back overlap window.end to 'later' when already in the second occurrence.
//    - nextWindow() evaluates disambiguation 'later' on DST fall-back days (2026-11-01 America/New_York) so a
//      01:30 window start after 01:16 EST returns 01:30 EST on the same day instead of skipping to tomorrow.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { writeNativeProfiles } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r6-07-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const isolatedHome = path.join(temp, 'app-home')
fs.mkdirSync(isolatedHome, { recursive: true })
const savedEnv = { ...process.env }
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HEADLESS = '1'
process.env.AEXUS_BOT_HIDDEN = '1'
process.env.CLINE_DATA_DIR = path.join(temp, 'native-cline/data')
process.env.PI_CODING_AGENT_DIR = path.join(temp, 'native-pi')
process.env.DSH_HOME = path.join(temp, 'native-deepseek')
writeNativeProfiles(process.env, { engines: ['pi', 'cline'] })

const opencodeCfgDir = path.join(temp, 'xdg-config')
fs.mkdirSync(path.join(opencodeCfgDir, 'opencode'), { recursive: true })
fs.writeFileSync(
  path.join(opencodeCfgDir, 'opencode', 'opencode.jsonc'),
  JSON.stringify({
    model: 'fixture/m1',
    provider: {
      fixture: {
        options: { apiKey: 'fixture-opencode-key-r6-07' },
        models: { m1: { name: 'M1' } },
      },
    },
  }),
)
process.env.XDG_CONFIG_HOME = opencodeCfgDir
process.env.XDG_DATA_HOME = path.join(temp, 'xdg-data')
process.env.XDG_STATE_HOME = path.join(temp, 'xdg-state')
process.env.DEEPSEEK_API_KEY = 'fixture-pi-deepseek-key-r6-07'
process.env.CLINE_API_KEY = 'fixture-cline-api-key-r6-07'

const unhandledRejections = []
const uncaughtExceptions = []
const onUnhandledRejection = (reason) => unhandledRejections.push(reason)
const onUncaughtException = (error) => uncaughtExceptions.push(error)
process.on('unhandledRejection', onUnhandledRejection)
process.on('uncaughtException', onUncaughtException)

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, label, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(15)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

try {
  const mockClaudeSdk = path.join(temp, 'mock-claude-sdk-r6-07.mjs')
  fs.writeFileSync(
    mockClaudeSdk,
    `let queryFactory = null
export function setMockClaudeQueryFactory(fn) { queryFactory = fn }
export function createSdkMcpServer(cfg) { return cfg }
export function tool(name, description, schema, handler) { return { name, description, schema, handler } }
export async function forkSession(id) { return { sessionId: id + '-fork' } }
export async function deleteSession() {}
export function query(params) {
  if (!queryFactory) throw new Error('No mock Claude queryFactory configured')
  return queryFactory(params)
}
`,
  )

  const jsonlRpcRealPath = path.join(root, 'src/main/engines/jsonl-rpc-client.ts')
  const bundleOut = path.join(temp, 'seat-r6-07-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export { createJsonlRpcClient, tryNotifyRpc } from './src/main/engines/jsonl-rpc-client'
        export { openWorkerRuntime } from './src/main/engines/worker-runtime'
        export { openCline } from './src/main/engines/cline-runtime'
        export { openNativeAcp } from './src/main/engines/opencode-runtime'
        export { writeStore, readStoreReadOnly } from './src/main/store'
        export { __spawnedRpcClients } from '__rpc_tracker__'
        export {
          inWindow,
          windowEnd,
          nextWindow,
          nextOccurrence,
          preview,
          forecastSchedule,
        } from './src/main/scheduler/time'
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
    plugins: [
      {
        name: 'mock-claude-sdk-and-track-rpc-r6-07',
        setup(b) {
          b.onResolve({ filter: /^__rpc_tracker__$/ }, () => ({ path: 'rpc-tracker', namespace: 'rpc-tracker' }))
          b.onLoad({ filter: /.*/, namespace: 'rpc-tracker' }, () => ({
            contents: `export const __spawnedRpcClients = []`,
            loader: 'ts',
          }))
          b.onResolve({ filter: /jsonl-rpc-client$/ }, (args) => {
            if (args.namespace === 'rpc-wrapper') return { path: jsonlRpcRealPath }
            if (args.resolveDir.includes(path.join('src', 'main', 'engines')) || args.resolveDir === root) {
              return { path: jsonlRpcRealPath, namespace: 'rpc-wrapper' }
            }
            return null
          })
          b.onLoad({ filter: /.*/, namespace: 'rpc-wrapper' }, () => ({
            contents: `
              export * from './jsonl-rpc-client'
              import { createJsonlRpcClient as realCreate } from './jsonl-rpc-client'
              import { __spawnedRpcClients } from '__rpc_tracker__'
              export function createJsonlRpcClient(options: any) {
                const client = realCreate(options)
                __spawnedRpcClients.push(client)
                return client
              }
            `,
            resolveDir: path.join(root, 'src/main/engines'),
            loader: 'ts',
          }))
          b.onLoad({ filter: /src\/main\/engines\/claude-sdk\.ts$/ }, () => ({
            contents: `export function claudeSdkPath(){return ${JSON.stringify(mockClaudeSdk)}}
export function exposeClaudeSdk(){}
export async function loadClaudeSdk(){return import(${JSON.stringify(pathToFileURL(mockClaudeSdk).href)})}`,
            loader: 'ts',
          }))
        },
      },
    ],
    logLevel: 'silent',
  })

  const mod = await import(pathToFileURL(bundleOut).href)
  const ns = mod.default ?? mod
  const { setMockClaudeQueryFactory } = await import(pathToFileURL(mockClaudeSdk).href)

  // ===========================================================================
  // Test 1: R6-ENG-04a JsonlRpcClient.tryNotify & tryNotifyRpc on open / destroyed / ended stdin
  // ===========================================================================
  {
    const notifyLog = path.join(temp, 'rpc-notify-log.jsonl')
    const peerScript = path.join(temp, 'rpc-notify-peer.cjs')
    fs.writeFileSync(
      peerScript,
      `#!${process.execPath}
const fs = require('node:fs')
process.stdin.resume()
let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8')
  let nl
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.id === undefined) {
      fs.appendFileSync(${JSON.stringify(notifyLog)}, JSON.stringify(msg) + '\\n')
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n')
    }
  }
})
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )

    const rpc = ns.createJsonlRpcClient({
      label: 'TryNotifyPeer',
      command: process.execPath,
      args: [peerScript],
      cwd: temp,
      env: { ...process.env },
    })

    await rpc.call('ping', {})
    assert.equal(rpc.tryNotify('session/cancel', { sessionId: 's_open' }), true)
    await until(() => fs.existsSync(notifyLog), 'notification written to peer')
    const logged = JSON.parse(fs.readFileSync(notifyLog, 'utf8').trim())
    assert.equal(logged.method, 'session/cancel')
    assert.deepEqual(logged.params, { sessionId: 's_open' })

    // Destroy stdin while child process remains alive
    rpc.child.stdin.destroy()
    assert.equal(rpc.isClosed(), true)
    assert.equal(rpc.tryNotify('session/cancel', { sessionId: 's_destroyed' }), false)
    assert.equal(ns.tryNotifyRpc({ notify: rpc.notify }, 'session/cancel', { sessionId: 's_wrapped' }), false)
    assert.throws(() => rpc.notify('session/cancel', { sessionId: 's_throw' }), /closed/i)
    await rpc.close()

    // Also test writableEnded (stdin.end()) and codec without encodeNotify
    const rpcEnded = ns.createJsonlRpcClient({
      label: 'TryNotifyEnded',
      command: process.execPath,
      args: [peerScript],
      cwd: temp,
      env: { ...process.env },
    })
    await rpcEnded.call('ping', {})
    rpcEnded.child.stdin.end()
    assert.equal(rpcEnded.isClosed(), true)
    assert.equal(rpcEnded.tryNotify('session/cancel', { sessionId: 's_ended' }), false)
    await rpcEnded.close()

    const rpcNoNotifyCodec = ns.createJsonlRpcClient({
      label: 'NoNotifyCodec',
      command: process.execPath,
      args: [peerScript],
      cwd: temp,
      env: { ...process.env },
      codec: {
        nextId: (s) => s,
        encodeCall: (id, method, params) => ({ jsonrpc: '2.0', id, method, params }),
        decodeResponse: (m, has) => (m && m.id !== undefined && has(m.id) ? { matched: true, id: m.id, ok: true, result: m.result } : { matched: false }),
      },
    })
    assert.equal(rpcNoNotifyCodec.tryNotify('any'), false)
    assert.throws(() => rpcNoNotifyCodec.notify('any'), /does not support notifications/)
    await rpcNoNotifyCodec.close()

    pass('Test 1 (R6-ENG-04a): JsonlRpcClient.tryNotify() & tryNotifyRpc() safely return false on destroyed/ended stdin while preserving notify()')
  }

  // ===========================================================================
  // Test 2: R6-ENG-04b openAcpWorker, openPiWorker, cline-runtime & opencode-runtime on closed stdin
  // ===========================================================================
  {
    const pidDir = path.join(temp, 'engine-pids')
    fs.mkdirSync(pidDir, { recursive: true })
    const engineFixture = path.join(temp, 'multi-engine-stdin-fixture.cjs')
    fs.writeFileSync(
      engineFixture,
      `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const isPi = process.argv.includes('rpc')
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
    const method = msg.method || msg.type
    if (isPi) {
      if (method === 'get_state') {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { sessionId: 'pi_r6_07', sessionFile: process.cwd() + '/pi.jsonl', thinkingLevel: 'off', model: { id: 'deepseek-chat', provider: 'deepseek' } } }) + '\\n')
      } else if (method === 'get_available_models') {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { models: [{ id: 'deepseek-chat', provider: 'deepseek', name: 'DeepSeek', input: ['text'] }] } }) + '\\n')
      } else if (method === 'get_commands') {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { commands: [] } }) + '\\n')
      } else if (method === 'get_available_thinking_levels') {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { levels: ['off'] } }) + '\\n')
      } else if (method === 'prompt') {
        const text = msg.message || ''
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: {} }) + '\\n')
        const match = text.match(/MARKER:([A-Za-z0-9_-]+)/)
        if (match) fs.writeFileSync(path.join(${JSON.stringify(pidDir)}, match[1] + '.entered'), String(process.pid))
        if (text.includes('HOLD_FOREVER')) continue
      } else {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: {} }) + '\\n')
      }
    } else {
      if (method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } }) + '\\n')
      } else if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_r6_07', configOptions: [{ id: 'model', currentValue: 'fixture/m1', options: [{ value: 'fixture/m1', name: 'M1' }] }] } }) + '\\n')
      } else if (method === 'session/prompt') {
        const text = (msg.params?.prompt ?? []).map((p) => p.text || '').join('')
        const match = text.match(/MARKER:([A-Za-z0-9_-]+)/)
        if (match) fs.writeFileSync(path.join(${JSON.stringify(pidDir)}, match[1] + '.entered'), String(process.pid))
        if (text.includes('HOLD_AND_DELAY_SETTLE')) {
          setTimeout(() => {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } }) + '\\n')
          }, 90)
          continue
        }
      } else if (msg.id !== undefined) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
      }
    }
  }
})
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )
    process.env.OPENCODE_BIN = engineFixture
    process.env.CLINE_BIN = engineFixture
    process.env.PI_BIN = engineFixture

    // 2A. openAcpWorker: AbortSignal 'abort' & interrupt() when child.stdin is destroyed
    {
      let acpChild = null
      const wDir = path.join(temp, 'w-acp-r6-07')
      fs.mkdirSync(wDir, { recursive: true })
      const acpWorker = await ns.openWorkerRuntime({
        id: 'w_acp_r6_07',
        engine: 'opencode',
        cwd: wDir,
        directory: path.join(wDir, 'profile'),
        permissionMode: 'bypassPermissions',
        signal: new AbortController().signal,
        turnSignal: () => new AbortController().signal,
        onProcess: (ch) => {
          acpChild = ch
        },
        event: () => {},
        info: () => {},
        changed: () => {},
      })

      const turnAbort = new AbortController()
      const sendPromise = acpWorker.send('HOLD_AND_DELAY_SETTLE MARKER:w_acp', turnAbort.signal)
      await until(() => fs.existsSync(path.join(pidDir, 'w_acp.entered')), 'openAcpWorker prompt entered')
      assert.ok(acpChild?.stdin)
      acpChild.stdin.destroy()

      // Must NOT throw synchronously out of turnAbort.abort() or reject interrupt()
      assert.doesNotThrow(() => turnAbort.abort())
      await assert.doesNotReject(() => Promise.resolve(acpWorker.interrupt()))
      await assert.rejects(() => sendPromise)
      await acpWorker.close()
    }

    // 2B. openPiWorker: interrupt() when child.stdin is destroyed mid-turn
    {
      let piChild = null
      const wDir = path.join(temp, 'w-pi-r6-07')
      fs.mkdirSync(wDir, { recursive: true })
      const piWorker = await ns.openWorkerRuntime({
        id: 'w_pi_r6_07',
        engine: 'pi',
        cwd: wDir,
        directory: path.join(wDir, 'profile'),
        permissionMode: 'bypassPermissions',
        signal: new AbortController().signal,
        turnSignal: () => new AbortController().signal,
        onProcess: (ch) => {
          piChild = ch
        },
        event: () => {},
        info: () => {},
        changed: () => {},
      })

      const sendPromise = piWorker.send('HOLD_FOREVER MARKER:w_pi', new AbortController().signal)
      await until(() => fs.existsSync(path.join(pidDir, 'w_pi.entered')), 'openPiWorker prompt entered')
      assert.ok(piChild?.stdin)
      piChild.stdin.destroy()

      await assert.doesNotReject(() => Promise.resolve(piWorker.interrupt()))
      await assert.rejects(() => sendPromise, /Interrupted|closed/i)
      await piWorker.close()
    }

    // 2C. cline-runtime & opencode-runtime: interrupt() with ended/destroyed stdin must not throw AND must await state.finished
    for (const engine of ['cline', 'opencode']) {
      const cardId = `emp_${engine}_r6_07`
      const empCwd = path.join(temp, `emp-cwd-${engine}`)
      fs.mkdirSync(empCwd, { recursive: true })
      const card = {
        id: cardId,
        title: `R6-07 ${engine}`,
        cwd: empCwd,
        engine,
        createdAt: Date.now(),
        managementRole: 'employee',
      }
      ns.writeStore({ ...ns.readStoreReadOnly(), sessions: [card] })

      let state = null
      const rpcCountBefore = ns.__spawnedRpcClients.length
      const openFn = engine === 'cline' ? ns.openCline : ns.openNativeAcp
      await openFn({
        args: { cardId, engine },
        card,
        kind: 'worker',
        engine,
        cardId,
        sessionId: `sess_${engine}_r6_07`,
        cwd: empCwd,
        remote: null,
        permissionMode: 'bypassPermissions',
        host: {
          register: (_id, st) => {
            state = st
          },
          isOpen: () => true,
          metadata: () => undefined,
          isPrivateTurn: () => false,
          emit: () => {},
          rememberMeta: () => {},
          rememberTerminalCommands: () => {},
          sessionInfo: () => ({ models: [], commands: [] }),
          dispatchQueued: () => {},
          onEnded: () => {},
        },
      })

      assert.equal(ns.__spawnedRpcClients.length, rpcCountBefore + 1)
      const underlyingRpc = ns.__spawnedRpcClients[rpcCountBefore]

      const markerName = `rt_${engine}`
      state.driver.send(`HOLD_AND_DELAY_SETTLE MARKER:${markerName}`, [], `task_${engine}`)
      await until(() => fs.existsSync(path.join(pidDir, `${markerName}.entered`)), `${engine} turn entered`)

      // Destroy child.stdin directly while child process stays alive and state.running === true
      // (child stdout will deliver the delayed stopReason:'cancelled' response ~90ms later!)
      underlyingRpc.child.stdin.destroy()
      assert.equal(underlyingRpc.isClosed(), true, `${engine} underlying RPC stdin must be closed before interrupt()`)
      assert.equal(state.running, true, `${engine} turn must still be running when interrupt() is called`)

      await assert.doesNotReject(
        () => state.driver.interrupt(),
        `${engine} driver.interrupt() must not throw when child.stdin is destroyed`,
      )
      assert.equal(
        state.running,
        false,
        `${engine} driver.interrupt() must await state.finished rather than skipping it on closed stdin`,
      )
      await state.driver.close()
    }

    assert.equal(unhandledRejections.length, 0)
    assert.equal(uncaughtExceptions.length, 0)
    pass('Test 2 (R6-ENG-04b): openAcpWorker, openPiWorker, cline-runtime & opencode-runtime never throw on closed stdin during abort/interrupt')
  }

  // ===========================================================================
  // Test 3: R6-ENG-04c openClaudeWorker.steer() confirmation, retraction & pulled-unconfirmed recycling
  // ===========================================================================
  {
    const executedTurns = []
    let activeTurnGate = null
    let steerMode = 'off' // 'off' | 'confirm' | 'pull-unconfirmed'
    let queryCreations = 0

    setMockClaudeQueryFactory(({ prompt }) => {
      const myQueryId = ++queryCreations
      let closed = false
      let interrupted = false
      const iter = prompt[Symbol.asyncIterator]()

      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'cw_r6_07_sess', model: 'claude-sonnet-4-6', slash_commands: [] }
        while (!closed) {
          const next = await iter.next()
          if (next.done || closed) return
          interrupted = false
          const item = next.value
          const text = typeof item.message?.content === 'string' ? item.message.content : JSON.stringify(item.message?.content)
          executedTurns.push({ queryId: myQueryId, text, uuid: item.uuid })

          let releaseTurn
          const gatePromise = new Promise((r) => {
            releaseTurn = r
          })
          const echoedFrames = []
          let wakeGen = null
          let pumping = true

          if (steerMode === 'confirm' || steerMode === 'pull-unconfirmed') {
            const currentMode = steerMode
            ;(async () => {
              while (pumping && !closed && !interrupted) {
                const raced = await Promise.race([
                  gatePromise.then(() => ({ kind: 'gate' })),
                  iter.next().then((res) => ({ kind: 'item', res })),
                ])
                if (raced.kind === 'gate' || closed || raced.res.done) break
                const steered = raced.res.value
                if (currentMode === 'confirm') {
                  echoedFrames.push({
                    type: 'assistant',
                    session_id: 'cw_r6_07_sess',
                    parent_tool_use_id: null,
                    user_message_uuid: steered.uuid,
                    user_message_uuids: [steered.uuid],
                    message: { content: [{ type: 'text', text: 'Folded: ' + steered.message.content }] },
                  })
                  wakeGen?.()
                }
                // In 'pull-unconfirmed', item is pulled off AsyncQueue without echoing user_message_uuid!
              }
            })()
          }

          activeTurnGate = {
            text,
            release: () => {
              pumping = false
              activeTurnGate = null
              releaseTurn?.()
              wakeGen?.()
            },
          }

          while (activeTurnGate && !closed && !interrupted) {
            if (echoedFrames.length > 0) {
              yield echoedFrames.shift()
              continue
            }
            await new Promise((r) => {
              wakeGen = r
            })
            wakeGen = null
          }
          while (echoedFrames.length > 0) yield echoedFrames.shift()
          if (closed) return

          yield {
            type: 'result',
            subtype: interrupted ? 'error_during_execution' : 'success',
            is_error: interrupted,
            errors: interrupted ? ['Interrupted'] : [],
            session_id: 'cw_r6_07_sess',
            usage: { input_tokens: 1, output_tokens: 1 },
            total_cost_usd: 0,
          }
        }
      })()

      return Object.assign(gen, {
        supportedCommands: async () => [],
        supportedModels: async () => [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }],
        interrupt: async () => {
          interrupted = true
          activeTurnGate?.release()
        },
        close: () => {
          closed = true
          activeTurnGate?.release()
        },
        setModel: async () => {},
        setPermissionMode: async () => {},
        setMaxThinkingTokens: async () => {},
        applyFlagSettings: async () => {},
        mcpServerStatus: async () => [],
        accountInfo: async () => ({}),
        stopTask: async () => {},
      })
    })

    const cwDir = path.join(temp, 'w-claude-r6-07')
    fs.mkdirSync(cwDir, { recursive: true })
    const claudeWorker = await ns.openWorkerRuntime({
      id: 'w_claude_r6_07',
      engine: 'claude',
      cwd: cwDir,
      directory: path.join(cwDir, 'profile'),
      permissionMode: 'bypassPermissions',
      signal: new AbortController().signal,
      turnSignal: () => new AbortController().signal,
      onProcess: () => {},
      event: () => {},
      info: () => {},
      changed: () => {},
    })

    // 3A. Confirmed steer resolves when SDK echoes user_message_uuid
    steerMode = 'confirm'
    const t1 = claudeWorker.send('PRIMARY_TURN_1', new AbortController().signal)
    await until(() => activeTurnGate?.text === 'PRIMARY_TURN_1', 'Turn 1 held')
    await claudeWorker.steer('CONFIRMED_STEER_1')
    activeTurnGate.release()
    await t1
    assert.equal(executedTurns.length, 1, 'Confirmed steer folds into active turn without starting extra turn')

    // 3B. Unpulled steer stays pending until result, rejects on result, and is retracted from AsyncQueue (0 orphan turns)
    steerMode = 'off'
    const t2 = claudeWorker.send('PRIMARY_TURN_2', new AbortController().signal)
    await until(() => activeTurnGate?.text === 'PRIMARY_TURN_2', 'Turn 2 held')

    let earlyResolved = false
    const unpulledSteer = claudeWorker.steer('UNPULLED_ORPHAN_CANDIDATE').then(
      () => {
        earlyResolved = true
      },
      (err) => err,
    )
    await sleep(40)
    assert.equal(earlyResolved, false, 'openClaudeWorker.steer() must wait for SDK confirmation rather than resolving immediately')

    activeTurnGate.release()
    await t2
    const unpulledErr = await unpulledSteer
    assert.ok(unpulledErr instanceof Error)
    assert.match(unpulledErr.message, /The native Worker turn already ended/)

    await sleep(50)
    assert.equal(
      executedTurns.some((t) => t.text.includes('UNPULLED_ORPHAN_CANDIDATE')),
      false,
      'Unpulled steer MUST be retracted from AsyncQueue and never execute as an untracked turn while activeSend === false',
    )

    // 3C. Pulled-but-unconfirmed steer right before result rejects AND recycles query so it cannot replay
    steerMode = 'pull-unconfirmed'
    const queriesBefore = queryCreations
    const t3 = claudeWorker.send('PRIMARY_TURN_3', new AbortController().signal)
    await until(() => activeTurnGate?.text === 'PRIMARY_TURN_3', 'Turn 3 held')

    const pulledSteer = claudeWorker.steer('PULLED_UNCONFIRMED_CANDIDATE').then(
      () => null,
      (err) => err,
    )
    await sleep(30) // Allow pump loop to pull item off AsyncQueue without echoing uuid
    activeTurnGate.release()
    await t3
    const pulledErr = await pulledSteer
    assert.ok(pulledErr instanceof Error)
    assert.match(pulledErr.message, /The native Worker turn already ended/)
    assert.equal(queryCreations, queriesBefore + 1, 'Pulled-unconfirmed steer must recycle underlying Claude SDK query')
    await sleep(40)
    assert.equal(
      executedTurns.some((t) => t.text.includes('PULLED_UNCONFIRMED_CANDIDATE')),
      false,
      'Pulled-unconfirmed steer must never execute as an untracked turn',
    )

    // 3D. Subsequent turn after recycle + unconsumed steer during interrupt()
    steerMode = 'off'
    const t4 = claudeWorker.send('PRIMARY_TURN_4', new AbortController().signal)
    await until(() => activeTurnGate?.text === 'PRIMARY_TURN_4', 'Turn 4 held on recycled query')
    const interruptSteer = claudeWorker.steer('STEER_DURING_INTERRUPT').then(
      () => null,
      (err) => err,
    )
    await sleep(20)
    await claudeWorker.interrupt()
    const interruptSteerErr = await interruptSteer
    assert.ok(interruptSteerErr instanceof Error)
    assert.match(interruptSteerErr.message, /The native Worker turn already ended/)
    await assert.rejects(() => t4)
    await sleep(40)
    assert.equal(
      executedTurns.some((t) => t.text.includes('STEER_DURING_INTERRUPT')),
      false,
      'Interrupted steer must be retracted and never execute after interrupt()',
    )

    await claudeWorker.close()
    pass('Test 3 (R6-ENG-04c): openClaudeWorker.steer() confirms echoed steers, retracts unpulled steers, and recycles pulled-unconfirmed steers')
  }

  // ===========================================================================
  // Test 4: R6-ENG-06 scheduler/time.ts DST Spring-Forward windowEnd & Fall-Back nextWindow
  // ===========================================================================
  {
    // 4A. Spring-forward gap: 2026-03-08 America/New_York (02:00 EST jumps directly to 03:00 EDT = 07:00Z)
    const springWindow = { start: '01:00', end: '02:30', timezone: 'America/New_York' }
    const atSpring = Date.parse('2026-03-08T06:30:00.000Z') // 01:30 EST
    assert.equal(ns.inWindow(springWindow, atSpring), true)

    const springEnd = ns.windowEnd(springWindow, atSpring)
    assert.equal(
      new Date(springEnd).toISOString(),
      '2026-03-08T07:00:00.000Z',
      'Spring-forward gap window.end (02:30) must clamp to DST transition instant 03:00 EDT (07:00Z), not 03:30 EDT (07:30Z)',
    )
    assert.equal(ns.inWindow(springWindow, springEnd - 1), true, '1ms before clamped windowEnd is still inWindow')
    assert.equal(ns.inWindow(springWindow, springEnd), false, 'At clamped windowEnd (03:00 EDT), inWindow is false')

    // Verify forecastSchedule quota skipping across 2026-03-08 gap uses clamped 07:00Z deadline (4 runs at 06:00, 06:15, 06:30, 06:45Z — NOT 6!)
    const springJob = {
      id: 'job_spring_gap',
      name: 'Spring Gap Interval',
      enabled: true,
      action: { type: 'agent', employeeId: 'e1', prompt: 'tick' },
      rule: { kind: 'interval', everySeconds: 900, anchor: '2026-03-08T06:00:00.000Z' },
      window: springWindow,
      maxOccurrences: 5,
      occurrences: 0,
      nextAt: '2026-03-08T06:00:00.000Z',
      createdAt: '2026-03-08T05:00:00.000Z',
      updatedAt: '2026-03-08T05:00:00.000Z',
    }
    const forecastedAfterGap = ns.forecastSchedule(
      springJob,
      Date.parse('2026-03-08T08:00:00.000Z'),
      5,
      Date.parse('2026-03-08T05:59:00.000Z'),
    )
    // 4 runs occurred on 2026-03-08 (06:00Z, 06:15Z, 06:30Z, 06:45Z), leaving exactly 1 remaining run on 2026-03-09T05:00:00.000Z (01:00 EDT)
    assert.deepEqual(forecastedAfterGap, ['2026-03-09T05:00:00.000Z'])

    // Also verify nextWindow when window.start itself falls inside spring-forward gap
    const gapStartWindow = { start: '02:30', end: '04:00', timezone: 'America/New_York' }
    assert.equal(
      new Date(ns.nextWindow(gapStartWindow, Date.parse('2026-03-08T06:00:00.000Z'))).toISOString(),
      '2026-03-08T07:00:00.000Z',
    )
    const swallowedGapWindow = { start: '02:15', end: '02:45', timezone: 'America/New_York' }
    assert.equal(
      new Date(ns.nextWindow(swallowedGapWindow, Date.parse('2026-03-08T06:00:00.000Z'))).toISOString(),
      '2026-03-09T06:15:00.000Z',
    )

    // 4B. Fall-back overlap: 2026-11-01 America/New_York (01:00..01:59 occurs twice: EDT UTC-4 05:00..06:00Z, then EST UTC-5 06:00..07:00Z)
    const fallWindow = { start: '01:30', end: '02:00', timezone: 'America/New_York' }
    // Before first 01:30 (at 01:15 EDT = 05:15Z) -> returns 01:30 EDT (05:30Z)
    assert.equal(
      new Date(ns.nextWindow(fallWindow, Date.parse('2026-11-01T05:15:00.000Z'))).toISOString(),
      '2026-11-01T05:30:00.000Z',
    )
    // After fall-back at 01:16 EST (06:16Z) -> must return 01:30 EST (06:30Z) on the SAME day, NOT 2026-11-02!
    const after0116Est = Date.parse('2026-11-01T06:16:00.000Z')
    assert.equal(ns.inWindow(fallWindow, after0116Est), false)
    assert.equal(
      new Date(ns.nextWindow(fallWindow, after0116Est)).toISOString(),
      '2026-11-01T06:30:00.000Z',
      'nextWindow after 01:16 EST on fall-back day must return 01:30 EST (06:30Z) on 2026-11-01',
    )

    // Verify nextOccurrence / preview for an interval schedule across BOTH occurrences of [01:30, 01:50) on 2026-11-01
    const fallSpec = {
      rule: { kind: 'interval', everySeconds: 900, anchor: '2026-11-01T05:00:00.000Z' },
      window: { start: '01:30', end: '01:50', timezone: 'America/New_York' },
    }
    const fallPreview = ns.preview(fallSpec, Date.parse('2026-11-01T05:00:00.000Z'), 4)
    assert.deepEqual(fallPreview, [
      '2026-11-01T05:30:00.000Z', // 01:30 EDT
      '2026-11-01T05:45:00.000Z', // 01:45 EDT
      '2026-11-01T06:30:00.000Z', // 01:30 EST (second occurrence on same day!)
      '2026-11-01T06:45:00.000Z', // 01:45 EST (second occurrence on same day!)
    ])

    // Verify windowEnd during second occurrence (01:15 EST = 06:15Z) resolves to 01:45 EST (06:45Z), not 01:45 EDT (05:45Z in the past)
    const fallOverlapEndWindow = { start: '01:00', end: '01:45', timezone: 'America/New_York' }
    assert.equal(
      new Date(ns.windowEnd(fallOverlapEndWindow, Date.parse('2026-11-01T05:15:00.000Z'))).toISOString(),
      '2026-11-01T05:45:00.000Z',
    )
    assert.equal(
      new Date(ns.windowEnd(fallOverlapEndWindow, Date.parse('2026-11-01T06:15:00.000Z'))).toISOString(),
      '2026-11-01T06:45:00.000Z',
    )

    pass('Test 4 (R6-ENG-06): scheduler/time.ts clamps spring-forward gap windowEnd to DST transition and resolves fall-back nextWindow/windowEnd accurately')
  }

  assert.equal(unhandledRejections.length, 0, 'Expected zero unhandled rejections')
  assert.equal(uncaughtExceptions.length, 0, 'Expected zero uncaught exceptions')
  console.log(`\nALL ${checks.length} SEAT-R6-07 CHECKS PASSED`)
} finally {
  process.off('unhandledRejection', onUnhandledRejection)
  process.off('uncaughtException', onUncaughtException)
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key]
  }
  Object.assign(process.env, savedEnv)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
