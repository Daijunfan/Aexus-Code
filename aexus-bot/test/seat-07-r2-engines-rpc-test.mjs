// Seat 07 Round 2 regression suite:
// 1. NN-06 & NN-08: Bounded jsonl-rpc-client line cap, O(N) chunked UTF-8 scanning, stdout backpressure, and expanded secret redaction.
// 2. NN-09: pi-client clean close() emits zero spurious process_error; worker-runtime steer() checks liveness (!dead / client.alive()).
// 3. CAT1-03: Mid-turn unexpected process exit across pi-runtime, cline-runtime, opencode-runtime, and claude-runtime invokes host.onEnded WITHOUT preceding session:error.
// 4. CAT1-02 & NN-09: claude-runtime steer() rejects even when activeQ already pulled steerItem right before result; startup metadata probe rebinds on reconnect; driver.close() resolves within 5s bound on stalled SDK iterator.
// 5. NN-08: claude-options.ts buildOptions with nativeRemote/remoteLaunch never creates local APP_HOME/agent-access/<id>/token.
// 6. NN-10 / NN-12 / R2-PRF-01: installer.ts & login.ts timers are .unref()'d, background-agent deduplicates isUsingIsolatedTestHome, and Seat 07 files use readStoreReadOnly().
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { writeNativeProfiles } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-07-r2-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const passed = []
const pass = (label) => {
  passed.push(label)
  console.log('PASS ' + label)
}

const waitForProcessExit = async (pid, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  return false
}

