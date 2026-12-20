// Seat 09 regression suite: JSONL RPC consolidation/teardown, Codex discussion liveness & unexpected exit,
// Claude steer race & nativeRemote Bash(agents *), Worker concurrent send() guard, and Scheduler restore/merge safety.
// Strictly uses isolated temporary AEXUS_BOT_HOME and deterministic local fixtures (zero paid/network calls).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { writeNativeProfiles } from './fixtures/native-profiles.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-09-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

try {
  // Build an isolated unit bundle with controlled mocks for Claude SDK and Tunnel python gateway
  const mockClaudeSdk = path.join(temp, 'mock-claude-sdk.mjs')
  fs.writeFileSync(
    mockClaudeSdk,
    `import { randomUUID } from 'node:crypto'
let behavior = null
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

  const unitOut = path.join(temp, 'seat-09-unit.cjs')
  const IsolatedHome = path.join(temp, 'unit-home')
  fs.mkdirSync(IsolatedHome, { recursive: true })
  process.env.AEXUS_BOT_HOME = IsolatedHome

  await build({
    stdin: {
      contents: `
        export { createJsonlRpcClient } from './src/main/engines/jsonl-rpc-client'
        export { nativeAcpClient } from './src/main/engines/acp-client'
        export { piClient } from './src/main/engines/pi-client'
        export { clineClient } from './src/main/engines/cline-client'
        export { configureEngine } from './src/main/engines/configuration'
        export { openCodexDiscussion } from './src/main/engines/codex-discussion'
        export { openCodex } from './src/main/engines/codex-runtime'
        export { openClaude } from './src/main/engines/claude-runtime'
        export { buildOptions } from './src/main/engines/claude-options'
        export { openWorkerRuntime } from './src/main/engines/worker-runtime'
        export { writeStore, readStore } from './src/main/store'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    outfile: unitOut,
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

  // ---------------------------------------------------------------------------
  // 1. CAT5-05 & CAT6-07: piClient, clineClient, nativeAcpClient SIGTERM & zero timer leaks
  // ---------------------------------------------------------------------------
  const rpcPeerScript = path.join(temp, 'rpc-sigterm-peer.cjs')
  fs.writeFileSync(
    rpcPeerScript,
    `#!/usr/bin/env node
const fs = require('node:fs')
const markerFile = process.env.SEAT09_SIGNAL_MARKER
const ignoreSigterm = process.env.SEAT09_IGNORE_SIGTERM === '1'
const isPi = process.argv.includes('rpc')
// Intentionally ignore stdin EOF so shutdown MUST rely on SIGTERM (and SIGKILL when ignoreSigterm=1).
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
    if (method === 'hang_forever') continue // Leave pending request timer active!
    if (isPi) {
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { ok: true, models: [] } }) + '\\n')
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, sessionId: 'ses_1' } }) + '\\n')
    }
  }
})
process.on('SIGTERM', () => {
  if (markerFile) fs.writeFileSync(markerFile, 'SIGTERM')
  if (!ignoreSigterm) process.exit(0)
})
setInterval(() => {}, 1000)
`,
    { mode: 0o755 },
  )

  process.env.PI_BIN = rpcPeerScript
  process.env.CLINE_BIN = rpcPeerScript
  process.env.OPENCODE_BIN = rpcPeerScript
  process.env.CODEX_BIN = path.join(root, 'test/fixtures/initialization-codex.cjs')
  process.env.CLINE_DATA_DIR = path.join(temp, 'native-cline/data')
  process.env.PI_CODING_AGENT_DIR = path.join(temp, 'native-pi')
  process.env.DSH_HOME = path.join(temp, 'native-deepseek')
  process.env.AC_INIT_FIXTURE = path.join(temp, 'init-control')
  fs.mkdirSync(process.env.AC_INIT_FIXTURE, { recursive: true })
  fs.writeFileSync(path.join(process.env.AC_INIT_FIXTURE, 'release-all'), '')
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

  const unit = await import(pathToFileURL(unitOut).href)
  const { setMockClaudeBehavior } = await import(pathToFileURL(mockClaudeSdk).href)

  const activeUserTimeouts = () =>
    process._getActiveHandles().filter((h) => h?.constructor?.name === 'Timeout').length

  // Wait a tick for any module-init timers to settle, then snapshot baseline
  await new Promise((r) => setTimeout(r, 30))
  const baselineTimeouts = activeUserTimeouts()

  for (const kind of ['pi', 'cline', 'acp']) {
    const marker = path.join(temp, `sig-${kind}.txt`)
    process.env.SEAT09_SIGNAL_MARKER = marker
    delete process.env.SEAT09_IGNORE_SIGTERM
    const dir = path.join(temp, `client-${kind}`)
    const client =
      kind === 'pi'
        ? unit.piClient({ cwd: temp, directory: dir, sigtermDelayMs: 40, env: { DEEPSEEK_API_KEY: 'secret-pi-api-key-12345' } })
        : kind === 'cline'
          ? await unit.clineClient({ cwd: temp, directory: dir, env: { CLINE_API_KEY: 'secret-cline-api-key-12345' } })
          : unit.nativeAcpClient({ engine: 'opencode', cwd: temp, directory: dir })

    assert.equal(client.alive(), true)
    assert.equal(client.redact(`token=secret-${kind === 'acp' ? 'opencode' : kind}-api-key-12345`), 'token=[redacted]')
    const okRes = await client.call(kind === 'pi' ? 'get_available_models' : 'initialize', {})
    assert.ok(okRes)

    // Issue a long-timeout call that never replies, then close concurrently twice
    const hungCall = assert.rejects(client.call('hang_forever', {}, 60000), /closed|exited/i)
    await Promise.all([client.close(), client.close(), hungCall])
    assert.equal(client.alive(), false)
    assert.equal(fs.readFileSync(marker, 'utf8'), 'SIGTERM', `${kind} must send SIGTERM on close()`)
  }

  // Also test SIGKILL escalation when a process ignores SIGTERM
  {
    const marker = path.join(temp, 'sig-stubborn.txt')
    process.env.SEAT09_SIGNAL_MARKER = marker
    process.env.SEAT09_IGNORE_SIGTERM = '1'
    const stubborn = unit.createJsonlRpcClient({
      label: 'Stubborn',
      command: rpcPeerScript,
      args: ['acp'],
      cwd: temp,
      env: { ...process.env },
      sigtermDelayMs: 0,
      sigkillDelayMs: 80,
    })
    await stubborn.call('initialize', {})
    await stubborn.close()
    assert.equal(stubborn.alive(), false)
    assert.equal(fs.readFileSync(marker, 'utf8'), 'SIGTERM')
    delete process.env.SEAT09_IGNORE_SIGTERM
  }

  await new Promise((r) => setTimeout(r, 30))
  assert.equal(
    activeUserTimeouts(),
    baselineTimeouts,
    'All pending call timers and SIGTERM/SIGKILL fallback timers must be cleared on close()',
  )
  pass('CAT5-05 & CAT6-07: piClient, clineClient, nativeAcpClient send SIGTERM, escalate cleanly, and leak zero timers')

  // ---------------------------------------------------------------------------
  // 2. CAT1-06 & CAT1-03: openCodexDiscussion alive() + reconnect & codex-runtime host.onEnded
  // ---------------------------------------------------------------------------
  {
    // Local openCodexDiscussion liveness
    const localDiscussion = await unit.openCodexDiscussion({ cardId: 'local-emp', nativeRemote: undefined })
    assert.equal(localDiscussion.alive(), true)
    await localDiscussion.close()
    assert.equal(localDiscussion.alive(), false)

    // Remote openCodexDiscussion liveness using a mock python binary that mimics agent_process.py gateway
    const fakePythonDir = path.join(temp, 'fake-python-bin')
    fs.mkdirSync(fakePythonDir, { recursive: true })
    const gatewayLog = path.join(temp, 'gateway-spawns.jsonl')
    let portCounterFile = path.join(temp, 'gateway-port-seq.txt')
    fs.writeFileSync(portCounterFile, '43100')
    const fakePython = path.join(fakePythonDir, 'python3')
    const crashingCodex = path.join(temp, 'crashing-codex.cjs')
    const codexUrlsFile = path.join(temp, 'codex-discussion-urls.jsonl')
    fs.writeFileSync(
      fakePython,
      `#!${process.execPath}
const fs = require('node:fs')
if (process.argv[3] !== 'gateway') {
  require(${JSON.stringify(crashingCodex)})
} else {
  const seqFile = ${JSON.stringify(portCounterFile)}
  const logFile = ${JSON.stringify(gatewayLog)}
  const nextPort = Number(fs.readFileSync(seqFile, 'utf8')) + 1
  fs.writeFileSync(seqFile, String(nextPort))
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, port: nextPort, args: process.argv.slice(2) }) + '\\n')
  process.stderr.write('Allocated port ' + nextPort + '\\n')
  process.on('SIGTERM', () => process.exit(0))
  setInterval(() => {}, 1000)
}
`,
      { mode: 0o755 },
    )
    const origPath = process.env.PATH
    process.env.PATH = `${fakePythonDir}${path.delimiter}${origPath}`
    try {
      const fakeRemoteTarget = {
        hostId: 'h_test',
        host: '127.0.0.1',
        port: 22,
        user: 'tester',
        os: 'linux',
        authType: 'agent',
        directory: '/tmp/remote-work',
      }
      const remoteHandle = await unit.openCodexDiscussion({ cardId: 'remote-emp', nativeRemote: fakeRemoteTarget })
      assert.equal(remoteHandle.alive(), true)
      assert.match(remoteHandle.url, /:43101\/discussion\//)
      const firstSpawn = JSON.parse(fs.readFileSync(gatewayLog, 'utf8').trim().split('\n')[0])
      // Simulate SSH tunnel drop!
      process.kill(firstSpawn.pid, 'SIGKILL')
      for (let i = 0; i < 50 && remoteHandle.alive(); i++) await new Promise((r) => setTimeout(r, 20))
      assert.equal(remoteHandle.alive(), false, 'alive() must turn false immediately when gateway process exits')
      await remoteHandle.close()

      // Verify codex-runtime reopens dead discussion tunnel AND invokes host.onEnded on unexpected Codex crash
      fs.writeFileSync(
        crashingCodex,
        `#!${process.execPath}
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
let threadId = 'thr_seat09'
rl.on('line', (line) => {
  const req = JSON.parse(line)
  if (req.id === undefined) return
  if (req.method === 'initialize') return send({ id: req.id, result: { userAgent: 'fixture' } })
  if (req.method === 'config/read') return send({ id: req.id, result: { config: { model: 'gpt-6-luna' } } })
  if (req.method === 'model/list') return send({ id: req.id, result: { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', isDefault: true }], nextCursor: null } })
  if (req.method === 'thread/start' || req.method === 'thread/resume') {
    const url = req.params?.config?.['mcp_servers.aexus_bot']?.url
    fs.appendFileSync(${JSON.stringify(codexUrlsFile)}, JSON.stringify({ url }) + '\\n')
    return send({ id: req.id, result: { thread: { id: threadId, turns: [] } } })
  }
  if (req.method === 'thread/settings/update') return send({ id: req.id, result: {} })
  if (req.method === 'turn/start') {
    const text = (req.params?.input ?? []).map((x) => x.text || '').join('')
    send({ id: req.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } })
    send({ method: 'turn/started', params: { threadId, turn: { id: 'turn_1' } } })
    if (text.includes('CRASH_NOW')) {
      process.stderr.write('Simulated sudden Codex crash\\n')
      setTimeout(() => process.exit(1), 20)
      return
    }
    send({ method: 'item/completed', params: { threadId, turnId: 'turn_1', item: { id: 'a1', type: 'agentMessage', text: 'OK' } } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_1', status: 'completed' } } })
  }
})
`,
        { mode: 0o755 },
      )
      process.env.CODEX_BIN = crashingCodex
      const cardId = 'emp_codex_09'
      const empCwd = path.join(temp, 'emp-codex-cwd')
      fs.mkdirSync(empCwd, { recursive: true })
      unit.writeStore({
        ...unit.readStore(),
        sessions: [
          {
            id: cardId,
            title: 'Codex Seat09',
            cwd: empCwd,
            engine: 'codex',
            createdAt: Date.now(),
            managementRole: 'employee',
          },
        ],
      })

      let liveState
      let openFlag = true
      const events = []
      const endedCalls = []
      const host = {
        register: (_id, st) => {
          liveState = st
        },
        isOpen: () => openFlag,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: (ch, payload) => events.push({ ch, payload }),
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => ({ models: [], commands: [] }),
        dispatchQueued: () => {},
        onEnded: (id, reason) => {
          openFlag = false
          endedCalls.push({ id, reason })
        },
      }

      // Test local Codex turn 1 + unexpected crash on turn 2 -> triggers host.onEnded
      await unit.openCodex({
        args: { cardId, engine: 'codex', model: 'gpt-6-luna' },
        card: unit.readStore().sessions[0],
        kind: 'worker',
        engine: 'codex',
        cardId,
        sessionId: 'sess_codex_crash',
        cwd: empCwd,
        remote: null,
        permissionMode: 'bypassPermissions',
        host,
      })
      liveState.driver.send('NORMAL_TURN', [], 'task_1')
      await liveState.driver.whenIdle()
      assert.equal(endedCalls.length, 0, 'Normal turn must not invoke host.onEnded')
      assert.equal(liveState.driver.isAlive(), true)

      liveState.driver.send('CRASH_NOW', [], 'task_2')
      await liveState.driver.whenIdle()
      assert.equal(endedCalls.length, 1, 'Unexpected Codex exit must invoke host.onEnded')
      assert.equal(endedCalls[0].id, 'sess_codex_crash')
      assert.match(endedCalls[0].reason ?? '', /Simulated sudden Codex crash|stopped|ended/i)
      assert.equal(liveState.driver.isAlive(), false)
      assert.ok(events.some((e) => e.ch === 'session:error'), 'Unexpected crash must emit session:error before turn-end')

      // Test nativeRemote Codex across 2 turns where gateway tunnel drops between Turn 1 and Turn 2
      fs.rmSync(codexUrlsFile, { force: true })
      let remoteCodexState
      await unit.openCodex({
        args: { cardId, engine: 'codex', model: 'gpt-6-luna' },
        card: unit.readStore().sessions[0],
        kind: 'cloud-native-worker',
        engine: 'codex',
        cardId,
        sessionId: 'sess_codex_remote_tunnel',
        cwd: '/tmp/remote-work',
        remote: fakeRemoteTarget,
        nativeRemote: fakeRemoteTarget,
        permissionMode: 'bypassPermissions',
        host: {
          ...host,
          isOpen: () => true,
          register: (_id, st) => {
            remoteCodexState = st
          },
          onEnded: () => {},
        },
      })
      remoteCodexState.driver.send('REMOTE_TURN_1', [], 'rt_1')
      await remoteCodexState.driver.whenIdle()
      const gwLinesAfterTurn1 = fs.readFileSync(gatewayLog, 'utf8').trim().split('\n').map(JSON.parse)
      const turn1Gw = gwLinesAfterTurn1.at(-1)
      assert.equal(turn1Gw.port, 43102)
      // Kill Turn 1's reverse-SSH gateway tunnel!
      process.kill(turn1Gw.pid, 'SIGKILL')
      await new Promise((r) => setTimeout(r, 60))

      // Turn 2 MUST detect dead gateway, close it, and open a fresh tunnel on port 43103!
      remoteCodexState.driver.send('REMOTE_TURN_2', [], 'rt_2')
      await remoteCodexState.driver.whenIdle()
      const recordedUrls = fs.readFileSync(codexUrlsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l).url)
      assert.equal(recordedUrls.length, 2)
      assert.match(recordedUrls[0], /:43102\/discussion\//)
      assert.match(recordedUrls[1], /:43103\/discussion\//, 'Turn 2 must reopen a fresh reverse-SSH discussion tunnel')
      await remoteCodexState.driver.close()
    } finally {
      process.env.PATH = origPath
      process.env.CODEX_BIN = path.join(root, 'test/fixtures/initialization-codex.cjs')
    }
    pass('CAT1-06 & CAT1-03: openCodexDiscussion detects dead gateway tunnel and codex-runtime invokes host.onEnded on crash')
  }

  // ---------------------------------------------------------------------------
  // 3. CAT1-07: Remote Claude (nativeRemote) includes Bash(agents *) allowlist
  // ---------------------------------------------------------------------------
  {
    const cardId = 'emp_claude_remote_09'
    const empCwd = path.join(temp, 'emp-claude-cwd')
    fs.mkdirSync(empCwd, { recursive: true })
    unit.writeStore({
      ...unit.readStore(),
      sessions: [
        {
          id: cardId,
          title: 'Claude Remote',
          cwd: '/home/remote/work',
          engine: 'claude',
          kind: 'cloud-native-worker',
          createdAt: Date.now(),
          managementRole: 'employee',
        },
      ],
    })
    const remoteOpts = unit.buildOptions({
      employeeId: cardId,
      cwd: '/home/remote/work',
      nativeRemote: {
        hostId: 'h1',
        host: '10.0.0.2',
        port: 22,
        user: 'ubuntu',
        os: 'linux',
        authType: 'agent',
        directory: '/home/remote/work',
      },
    })
    assert.deepEqual(remoteOpts.allowedTools, ['Bash(agents *)'], 'nativeRemote Claude employee must receive Bash(agents *)')

    const tunnelOpts = unit.buildOptions({
      employeeId: cardId,
      cwd: empCwd,
      remoteLaunch: {
        cwd: empCwd,
        instructions: 'tunnel only',
        server: { command: process.execPath, args: [] },
      },
    })
    assert.ok(
      !tunnelOpts.allowedTools?.includes('Bash(agents *)'),
      'Tunnel remoteLaunch Claude must stay restricted to CLOUD_TOOLS without local Bash',
    )
    pass('CAT1-07: buildOptions grants Bash(agents *) to nativeRemote Claude employees while keeping remoteLaunch isolated')
  }

  // ---------------------------------------------------------------------------
  // 4. CAT1-02: Claude driver.steer() rejects when turn is ending/interrupting/closed
  // ---------------------------------------------------------------------------
  {
    const cardId = 'emp_claude_steer_09'
    const empCwd = path.join(temp, 'emp-claude-steer')
    fs.mkdirSync(empCwd, { recursive: true })
    unit.writeStore({
      ...unit.readStore(),
      sessions: [
        {
          id: cardId,
          title: 'Claude Steer',
          cwd: empCwd,
          engine: 'claude',
          createdAt: Date.now(),
          managementRole: 'employee',
        },
      ],
    })

    let releaseTurn
    let receivedSteers = []
    setMockClaudeBehavior(({ prompt }) => {
      let closed = false
      let interrupted = false
      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'claude_s1', model: 'claude-sonnet', slash_commands: [] }
        for await (const msg of prompt) {
          if (closed) return
          const text = typeof msg.message.content === 'string' ? msg.message.content : ''
          if (text.startsWith('STEER_ACTIVE')) {
            receivedSteers.push(text)
            continue
          }
          yield {
            type: 'stream_event',
            session_id: 'claude_s1',
            parent_tool_use_id: null,
            event: { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [] } },
          }
          // Wait for external trigger before emitting result; do NOT poll prompt.next() until after result!
          await new Promise((r) => {
            releaseTurn = r
          })
          yield {
            type: 'result',
            subtype: interrupted ? 'error_during_execution' : 'success',
            is_error: interrupted,
            errors: interrupted ? ['Interrupted'] : [],
            session_id: 'claude_s1',
            usage: { input_tokens: 1, output_tokens: 1 },
            total_cost_usd: 0,
          }
        }
      })()
      return Object.assign(gen, {
        supportedCommands: async () => [],
        supportedModels: async () => [{ value: 'claude-sonnet', displayName: 'Sonnet' }],
        interrupt: async () => {
          interrupted = true
          releaseTurn?.()
        },
        close: () => {
          closed = true
          releaseTurn?.()
        },
        setModel: async () => {},
        setPermissionMode: async () => {},
        setMaxThinkingTokens: async () => {},
        applyFlagSettings: async () => {},
      })
    })

    let claudeState
    let open = true
    await unit.openClaude({
      args: { cardId, engine: 'claude', model: 'claude-sonnet' },
      card: unit.readStore().sessions[0],
      kind: 'worker',
      engine: 'claude',
      cardId,
      sessionId: 'sess_claude_steer',
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: {
        register: (_id, st) => {
          claudeState = st
        },
        isOpen: () => open,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: () => {},
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => undefined,
        dispatchQueued: () => {},
        onEnded: () => {
          open = false
        },
      },
    })

    // Reject steer when idle
    await assert.rejects(() => claudeState.driver.steer('IDLE_STEER'), /没有运行中的 Claude 回合/)

    // Start turn
    claudeState.driver.send('PRIMARY_TURN', [], 't1')
    for (let i = 0; i < 50 && !releaseTurn; i++) await new Promise((r) => setTimeout(r, 10))
    assert.ok(releaseTurn)

    // Race: release the turn's result AND call steer() on the exact same tick while result lands!
    releaseTurn()
    await assert.rejects(
      () => claudeState.driver.steer('LATE_RACE_STEER'),
      /没有运行中的 Claude 回合/,
      'Steer racing with turn completion must reject and retract buffered input',
    )
    await claudeState.driver.whenIdle()
    // Wait an extra tick to ensure no orphan turn started from retracted steerItem!
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(claudeState.running, false, 'Retracted steer must never start an untracked background turn')

    // Also verify steer during interrupt() rejects immediately
    releaseTurn = null
    claudeState.driver.send('INTERRUPT_TURN', [], 't2')
    for (let i = 0; i < 50 && !releaseTurn; i++) await new Promise((r) => setTimeout(r, 10))
    const intPromise = claudeState.driver.interrupt()
    await assert.rejects(() => claudeState.driver.steer('DURING_INTERRUPT'), /没有运行中的 Claude 回合/)
    await intPromise
    await claudeState.driver.close()
    pass('CAT1-02: claude-runtime steer() rejects on idle, interrupting, or concurrently-ending turns without orphan turns')
  }

  // ---------------------------------------------------------------------------
  // 5. CAT6-08: worker-runtime.ts concurrent send() serialization guard
  // ---------------------------------------------------------------------------
  {
    // Test Pi, ACP (opencode), and Claude workers with held turn 1 + concurrent turn 2
    const workerHoldScript = path.join(temp, 'worker-hold-peer.cjs')
    const releaseMarker = path.join(temp, 'worker-release.flag')
    fs.writeFileSync(
      workerHoldScript,
      `#!/usr/bin/env node
const fs = require('node:fs')
const isPi = process.argv.includes('rpc')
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
      if (method === 'get_state') process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { sessionId: 'pi_w1', thinkingLevel: 'off', model: { id: 'deepseek-flash', provider: 'deepseek' } } }) + '\\n')
      else if (method === 'get_available_models') process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { models: [{ id: 'deepseek-flash', provider: 'deepseek', name: 'Flash', input: ['text'] }] } }) + '\\n')
      else if (method === 'get_commands') process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { commands: [] } }) + '\\n')
      else if (method === 'get_available_thinking_levels') process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: { levels: ['off'] } }) + '\\n')
      else if (method === 'prompt') {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: {} }) + '\\n')
        const iv = setInterval(() => {
          if (!fs.existsSync(${JSON.stringify(releaseMarker)})) return
          clearInterval(iv)
          process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n')
        }, 15)
      } else {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', success: true, data: {} }) + '\\n')
      }
    } else {
      if (method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n')
      else if (method === 'session/new') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp_w1', configOptions: [{ id: 'model', currentValue: 'fixture/m1', options: [{ value: 'fixture/m1', name: 'M1' }] }] } }) + '\\n')
      else if (method === 'session/prompt') {
        const iv = setInterval(() => {
          if (!fs.existsSync(${JSON.stringify(releaseMarker)})) return
          clearInterval(iv)
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n')
        }, 15)
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n')
      }
    }
  }
})
process.on('SIGTERM', () => process.exit(0))
`,
      { mode: 0o755 },
    )
    process.env.PI_BIN = workerHoldScript
    process.env.OPENCODE_BIN = workerHoldScript

    setMockClaudeBehavior(({ prompt }) => {
      let closed = false
      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'cw_1', model: 'claude-sonnet', slash_commands: [] }
        for await (const _msg of prompt) {
          if (closed) return
          while (!closed && !fs.existsSync(releaseMarker)) await new Promise((r) => setTimeout(r, 15))
          if (closed) return
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: 'cw_1',
            usage: { input_tokens: 1, output_tokens: 1 },
            total_cost_usd: 0,
          }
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

    for (const engine of ['pi', 'opencode', 'claude']) {
      fs.rmSync(releaseMarker, { force: true })
      const wDir = path.join(temp, `worker-${engine}`)
      fs.mkdirSync(wDir, { recursive: true })
      const life = new AbortController()
      const rt = await unit.openWorkerRuntime({
        id: `w_${engine}`,
        engine,
        cwd: wDir,
        directory: path.join(wDir, 'profile'),
        permissionMode: 'bypassPermissions',
        signal: life.signal,
        turnSignal: () => life.signal,
        onProcess: () => {},
        event: () => {},
        info: () => {},
        changed: () => {},
      })
      try {
        const c1 = new AbortController()
        const c2 = new AbortController()
        const firstTurn = rt.send('Turn 1', c1.signal)
        await assert.rejects(
          () => rt.send('Turn 2 concurrent', c2.signal),
          /already in progress/,
          `${engine} worker must reject overlapping send()`,
        )
        fs.writeFileSync(releaseMarker, '1')
        await firstTurn
        // Subsequent sequential turn succeeds
        await rt.send('Turn 3 sequential', new AbortController().signal)
      } finally {
        await rt.close()
      }
    }
    pass('CAT6-08: openWorkerRuntime rejects concurrent send() across Pi, Claude, and ACP without stranding Turn 1')
  }

  // ---------------------------------------------------------------------------
  // 6. CAT6-09 Part A: scheduler/execute.ts preserves primary task error when restore() throws
  // ---------------------------------------------------------------------------
  {
    const execOut = path.join(temp, 'seat-09-exec.cjs')
    const mockSessions = path.join(temp, 'mock-sessions-for-exec.mjs')
    fs.writeFileSync(
      mockSessions,
      `let scenario = { failTurn: true, failRestore: true }
let listeners = new Set()
let reserved = false
let closedCount = 0
let liveState = null
export function configureScenario(next) { scenario = next; closedCount = 0; reserved = false }
export function stats() { return { reserved, closedCount } }
export function reserveEmployee() { reserved = true; return () => { reserved = false } }
export function getLive() { return liveState }
export function sessionInfo() { return { models: [] } }
export function onSessionEvent(fn) { listeners.add(fn); return () => listeners.delete(fn) }
export async function startSession() {
  liveState = {
    model: 'orig-model',
    effort: 'low',
    thinkingEnabled: false,
    fastMode: false,
    planMode: false,
    running: false,
    driver: { whenIdle: async () => {} },
  }
  return { sessionId: 'sched_sess_1' }
}
export async function setModel(_id, m) {
  if (m === 'orig-model' && scenario.failRestore) throw new Error('RESTORE_SECONDARY_FAILURE')
  liveState.model = m
  return true
}
export async function setEffort() { return true }
export async function setThinking() { return true }
export async function setPlanMode() { return true }
export async function setFastMode() { return true }
export async function closeSession() { closedCount++; liveState = null; return true }
export async function sendMessage() {
  liveState.running = true
  queueMicrotask(() => {
    liveState.running = false
    if (scenario.failTurn) {
      for (const fn of [...listeners]) fn('session:result', { sessionId: 'sched_sess_1', success: false, error: 'PRIMARY_TASK_FAILURE' })
      for (const fn of [...listeners]) fn('session:turn-end', { sessionId: 'sched_sess_1' })
    } else {
      for (const fn of [...listeners]) fn('session:result', { sessionId: 'sched_sess_1', success: true })
      for (const fn of [...listeners]) fn('session:turn-end', { sessionId: 'sched_sess_1' })
    }
  })
  return true
}
`,
    )

    await build({
      stdin: {
        contents: `
          export { executeTask } from './src/main/scheduler/execute'
          export { writeStore, readStore } from './src/main/store'
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: execOut,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      plugins: [
        {
          name: 'mock-sessions',
          setup(b) {
            b.onResolve({ filter: /^\.\.\/sessions$/ }, (args) => {
              if (args.importer.endsWith(path.join('scheduler', 'execute.ts'))) {
                return { path: mockSessions, external: true }
              }
              return null
            })
          },
        },
      ],
      logLevel: 'silent',
    })

    const execBundle = await import(pathToFileURL(execOut).href)
    const sessMock = await import(pathToFileURL(mockSessions).href)
    execBundle.writeStore({
      ...execBundle.readStore(),
      sessions: [
        {
          id: 'emp_sched_09',
          title: 'Sched Emp',
          cwd: temp,
          engine: 'codex',
          createdAt: Date.now(),
          managementRole: 'employee',
        },
      ],
    })

    // Case 1: Both task AND restore throw -> original PRIMARY_TASK_FAILURE is preserved!
    sessMock.configureScenario({ failTurn: true, failRestore: true })
    await assert.rejects(
      () =>
        execBundle.executeTask(
          { type: 'agent', employeeId: 'emp_sched_09', engine: 'codex', model: 'override-model', prompt: 'run' },
          'run_1',
          new AbortController().signal,
          () => {},
        ),
      /PRIMARY_TASK_FAILURE/,
      'restore() error must never mask the original task failure',
    )
    assert.equal(sessMock.stats().reserved, false, 'Employee reservation must still release')
    assert.ok(sessMock.stats().closedCount >= 1, 'Dirty session must be closed when restore() fails')

    // Case 2: Task succeeds, restore throws -> RESTORE_SECONDARY_FAILURE is surfaced!
    sessMock.configureScenario({ failTurn: false, failRestore: true })
    await assert.rejects(
      () =>
        execBundle.executeTask(
          { type: 'agent', employeeId: 'emp_sched_09', engine: 'codex', model: 'override-model', prompt: 'run' },
          'run_2',
          new AbortController().signal,
          () => {},
        ),
      /RESTORE_SECONDARY_FAILURE/,
    )
    assert.equal(sessMock.stats().reserved, false)
    pass('CAT6-09 (execute.ts): restore() failures never mask primary task errors and always close dirty sessions')
  }

  // ---------------------------------------------------------------------------
  // 7. CAT6-09 Part B: Real isolated Core schedule.update & schedule.preview deep merge
  // ---------------------------------------------------------------------------
  {
    const f = await fixtureCore()
    try {
      const emp = await f.create('Schedule Merge Owner')
      const emp2 = await f.cli(
        'card',
        'create',
        '--title',
        'Claude Target',
        '--management-role',
        'employee',
        '--engine',
        'claude',
      )
      const group = await f.cli('chat', 'create', '--name', 'Ops Group', '--members', JSON.stringify([emp.id, emp2.id]))
      const created = await f.request(null, 'schedule.create', {
        spec: {
          name: 'Deep Merge Job',
          enabled: false,
          action: {
            type: 'agent',
            employeeId: emp.id,
            groupId: group.id,
            requirePost: true,
            model: emp.model,
            effort: 'low',
            prompt: 'ORIGINAL_PROMPT',
          },
          rule: { kind: 'weekly', time: '08:00', days: [1, 3, 5], timezone: 'Asia/Shanghai' },
          plan: { priority: 'high', tags: ['ops', 'daily'], notes: 'original notes' },
        },
      })
      assert.equal(created.ok, true, created.error)
      const job0 = created.data

      // Partial action patch (prompt only) preserves type, employeeId, engine, groupId, requirePost, model, effort
      const upd1 = await f.request(null, 'schedule.update', {
        id: job0.id,
        expectedRevision: job0.revision,
        patch: { action: { prompt: 'PARTIAL_PROMPT_UPDATE' } },
      })
      assert.equal(upd1.ok, true, upd1.error)
      assert.equal(upd1.data.action.type, 'agent')
      assert.equal(upd1.data.action.employeeId, emp.id)
      assert.equal(upd1.data.action.engine, 'codex')
      assert.equal(upd1.data.action.groupId, group.id)
      assert.equal(upd1.data.action.requirePost, true)
      assert.equal(upd1.data.action.model, emp.model)
      assert.equal(upd1.data.action.effort, 'low')
      assert.equal(upd1.data.action.prompt, 'PARTIAL_PROMPT_UPDATE')

      // Partial rule & plan patch preserves weekly days/timezone and plan priority/tags
      const upd2 = await f.request(null, 'schedule.update', {
        id: job0.id,
        expectedRevision: upd1.data.revision,
        patch: { rule: { time: '09:45' }, plan: { notes: 'updated notes' } },
      })
      assert.equal(upd2.ok, true, upd2.error)
      assert.deepEqual(upd2.data.rule, { kind: 'weekly', time: '09:45', days: [1, 3, 5], timezone: 'Asia/Shanghai' })
      assert.deepEqual(upd2.data.plan, { priority: 'high', tags: ['ops', 'daily'], notes: 'updated notes' })

      // schedule.preview with partial action patch also succeeds
      const prev = await f.request(null, 'schedule.preview', {
        id: job0.id,
        patch: { action: { prompt: 'PREVIEW_ONLY' } },
        count: 3,
      })
      assert.equal(prev.ok, true, prev.error)
      assert.equal(prev.data.times.length, 3)

      // Partial action reassigning employeeId to another engine updates engine cleanly
      const upd3 = await f.request(null, 'schedule.update', {
        id: job0.id,
        expectedRevision: upd2.data.revision,
        patch: { action: { employeeId: emp2.id, model: 'claude-sonnet-4-6' } },
      })
      assert.equal(upd3.ok, true, upd3.error)
      assert.equal(upd3.data.action.employeeId, emp2.id)
      assert.equal(upd3.data.action.engine, 'claude')
      assert.equal(upd3.data.action.prompt, 'PARTIAL_PROMPT_UPDATE')
    } finally {
      await f.close()
    }
    pass('CAT6-09 (service.ts): schedule.update and schedule.preview deep-merge partial action, rule, and plan patches')
  }

  console.log(`ALL SEAT-09 REGRESSION CHECKS PASSED (${checks.length} suites)`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