try {
  const isolatedHome = path.join(temp, 'app-home')
  fs.mkdirSync(isolatedHome, { recursive: true })
  process.env.AEXUS_BOT_HOME = isolatedHome
  process.env.AEXUS_BOT_HEADLESS = '1'
  process.env.AEXUS_BOT_HIDDEN = '1'

  const mockClaudeSdk = path.join(temp, 'mock-claude-sdk.mjs')
  fs.writeFileSync(
    mockClaudeSdk,
    `let behavior = null
export function setMockClaudeBehavior(fn) { behavior = fn }
export function createSdkMcpServer(cfg) { return cfg }
export function tool(name, description, schema, handler) { return { name, description, schema, handler } }
export async function forkSession(id) { return { sessionId: id + '-fork' } }
export async function deleteSession() {}
export function query(params) {
  if (behavior) return behavior(params)
  throw new Error('No mock Claude behavior configured')
}
`,
  )

  const mockFetchModule = path.join(temp, 'mock-installer-hook.mjs')
  fs.writeFileSync(
    mockFetchModule,
    `let pendingInstallResolve = null
export function releasePendingInstall() { pendingInstallResolve?.() }
export function createHangingFetch() {
  return (_url, init) => new Promise((_resolve, reject) => {
    pendingInstallResolve = () => reject(new Error('Install aborted in test'))
    init?.signal?.addEventListener('abort', () => reject(init.signal.reason || new Error('Aborted')), { once: true })
  })
}
`,
  )

  const bundleOut = path.join(temp, 'seat-07-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export { createJsonlRpcClient, collectEnvSecrets } from './src/main/engines/jsonl-rpc-client'
        export { piClient } from './src/main/engines/pi-client'
        export { openPi } from './src/main/engines/pi-runtime'
        export { openCline } from './src/main/engines/cline-runtime'
        export { openNativeAcp } from './src/main/engines/opencode-runtime'
        export { openClaude } from './src/main/engines/claude-runtime'
        export { buildOptions } from './src/main/engines/claude-options'
        export { openWorkerRuntime } from './src/main/engines/worker-runtime'
        export { installEngine, cancelInstallation } from './src/main/engines/installer'
        export { beginEngineLogin, cancelEngineLogin } from './src/main/engines/login'
        export { isUsingIsolatedTestAppHome } from './src/main/background-agent'
        export { writeStore, readStoreReadOnly } from './src/main/store'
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
        name: 'mock-claude-sdk',
        setup(b) {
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
      provider: { fixture: { options: { apiKey: 'secret-opencode-api-key-12345' }, models: { m1: { name: 'M1' } } } },
    }),
  )
  process.env.XDG_CONFIG_HOME = opencodeCfgDir
  process.env.XDG_DATA_HOME = path.join(temp, 'xdg-data')
  process.env.XDG_STATE_HOME = path.join(temp, 'xdg-state')
  process.env.DEEPSEEK_API_KEY = 'fixture-pi-deepseek-key-12345'
  process.env.CLINE_API_KEY = 'fixture-cline-api-key-12345'

  const unit = await import(pathToFileURL(bundleOut).href)
  const { setMockClaudeBehavior } = await import(pathToFileURL(mockClaudeSdk).href)
  const { createHangingFetch } = await import(pathToFileURL(mockFetchModule).href)

  // ===========================================================================
  // Test 1: NN-06 & NN-08 Bounded jsonl-rpc-client line cap, backpressure, UTF-8 & secret redaction
  // ===========================================================================
  {
    const floodPeer = path.join(temp, 'flood-peer.cjs')
    fs.writeFileSync(
      floodPeer,
      `#!/usr/bin/env node
process.stdin.resume()
let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8')
  let nl
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    const req = JSON.parse(line)
    if (req.method === 'flood_no_newline') {
      // Write 96 KiB without any newline (> 32 KiB maxLineBytes)
      process.stdout.write(Buffer.alloc(96 * 1024, 0x61))
    } else if (req.method === 'split_utf8_and_burst') {
      for (let i = 0; i < 620; i++) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notify', params: { seq: i, text: '山海皆可平 🚀' } }) + '\\n')
      }
      const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { text: '山海皆可平 🚀', count: 620 } }) + '\\n', 'utf8')
      // Split right inside multi-byte UTF-8 sequences
      const mid1 = Math.floor(payload.length / 3)
      const mid2 = Math.floor((payload.length * 2) / 3)
      process.stdout.write(payload.subarray(0, mid1))
      setTimeout(() => {
        process.stdout.write(payload.subarray(mid1, mid2))
        setTimeout(() => process.stdout.write(payload.subarray(mid2)), 5)
      }, 5)
    }
  }
})
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )

    let overflowCaptured = null
    let errorCaptured = null
    let childPid = null
    const secretEnv = {
      ...process.env,
      MY_API_SECRET: 'super-secret-val-998877',
      AUTH_HEADER: 'Basic-Auth-Header-Secret-1122',
      BEARER_VAL: 'Bearer-Token-Value-334455',
      DB_CREDENTIAL: 'postgres-credential-667788',
      SESSION_COOKIE: 'sid=cookie-secret-value-4433',
      SHORT_FLAG: '1',
    }
    const overflowClient = unit.createJsonlRpcClient({
      label: 'OverflowTest',
      command: process.execPath,
      args: [floodPeer],
      cwd: temp,
      env: secretEnv,
      maxLineBytes: 32 * 1024,
      sigkillDelayMs: 200,
      onProcess: (ch) => {
        childPid = ch.pid
      },
      onLineOverflow: (err) => {
        overflowCaptured = err
      },
      onError: (err) => {
        errorCaptured = err
      },
    })

    // Verify expanded secret redaction
    const sample =
      'leak1=super-secret-val-998877 leak2=Basic-Auth-Header-Secret-1122 leak3=Bearer-Token-Value-334455 leak4=postgres-credential-667788 leak5=sid=cookie-secret-value-4433 flag=1'
    assert.equal(
      overflowClient.redact(sample),
      'leak1=[redacted] leak2=[redacted] leak3=[redacted] leak4=[redacted] leak5=[redacted] flag=1',
      'redact() must mask SECRET, AUTH, BEARER, CREDENTIAL, and COOKIE env values while ignoring short flags',
    )

    await assert.rejects(
      () => overflowClient.call('flood_no_newline', {}, 5000),
      /exceeded maximum allowed size/i,
      'Oversized single line without newline must reject immediately',
    )
    assert.ok(overflowCaptured && /exceeded maximum allowed size/i.test(overflowCaptured.message))
    assert.ok(errorCaptured && /exceeded maximum allowed size/i.test(errorCaptured.message))
    assert.equal(overflowClient.alive(), false)
    assert.ok(childPid && (await waitForProcessExit(childPid)), 'Overflowing child process must be terminated cleanly')
    await overflowClient.close()

    // Also test >512-line burst with async onMessage backpressure + split multi-byte UTF-8 chunks
    const receivedSeqs = []
    const burstClient = unit.createJsonlRpcClient({
      label: 'BurstTest',
      command: process.execPath,
      args: [floodPeer],
      cwd: temp,
      env: { ...process.env },
      maxLineBytes: 64 * 1024,
      onMessage: async (msg) => {
        if (msg.method === 'notify') {
          if (msg.params.seq % 150 === 0) await new Promise((r) => setTimeout(r, 5))
          assert.equal(msg.params.text, '山海皆可平 🚀')
          receivedSeqs.push(msg.params.seq)
        }
      },
    })
    const burstRes = await burstClient.call('split_utf8_and_burst', {}, 10000)
    assert.equal(burstRes.text, '山海皆可平 🚀')
    assert.equal(burstRes.count, 620)
    // Wait briefly for queued notifications after response or before response
    for (let i = 0; i < 40 && receivedSeqs.length < 620; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(receivedSeqs.length, 620)
    assert.deepEqual(receivedSeqs, Array.from({ length: 620 }, (_, i) => i), 'Backpressure queue must preserve exact FIFO ordering')
    await burstClient.close()
    pass('Test 1 (NN-06 & NN-08): Bounded jsonl-rpc-client line cap, child termination, async backpressure, UTF-8 framing & secret redaction')
  }

  // ===========================================================================
  // Test 2: NN-09 pi-client clean close() vs crash & worker-runtime steer() liveness
  // ===========================================================================
  const multiEnginePeer = path.join(temp, 'multi-engine-peer.cjs')
  fs.writeFileSync(
    multiEnginePeer,
    `#!/usr/bin/env node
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
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { sessionId: 'pi_s07', sessionFile: process.cwd() + '/pi.jsonl', thinkingLevel: 'off', model: { id: 'deepseek-chat', provider: 'deepseek' } } }) + '\\n')
      } else if (method === 'get_available_models') {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { models: [{ id: 'deepseek-chat', provider: 'deepseek', name: 'DeepSeek', input: ['text'] }] } }) + '\\n')
      } else if (method === 'get_commands') {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { commands: [] } }) + '\\n')
      } else if (method === 'get_available_thinking_levels') {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { levels: ['off'] } }) + '\\n')
      } else if (method === 'prompt') {
        const text = msg.message || ''
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: {} }) + '\\n')
        if (text.includes('HOLD_TURN')) {
          // Stay mid-turn without settling
          continue
        }
        if (text.includes('SIGKILL_SELF')) {
          setTimeout(() => process.kill(process.pid, 'SIGKILL'), 20)
          continue
        }
        if (text.includes('ALIVE_ERROR')) {
          process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Rate limit exceeded' } }) + '\\n')
          process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n')
          continue
        }
        process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n')
        process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'OK' } }) + '\\n')
        process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n')
      } else {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: {} }) + '\\n')
      }
    } else {
      if (method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } }) + '\\n')
      } else if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_s07', configOptions: [{ id: 'model', currentValue: 'fixture/m1', options: [{ value: 'fixture/m1', name: 'M1' }] }] } }) + '\\n')
      } else if (method === 'session/prompt') {
        const text = (msg.params?.prompt ?? []).map((p) => p.text || '').join('')
        if (text.includes('SIGKILL_SELF')) {
          setTimeout(() => process.kill(process.pid, 'SIGKILL'), 20)
          continue
        }
        if (text.includes('ALIVE_ERROR')) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } }) + '\\n')
          continue
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } }) + '\\n')
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
      } else {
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

  process.env.PI_BIN = multiEnginePeer
  process.env.CLINE_BIN = multiEnginePeer
  process.env.OPENCODE_BIN = multiEnginePeer

  {
    const cleanEvents = []
    const cleanPi = unit.piClient({
      cwd: temp,
      directory: path.join(temp, 'pi-clean-close'),
      sigtermDelayMs: 30,
      onEvent: (ev) => cleanEvents.push(ev),
    })
    await cleanPi.call('prompt', { message: 'HOLD_TURN' })
    await cleanPi.close()
    assert.equal(
      cleanEvents.filter((e) => e.type === 'process_error').length,
      0,
      'Intentional client.close() mid-turn must NOT emit process_error',
    )

    // Verify unexpected crash DOES emit process_error
    const crashEvents = []
    let crashExitResolve
    const crashExited = new Promise((r) => {
      crashExitResolve = r
    })
    const crashPi = unit.piClient({
      cwd: temp,
      directory: path.join(temp, 'pi-unexpected-crash'),
      onEvent: (ev) => crashEvents.push(ev),
      onExit: (info) => crashExitResolve(info),
    })
    await crashPi.call('prompt', { message: 'SIGKILL_SELF' })
    const exitInfo = await crashExited
    assert.equal(exitInfo.unexpected, true)
    assert.equal(crashEvents.filter((e) => e.type === 'process_error').length, 1)
    await crashPi.close()

    // Verify worker-runtime steer() checks liveness on Pi and Claude workers
    const piWorkerDir = path.join(temp, 'pi-worker-liveness')
    fs.mkdirSync(piWorkerDir, { recursive: true })
    const piWorker = await unit.openWorkerRuntime({
      id: 'w_pi_live',
      engine: 'pi',
      cwd: piWorkerDir,
      directory: path.join(piWorkerDir, 'profile'),
      permissionMode: 'bypassPermissions',
      signal: new AbortController().signal,
      turnSignal: () => new AbortController().signal,
      onProcess: () => {},
      event: () => {},
      info: () => {},
      changed: () => {},
    })
    await piWorker.close()
    await assert.rejects(() => piWorker.steer('after close'), /Pi worker not alive/)

    setMockClaudeBehavior(({ prompt }) => {
      let closed = false
      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'cw_live', model: 'claude-sonnet', slash_commands: [] }
        for await (const _msg of prompt) {
          if (closed) return
        }
      })()
      return Object.assign(gen, {
        supportedCommands: async () => [],
        supportedModels: async () => [{ value: 'claude-sonnet', displayName: 'Sonnet' }],
        interrupt: async () => {},
        close: () => {
          closed = true
        },
        setModel: async () => {},
        setPermissionMode: async () => {},
        setMaxThinkingTokens: async () => {},
        applyFlagSettings: async () => {},
      })
    })
    const claudeWorkerDir = path.join(temp, 'claude-worker-liveness')
    fs.mkdirSync(claudeWorkerDir, { recursive: true })
    const claudeWorker = await unit.openWorkerRuntime({
      id: 'w_claude_live',
      engine: 'claude',
      cwd: claudeWorkerDir,
      directory: path.join(claudeWorkerDir, 'profile'),
      permissionMode: 'bypassPermissions',
      signal: new AbortController().signal,
      turnSignal: () => new AbortController().signal,
      onProcess: () => {},
      event: () => {},
      info: () => {},
      changed: () => {},
    })
    await claudeWorker.close()
    await assert.rejects(() => claudeWorker.steer('after close'), /Claude worker closed/)

    pass('Test 2 (NN-09): pi-client clean close() emits zero process_error & worker-runtime steer() enforces liveness')
  }

  // ===========================================================================
  // Test 3: CAT1-03 Unexpected crash event order across pi, cline, opencode & claude runtimes
  // ===========================================================================
  {
    const makeHostHarness = () => {
      let state = null
      let open = true
      const log = []
      const host = {
        register: (_id, st) => {
          state = st
        },
        isOpen: () => open,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: (channel, payload) => {
          log.push({ kind: 'emit', channel, payload })
        },
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => ({ models: [], commands: [] }),
        dispatchQueued: () => {},
        onEnded: (id, reason) => {
          open = false
          log.push({ kind: 'onEnded', id, reason })
        },
      }
      return { host, getState: () => state, log, isOpen: () => open }
    }

    for (const engine of ['pi', 'cline', 'opencode']) {
      const cardId = `emp_${engine}_s07`
      const empCwd = path.join(temp, `cwd-${engine}`)
      fs.mkdirSync(empCwd, { recursive: true })
      const card = {
        id: cardId,
        title: `Emp ${engine}`,
        cwd: empCwd,
        engine,
        createdAt: Date.now(),
        managementRole: 'employee',
      }
      unit.writeStore({ ...unit.readStoreReadOnly(), sessions: [card] })

      const harness = makeHostHarness()
      const openFn = engine === 'pi' ? unit.openPi : engine === 'cline' ? unit.openCline : unit.openNativeAcp
      await openFn({
        args: { cardId, engine },
        card,
        kind: 'worker',
        engine,
        cardId,
        sessionId: `sess_${engine}_crash`,
        cwd: empCwd,
        remote: null,
        permissionMode: 'bypassPermissions',
        host: harness.host,
      })
      const st = harness.getState()

      // First: alive in-turn error -> emits session:error while keeping session alive (no onEnded)
      if (engine === 'pi' || engine === 'opencode') {
        st.driver.send('ALIVE_ERROR', [], 'task_alive_err')
        await st.driver.whenIdle()
        assert.equal(harness.isOpen(), true, `${engine} alive error must keep session open`)
        assert.ok(
          harness.log.some((e) => e.kind === 'emit' && e.channel === 'session:error'),
          `${engine} alive turn error must still emit session:error`,
        )
        assert.ok(!harness.log.some((e) => e.kind === 'onEnded'))
        harness.log.length = 0
      }

      // Second: unexpected mid-turn SIGKILL -> invokes host.onEnded WITHOUT emitting session:error!
      st.driver.send('SIGKILL_SELF', [], 'task_crash')
      await st.driver.whenIdle()
      const endedIdx = harness.log.findIndex((e) => e.kind === 'onEnded')
      assert.ok(endedIdx >= 0, `${engine} unexpected mid-turn SIGKILL must invoke host.onEnded`)
      const preEndErrors = harness.log
        .slice(0, endedIdx)
        .filter((e) => e.kind === 'emit' && (e.channel === 'session:error' || e.channel === 'session:result' || e.channel === 'session:turn-end'))
      assert.deepEqual(
        preEndErrors,
        [],
        `${engine} unexpected mid-turn crash must NOT emit session:error / session:result / session:turn-end before host.onEnded`,
      )
      await st.driver.close()
    }

    // Also test claude-runtime unexpected mid-turn crash after partial output
    {
      const cardId = 'emp_claude_crash_s07'
      const empCwd = path.join(temp, 'cwd-claude-crash')
      fs.mkdirSync(empCwd, { recursive: true })
      const card = { id: cardId, title: 'Claude Crash', cwd: empCwd, engine: 'claude', createdAt: Date.now(), managementRole: 'employee' }
      unit.writeStore({ ...unit.readStoreReadOnly(), sessions: [card] })

      setMockClaudeBehavior(({ prompt }) => {
        const gen = (async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'claude_crash_1', model: 'claude-sonnet', slash_commands: [] }
          for await (const _msg of prompt) {
            yield {
              type: 'stream_event',
              session_id: 'claude_crash_1',
              parent_tool_use_id: null,
              event: { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [] } },
            }
            throw new Error('Claude subprocess killed by SIGKILL mid-stream')
          }
        })()
        return Object.assign(gen, {
          supportedCommands: async () => [],
          supportedModels: async () => [{ value: 'claude-sonnet', displayName: 'Sonnet' }],
          interrupt: async () => {},
          close: () => {},
          setModel: async () => {},
          setPermissionMode: async () => {},
          setMaxThinkingTokens: async () => {},
          applyFlagSettings: async () => {},
        })
      })

      const harness = makeHostHarness()
      await unit.openClaude({
        args: { cardId, engine: 'claude', model: 'claude-sonnet' },
        card,
        kind: 'worker',
        engine: 'claude',
        cardId,
        sessionId: 'sess_claude_crash',
        cwd: empCwd,
        remote: null,
        permissionMode: 'bypassPermissions',
        host: harness.host,
      })
      const st = harness.getState()
      st.driver.send('TRIGGER_CRASH', [], 'task_claude_crash')
      await st.finished
      const endedIdx = harness.log.findIndex((e) => e.kind === 'onEnded')
      assert.ok(endedIdx >= 0, 'claude-runtime unexpected crash must invoke host.onEnded')
      assert.match(harness.log[endedIdx].reason ?? '', /SIGKILL/i)
      const preEndErrors = harness.log
        .slice(0, endedIdx)
        .filter((e) => e.kind === 'emit' && (e.channel === 'session:error' || e.channel === 'session:result' || e.channel === 'session:turn-end'))
      assert.deepEqual(preEndErrors, [], 'claude-runtime unexpected crash must NOT emit session:error before host.onEnded')
    }

    pass('Test 3 (CAT1-03): pi, cline, opencode & claude runtimes invoke host.onEnded without preceding session:error on unexpected mid-turn crash')
  }

  // ===========================================================================
  // Test 4: CAT1-02 & NN-09 claude-runtime pulled-steer race, reconnect probe rebind & bounded close()
  // ===========================================================================
  {
    const cardId = 'emp_claude_races_s07'
    const empCwd = path.join(temp, 'cwd-claude-races')
    fs.mkdirSync(empCwd, { recursive: true })
    const card = { id: cardId, title: 'Claude Races', cwd: empCwd, engine: 'claude', createdAt: Date.now(), managementRole: 'employee' }
    unit.writeStore({ ...unit.readStoreReadOnly(), sessions: [card] })

    // 4a & 4b: First query dies immediately before output (testing reconnect + metadata probe rebind!),
    // second query keeps a live prompt.next() reader (so steerItem is ALREADY pulled off AsyncQueue!) right as result arrives!
    let queryCount = 0
    let finishTurn1
    const executedPrompts = []
    setMockClaudeBehavior(({ prompt }) => {
      const myIdx = ++queryCount
      let closed = false
      if (myIdx === 1) {
        // Initial query fails before emitting any turn output, AND its metadata probe rejects after replacement!
        const gen = (async function* () {
          for await (const _msg of prompt) {
            throw new Error('Stale initial SSH transport closed before output')
          }
        })()
        return Object.assign(gen, {
          supportedCommands: () => new Promise((_, rej) => setTimeout(() => rej(new Error('Dead initial query commands failed')), 40)),
          supportedModels: () => new Promise((_, rej) => setTimeout(() => rej(new Error('Dead initial query models failed')), 40)),
          interrupt: async () => {},
          close: () => {
            closed = true
          },
          setModel: async () => {},
          setPermissionMode: async () => {},
          setMaxThinkingTokens: async () => {},
          applyFlagSettings: async () => {},
        })
      }

      // Query >= 2: actively polls prompt.next() concurrently while turn is running (matching real Claude SDK!)
      const pulledBuffer = []
      let wakeGen = null
      const iter = prompt[Symbol.asyncIterator]()
      const pumpInput = async () => {
        while (!closed) {
          const next = await iter.next()
          if (next.done || closed) break
          pulledBuffer.push(next.value)
          wakeGen?.()
        }
      }
      void pumpInput()

      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'claude_reconnected_s1', model: 'claude-sonnet', slash_commands: [] }
        while (!closed) {
          while (!closed && pulledBuffer.length === 0) {
            await new Promise((r) => {
              wakeGen = r
            })
            wakeGen = null
          }
          if (closed) return
          const msg = pulledBuffer.shift()
          const text = typeof msg.message.content === 'string' ? msg.message.content : ''
          executedPrompts.push({ queryIdx: myIdx, text })
          yield {
            type: 'stream_event',
            session_id: 'claude_reconnected_s1',
            parent_tool_use_id: null,
            event: { type: 'message_start', message: { id: 'm_' + myIdx, role: 'assistant', content: [] } },
          }
          if (text === 'TURN_1') {
            await new Promise((r) => {
              finishTurn1 = r
            })
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: 'claude_reconnected_s1',
            usage: { input_tokens: 1, output_tokens: 1 },
            total_cost_usd: 0,
          }
        }
      })()
      return Object.assign(gen, {
        supportedCommands: async () => [{ name: '/review', description: 'Review', argumentHint: '' }],
        supportedModels: async () => [{ value: 'claude-sonnet', displayName: 'Sonnet' }],
        interrupt: async () => {},
        close: () => {
          closed = true
          wakeGen?.()
        },
        setModel: async () => {},
        setPermissionMode: async () => {},
        setMaxThinkingTokens: async () => {},
        applyFlagSettings: async () => {},
      })
    })

    let state4
    const events4 = []
    await unit.openClaude({
      args: { cardId, engine: 'claude', model: 'claude-sonnet' },
      card,
      kind: 'worker',
      engine: 'claude',
      cardId,
      sessionId: 'sess_claude_races',
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: {
        register: (_id, st) => {
          state4 = st
        },
        isOpen: () => true,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: (ch, payload) => events4.push({ ch, payload }),
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => undefined,
        dispatchQueued: () => {},
        onEnded: () => {},
      },
    })

    state4.driver.send('TURN_1', [], 'task_t1')
    for (let i = 0; i < 60 && !finishTurn1; i++) await new Promise((r) => setTimeout(r, 15))
    assert.ok(finishTurn1, 'Should transparently reconnect from query 1 to query 2 and start TURN_1')
    // Wait 60ms so query 1's stale metadata probe rejection settles AND query 2's rebound metadata probe succeeds
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(
      events4.filter((e) => e.ch === 'session:error').length,
      0,
      'Stale initial query metadata failure must not emit session:error after reconnect',
    )
    assert.ok(
      events4.some((e) => e.ch === 'session:meta' && e.payload.commands?.some((c) => c.name === '/review')),
      'Reconnected query must emit rebound startup metadata',
    )

    // Now trigger the exact pulled-steer vs result race:
    // pumpInput() in Query 2 is ALREADY awaiting iter.next(), so calling steer() immediately hands steerItem
    // to iter.next() (removing it from AsyncQueue.items!), while finishTurn1() yields Turn 1's result on the same tick!
    const steerPromise = state4.driver.steer('PULLED_STEER_RACING_RESULT')
    finishTurn1()
    await assert.rejects(
      () => steerPromise,
      /Turn ended before steered message could be injected/,
      'steer() must reject even when activeQ already pulled steerItem right before yielding result',
    )
    await state4.driver.whenIdle()
    await new Promise((r) => setTimeout(r, 40))
    assert.ok(
      !executedPrompts.some((p) => p.text === 'PULLED_STEER_RACING_RESULT'),
      'Recycled query must prevent rejected pulled steerItem from running an orphan turn',
    )

    // Verify subsequent Turn 2 runs cleanly on the recycled query
    state4.driver.send('TURN_2_CLEAN', [], 'task_t2')
    await state4.driver.whenIdle()
    assert.ok(executedPrompts.some((p) => p.text === 'TURN_2_CLEAN'))
    await state4.driver.close()

    // 4c: Stalled SDK iterator that never resolves next() even after close() -> driver.close() resolves within 5s bound
    setMockClaudeBehavior(() => {
      const stalled = {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise(() => {}), // Stalls forever, ignoring close() and abortController
          }
        },
      }
      return Object.assign(stalled, {
        supportedCommands: async () => [],
        supportedModels: async () => [{ value: 'claude-sonnet', displayName: 'Sonnet' }],
        interrupt: async () => {},
        close: () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        setMaxThinkingTokens: async () => {},
        applyFlagSettings: async () => {},
      })
    })
    let stalledState
    await unit.openClaude({
      args: { cardId, engine: 'claude', model: 'claude-sonnet' },
      card,
      kind: 'worker',
      engine: 'claude',
      cardId,
      sessionId: 'sess_claude_stalled',
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: {
        register: (_id, st) => {
          stalledState = st
        },
        isOpen: () => true,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: () => {},
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => undefined,
        dispatchQueued: () => {},
        onEnded: () => {},
      },
    })
    const closeStart = Date.now()
    await stalledState.driver.close()
    const elapsed = Date.now() - closeStart
    assert.ok(elapsed >= 4500 && elapsed < 5800, `driver.close() on stalled iterator must honor the 5s timeout bound (got ${elapsed}ms)`)

    pass('Test 4 (CAT1-02 & NN-09): claude-runtime pulled-steer race rejection, reconnect metadata probe rebind & 5s bounded close()')
  }

  // ===========================================================================
  // Test 5: NN-08 claude-options.ts nativeRemote & remoteLaunch local token isolation
  // ===========================================================================
  {
    const remoteEmpId = 'emp_native_remote_no_token'
    const tunnelEmpId = 'emp_tunnel_remote_no_token'
    const localEmpId = 'emp_local_with_token'
    const empCwd = path.join(temp, 'cwd-options-check')
    fs.mkdirSync(empCwd, { recursive: true })
    unit.writeStore({
      ...unit.readStoreReadOnly(),
      sessions: [
        { id: remoteEmpId, title: 'Remote Claude', cwd: '/remote/work', engine: 'claude', kind: 'cloud-native-worker', createdAt: Date.now(), managementRole: 'employee' },
        { id: tunnelEmpId, title: 'Tunnel Claude', cwd: empCwd, engine: 'claude', kind: 'worker', createdAt: Date.now(), managementRole: 'employee' },
        { id: localEmpId, title: 'Local Claude', cwd: empCwd, engine: 'claude', kind: 'worker', createdAt: Date.now(), managementRole: 'employee' },
      ],
    })

    const nativeRemoteOpts = unit.buildOptions({
      employeeId: remoteEmpId,
      cwd: '/remote/work',
      nativeRemote: { hostId: 'h1', host: '10.0.0.9', port: 22, user: 'ubuntu', os: 'linux', authType: 'agent', directory: '/remote/work' },
    })
    assert.deepEqual(nativeRemoteOpts.env, {})
    assert.equal(
      fs.existsSync(path.join(isolatedHome, 'agent-access', remoteEmpId, 'token')),
      false,
      'buildOptions with nativeRemote must NOT write local APP_HOME/agent-access/<id>/token',
    )

    unit.buildOptions({
      employeeId: tunnelEmpId,
      cwd: empCwd,
      remoteLaunch: { cwd: empCwd, instructions: 'cloud tunnel', server: { command: process.execPath, args: [] } },
    })
    assert.equal(
      fs.existsSync(path.join(isolatedHome, 'agent-access', tunnelEmpId, 'token')),
      false,
      'buildOptions with remoteLaunch must NOT write local APP_HOME/agent-access/<id>/token',
    )

    const localOpts = unit.buildOptions({
      employeeId: localEmpId,
      cwd: empCwd,
    })
    assert.equal(
      fs.existsSync(path.join(isolatedHome, 'agent-access', localEmpId, 'token')),
      true,
      'Local Claude employee must still receive local agent-access token',
    )
    assert.equal(
      localOpts.env?.AEXUS_BOT_TOKEN_FILE,
      path.join(isolatedHome, 'agent-access', localEmpId, 'token'),
    )

    pass('Test 5 (NN-08): buildOptions skips local token file creation for nativeRemote and remoteLaunch while preserving local employees')
  }

  // ===========================================================================
  // Test 6: NN-10 / NN-12 / R2-PRF-01 Timer .unref(), background-agent deduplication & zero readStore()
  // ===========================================================================
  {
    const activeRefdTimeouts = () =>
      process._getActiveHandles().filter((h) => h?.constructor?.name === 'Timeout').length

    // 6a. Verify installer.ts 5-min timer is unref'd (does not increment ref'd Timeout handles)
    const origFetch = globalThis.fetch
    globalThis.fetch = createHangingFetch()
    let installJob
    try {
      await new Promise((r) => setTimeout(r, 20))
      const beforeHandles = activeRefdTimeouts()
      installJob = unit.installEngine('pi', true)
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(
        activeRefdTimeouts(),
        beforeHandles,
        'installer.ts 5-minute timeout must be .unref()d so it does not hold the event loop open',
      )
    } finally {
      if (installJob) await unit.cancelInstallation(installJob.id).catch(() => {})
      globalThis.fetch = origFetch
    }

    // 6b. Verify login.ts 10-min timer does not keep a bare Node event loop alive!
    const fastExitCodex = path.join(temp, 'hanging-unref-codex.cjs')
    fs.writeFileSync(
      fastExitCodex,
      `#!/usr/bin/env node
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )
    const probeScript = path.join(temp, 'verify-login-unref.cjs')
    fs.writeFileSync(
      probeScript,
      `const fs = require('node:fs')
process.env.AEXUS_BOT_HOME = ${JSON.stringify(isolatedHome)}
process.env.CODEX_BIN = ${JSON.stringify(fastExitCodex)}
const mod = require(${JSON.stringify(bundleOut)})
const before = process._getActiveHandles().filter((h) => h?.constructor?.name === 'Timeout').length
const login = mod.beginEngineLogin('codex')
const after = process._getActiveHandles().filter((h) => h?.constructor?.name === 'Timeout').length
if (after !== before) {
  console.error('Refd Timeout count increased from', before, 'to', after)
  process.exit(2)
}
// Unref child & its stdio streams: if login.ts 10-min timer is properly .unref()'d, Node exits immediately with code 0!
for (const h of process._getActiveHandles()) {
  if (typeof h?.unref === 'function') h.unref()
}
process.on('exit', () => {
  try { mod.cancelEngineLogin(login.id) } catch {}
})
`,
    )
    const sub = spawnSync(process.execPath, [probeScript], { timeout: 4000, encoding: 'utf8' })
    assert.equal(sub.status, 0, `Bare Node subprocess must exit immediately when login.ts timer is .unref()d: ${sub.stderr}`)

    // 6c. Verify background-agent.ts isUsingIsolatedTestAppHome() & Seat 07 zero readStore() callers
    assert.equal(unit.isUsingIsolatedTestAppHome(), true)
    const seat07CheckFiles = [
      'src/main/engines/claude-options.ts',
      'src/main/engines/claude-runtime.ts',
      'src/main/engines/pi-runtime.ts',
      'src/main/initialization-state.ts',
      'src/main/initialization.ts',
    ]
    for (const rel of seat07CheckFiles) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8')
      assert.ok(!/\breadStore\s*\(/.test(src), `${rel} must use readStoreReadOnly() instead of mutable readStore()`)
      assert.ok(/\breadStoreReadOnly\s*\(/.test(src), `${rel} must call readStoreReadOnly()`)
    }
    const bgSrc = fs.readFileSync(path.join(root, 'src/main/background-agent.ts'), 'utf8')
    assert.ok(bgSrc.includes("from './bot-bridge/native-host'"), 'background-agent.ts must reuse isUsingIsolatedTestHome from bot-bridge/native-host')
    assert.ok(!bgSrc.includes('function isIsolatedTestHome'), 'background-agent.ts must not duplicate isIsolatedTestHome')

    pass('Test 6 (NN-10 / NN-12 / R2-PRF-01): installer.ts & login.ts timers .unref()d, background-agent deduplicated & readStoreReadOnly() migrated')
  }

  console.log(`\nALL ${passed.length} SEAT-07 R2 CHECKS PASSED`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
