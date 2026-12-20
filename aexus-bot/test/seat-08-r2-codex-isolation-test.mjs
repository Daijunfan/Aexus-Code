// Seat 08 Round 2 Regression Suite:
// 1. NN-06: protocolLines maxLineBytes cap, O(N) chunk framing, safeWriteJsonLine, & error listeners in codex-native / native-sessions
// 2. NN-02 & CAT1-03: codex-runtime concurrent driver.send() guard (preserving s.finished), idle nativeCodex death detection, & mid-turn crash onEnded-before-session:error ordering
// 3. NN-07: terminateTree + detached process-group teardown reaping grandchild processes in codex-discussion & native-sessions
// 4. R2-SEC-06: nativeWorkerEnv, childEnv, engineProcessEnvironment, & agentEnvironment secret isolation + workRoot/.aexus-bot/bin PATH preservation
// 5. R2-SEC-05 & R2-PRF-01 & NN-12: timingSafeEqual auth + control.token rotation cache invalidation + verifyGatewayToken + native-workers split/formatting + readStoreReadOnly migration
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-08-r2-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const isolatedHome = path.join(temp, 'app-home')
fs.mkdirSync(isolatedHome, { recursive: true })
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

async function waitForPidExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !isPidAlive(pid)
}

const savedEnv = { ...process.env }

try {
  const bundleOut = path.join(temp, 'seat-08-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export * from './src/main/protocol-lines'
        export * from './src/main/exec'
        export * from './src/main/native-worker-env'
        export * from './src/main/agent-access'
        export { verifyGatewayToken } from './src/main/remote-agent-access'
        export { engineProcessEnvironment, engineEnvironment } from './src/main/engines/configuration'
        export { openCodexDiscussion } from './src/main/engines/codex-discussion'
        export { openCodex } from './src/main/engines/codex-runtime'
        export { nativeCodexPid, hasNativeCodexSession, closeNativeCodexSession } from './src/main/codex-native'
        export { withCodexSessionApi } from './src/main/native-sessions'
        export { writeStore, readStore, readStoreReadOnly } from './src/main/store'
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
  })

  const mod = await import(pathToFileURL(bundleOut).href)

  // ---------------------------------------------------------------------------
  // Test 1: NN-06 protocolLines maxLineBytes cap, U+2028 preservation, safeWriteJsonLine, & error listeners
  // ---------------------------------------------------------------------------
  {
    const stream = new PassThrough()
    const received = []
    const reader = mod.protocolLines(stream, { maxLineBytes: 1024 })
    let caughtError = null
    reader.on('line', (line) => received.push(line))
    reader.on('error', (err) => {
      caughtError = err
    })

    // Valid chunked JSONL including U+2028 / U+2029 inside string
    stream.write('{"hello":"world\u2028line')
    stream.write('2\u2029ok"}\r\n{"second":2}\n')
    assert.equal(received.length, 2)
    assert.equal(JSON.parse(received[0]).hello, 'world\u2028line2\u2029ok')
    assert.deepEqual(JSON.parse(received[1]), { second: 2 })
    assert.equal(caughtError, null)

    // Emit > maxLineBytes without newline -> must fire 'error' and detach cleanly
    stream.write('A'.repeat(600))
    assert.equal(caughtError, null)
    stream.write('B'.repeat(600))
    assert.ok(caughtError instanceof Error, 'Exceeding maxLineBytes must emit error')
    assert.match(caughtError.message, /exceeded maximum length/i)

    // Further writes after overflow must be ignored
    stream.write('\n{"after":true}\n')
    assert.equal(received.length, 2)

    // safeWriteJsonLine guards closed/destroyed streams without throwing
    const closedStream = new PassThrough()
    closedStream.destroy()
    assert.equal(mod.safeWriteJsonLine(closedStream, { ping: 1 }), false)
    assert.equal(mod.safeWriteJsonLine(null, { ping: 1 }), false)

    // Verify withCodexSessionApi (native-sessions.ts) handles >16 MiB stdout flood without ERR_UNHANDLED_ERROR
    const floodCodexBin = path.join(temp, 'flood-codex.cjs')
    fs.writeFileSync(
      floodCodexBin,
      `#!${process.execPath}
process.stdin.resume()
// Flood 17 MiB without a newline to trigger protocolLines maxLineBytes (16 MiB)
const chunk = Buffer.alloc(1024 * 1024, 0x41)
for (let i = 0; i < 17; i++) process.stdout.write(chunk)
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )
    process.env.CODEX_BIN = floodCodexBin
    await assert.rejects(
      () => mod.withCodexSessionApi(async (call) => call('model/list', {})),
      /exceeded maximum length|已退出/i,
      'withCodexSessionApi must reject cleanly via lines.on("error") instead of crashing process',
    )
    pass('Test 1 (NN-06): protocolLines enforces maxLineBytes without OOM and native-sessions handles stream overflow cleanly')
  }

  // ---------------------------------------------------------------------------
  // Test 2: NN-02 & CAT1-03 codex-runtime s.finished guard, idle process death, & mid-turn crash ordering
  // ---------------------------------------------------------------------------
  {
    const releaseTurnFile = path.join(temp, 'codex-turn-release.flag')
    const controlledCodexBin = path.join(temp, 'controlled-codex.cjs')
    fs.writeFileSync(
      controlledCodexBin,
      `#!${process.execPath}
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
const threadId = '11111111-1111-4111-8111-111111111111'
rl.on('line', (line) => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.id === undefined) return
  if (req.method === 'initialize') return send({ id: req.id, result: { userAgent: 'fixture' } })
  if (req.method === 'config/read') return send({ id: req.id, result: { config: { model: 'gpt-6-luna' } } })
  if (req.method === 'model/list') return send({ id: req.id, result: { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', isDefault: true }], nextCursor: null } })
  if (req.method === 'thread/start' || req.method === 'thread/resume') {
    return send({ id: req.id, result: { thread: { id: threadId, turns: [] } } })
  }
  if (req.method === 'thread/settings/update') return send({ id: req.id, result: {} })
  if (req.method === 'turn/start') {
    const text = (req.params?.input ?? []).map((x) => x.text || '').join('')
    send({ id: req.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } })
    send({ method: 'turn/started', params: { threadId, turn: { id: 'turn_1' } } })
    if (text.includes('HOLD_TURN')) {
      const iv = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(releaseTurnFile)})) return
        clearInterval(iv)
        send({ method: 'item/completed', params: { threadId, turnId: 'turn_1', item: { id: 'a1', type: 'agentMessage', text: 'HELD_OK' } } })
        send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn_1', status: 'completed' } } })
      }, 15)
      return
    }
    if (text.includes('CRASH_MID_TURN')) {
      process.stderr.write('Fatal mid-turn Codex crash\\n')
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
    process.env.CODEX_BIN = controlledCodexBin

    const cardId = 'emp_codex_s08'
    const empCwd = path.join(temp, 'emp-codex-s08')
    fs.mkdirSync(empCwd, { recursive: true })
    mod.writeStore({
      sessions: [
        {
          id: cardId,
          title: 'Codex Seat 08',
          cwd: empCwd,
          engine: 'codex',
          createdAt: Date.now(),
          managementRole: 'employee',
        },
      ],
    })

    // 2A. Concurrent driver.send() throws without clobbering s.finished, then idle kill triggers onEnded & isAlive() === false
    fs.rmSync(releaseTurnFile, { force: true })
    let stateA
    let openA = true
    const eventsA = []
    const endedA = []
    const sessionA = 'sess_codex_idle_s08'

    await mod.openCodex({
      args: { cardId, engine: 'codex', model: 'gpt-6-luna' },
      card: mod.readStoreReadOnly().sessions[0],
      kind: 'worker',
      engine: 'codex',
      cardId,
      sessionId: sessionA,
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: {
        register: (_id, st) => {
          stateA = st
        },
        isOpen: () => openA,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: (ch, payload) => eventsA.push({ ch, payload }),
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => ({ models: [], commands: [] }),
        dispatchQueued: () => {},
        onEnded: (id, reason) => {
          openA = false
          endedA.push({ id, reason })
        },
      },
    })

    stateA.driver.send('HOLD_TURN', [], 'task_hold')
    const originalFinished = stateA.finished
    assert.ok(originalFinished && typeof originalFinished.then === 'function', 's.finished must be a Promise')
    assert.equal(stateA.running, true)

    // Overlapping send() MUST throw and preserve s.finished!
    assert.throws(() => stateA.driver.send('OVERLAPPING_TURN', [], 'task_overlap'), /already running/i)
    assert.equal(stateA.finished, originalFinished, 'Overlapping send() must not overwrite s.finished')

    // Wait until native Codex child is connected, then release Turn 1
    for (let i = 0; i < 100 && !mod.hasNativeCodexSession(sessionA); i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    fs.writeFileSync(releaseTurnFile, '1')
    await stateA.driver.whenIdle()
    assert.equal(stateA.driver.isAlive(), true)
    assert.equal(endedA.length, 0)

    const idlePid = mod.nativeCodexPid(sessionA)
    assert.ok(Number.isInteger(idlePid) && idlePid > 0, 'Idle native Codex child PID must exist')
    process.kill(idlePid, 'SIGKILL')

    for (let i = 0; i < 100 && endedA.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(stateA.driver.isAlive(), false, 'isAlive() must turn false when idle nativeCodex dies')
    assert.equal(endedA.length, 1, 'host.onEnded must fire when idle nativeCodex process exits unexpectedly')
    assert.equal(endedA[0].id, sessionA)

    // 2B. Mid-turn crash calls host.onEnded WITHOUT any preceding session:error
    let stateB
    let openB = true
    const eventsB = []
    const endedB = []
    let errorsBeforeOnEnded = -1
    const sessionB = 'sess_codex_crash_s08'

    await mod.openCodex({
      args: { cardId, engine: 'codex', model: 'gpt-6-luna' },
      card: mod.readStoreReadOnly().sessions[0],
      kind: 'worker',
      engine: 'codex',
      cardId,
      sessionId: sessionB,
      cwd: empCwd,
      remote: null,
      permissionMode: 'bypassPermissions',
      host: {
        register: (_id, st) => {
          stateB = st
        },
        isOpen: () => openB,
        metadata: () => undefined,
        isPrivateTurn: () => false,
        emit: (ch, payload) => eventsB.push({ ch, payload }),
        rememberMeta: () => {},
        rememberTerminalCommands: () => {},
        sessionInfo: () => ({ models: [], commands: [] }),
        dispatchQueued: () => {},
        onEnded: (id, reason) => {
          errorsBeforeOnEnded = eventsB.filter((e) => e.ch === 'session:error').length
          openB = false
          endedB.push({ id, reason })
        },
      },
    })

    stateB.driver.send('CRASH_MID_TURN', [], 'task_crash')
    await stateB.driver.whenIdle()
    assert.equal(endedB.length, 1, 'Mid-turn crash must invoke host.onEnded')
    assert.equal(
      errorsBeforeOnEnded,
      0,
      'host.onEnded must fire BEFORE any session:error so group deliveries settle as interrupted',
    )
    assert.equal(stateB.driver.isAlive(), false)
    pass('Test 2 (NN-02 & CAT1-03): driver.send() preserves s.finished, idle death triggers onEnded, and mid-turn crash invokes onEnded without preceding session:error')
  }

  // ---------------------------------------------------------------------------
  // Test 3: NN-07 terminateTree & detached process-group teardown reaps grandchild sleep processes
  // ---------------------------------------------------------------------------
  {
    // 3A. openCodexDiscussion remote gateway spawns a grandchild sleep -> close() kills entire tree
    const fakePythonDir = path.join(temp, 'fake-py-s08')
    fs.mkdirSync(fakePythonDir, { recursive: true })
    const gwGrandchildPidFile = path.join(temp, 'gw-grandchild.pid')
    const fakePython = path.join(fakePythonDir, 'python3')
    fs.writeFileSync(
      fakePython,
      `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(gwGrandchildPidFile)}, String(sleeper.pid))
process.stderr.write('Allocated port 45210\\n')
// Ignore SIGTERM on leader so we also prove process-group / escalation reaping works cleanly
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )
    const prevPath = process.env.PATH
    process.env.PATH = `${fakePythonDir}${path.delimiter}${prevPath}`
    try {
      const handle = await mod.openCodexDiscussion({
        cardId: 'emp_codex_s08',
        nativeRemote: {
          hostId: 'h_s08',
          host: '127.0.0.1',
          port: 22,
          user: 'tester',
          os: 'linux',
          authType: 'agent',
          directory: '/tmp/remote',
        },
      })
      const grandchildPid = Number(fs.readFileSync(gwGrandchildPidFile, 'utf8').trim())
      assert.equal(isPidAlive(grandchildPid), true, 'Gateway grandchild must be alive while discussion tunnel is open')
      await handle.close()
      assert.equal(
        await waitForPidExit(grandchildPid, 4000),
        true,
        'openCodexDiscussion.close() must reap grandchild processes via detached + terminateTree',
      )
    } finally {
      process.env.PATH = prevPath
    }

    // 3B. withCodexSessionApi (native-sessions.ts) spawns a grandchild sleep -> teardown reaps grandchild
    const nsGrandchildPidFile = path.join(temp, 'ns-grandchild.pid')
    const treeCodexBin = path.join(temp, 'tree-codex.cjs')
    fs.writeFileSync(
      treeCodexBin,
      `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const rl = require('node:readline').createInterface({ input: process.stdin })
const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(nsGrandchildPidFile)}, String(sleeper.pid))
rl.on('line', (line) => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.id === undefined) return
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: req.id, result: { userAgent: 'tree-fixture' } }) + '\\n')
  } else if (req.method === 'model/list') {
    process.stdout.write(JSON.stringify({ id: req.id, result: { data: [{ id: 'm1', model: 'm1', isDefault: true }], nextCursor: null } }) + '\\n')
  }
})
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )
    process.env.CODEX_BIN = treeCodexBin
    const models = await mod.withCodexSessionApi(async (call) => {
      const res = await call('model/list', {})
      return res.data
    })
    assert.equal(models.length, 1)
    const nsGrandchildPid = Number(fs.readFileSync(nsGrandchildPidFile, 'utf8').trim())
    assert.equal(
      await waitForPidExit(nsGrandchildPid, 4000),
      true,
      'withCodexSessionApi teardown must reap grandchild processes cleanly',
    )
    pass('Test 3 (NN-07): openCodexDiscussion and withCodexSessionApi reap grandchild process trees cleanly with zero orphans')
  }

  // ---------------------------------------------------------------------------
  // Test 4: R2-SEC-06 Env secret isolation & agentEnvironment PATH preservation
  // ---------------------------------------------------------------------------
  {
    const injectedSecrets = {
      GEMINI_API_KEY: 'gem-secret-1234567890',
      GOOGLE_API_KEY: 'goog-secret-1234567890',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-1234567890',
      AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      AZURE_OPENAI_API_KEY: 'azure-secret-1234567890',
      GITHUB_TOKEN: 'ghp_secret1234567890',
      GH_TOKEN: 'gho_secret1234567890',
      NPM_TOKEN: 'npm_secret1234567890',
      SLACK_BOT_TOKEN: 'xoxb-secret-1234567890',
      NOTION_API_KEY: 'ntn_secret1234567890',
      OPENROUTER_API_KEY: 'sk-or-secret1234567890',
      GROQ_API_KEY: 'gsk_secret1234567890',
      XAI_API_KEY: 'xai-secret1234567890',
      OPENAI_API_KEY: 'sk-proj-openai-1234567890',
      ANTHROPIC_API_KEY: 'sk-ant-anthropic-1234567890',
      DEEPSEEK_API_KEY: 'sk-deepseek-1234567890',
      CLINE_API_KEY: 'cline-secret-1234567890',
      PI_API_KEY: 'pi-secret-1234567890',
      AEXUS_BOT_TOKEN: 'operator-token-should-not-leak',
      AGENTS_WORKSPACE: '/tmp/ambient-leak',
    }
    Object.assign(process.env, injectedSecrets)

    // 4A. nativeWorkerEnv() strips ALL Core, provider, cloud, and SCM secrets
    const workerEnv = mod.nativeWorkerEnv()
    for (const key of Object.keys(injectedSecrets)) {
      assert.equal(workerEnv[key], undefined, `nativeWorkerEnv() must strip ${key}`)
    }

    // 4B. childEnv() strips cloud/SCM/non-engine secrets while preserving PATH & explicit extra
    const workParent = path.join(temp, 'work-parent')
    const workEmpDir = path.join(workParent, 'work-emp')
    const workBinDir = path.join(workEmpDir, '.aexus-bot', 'bin')
    fs.mkdirSync(workBinDir, { recursive: true })

    const baseChild = mod.childEnv(workEmpDir, workParent)
    for (const key of [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_ACCESS_KEY_ID',
      'AZURE_OPENAI_API_KEY',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'NPM_TOKEN',
      'SLACK_BOT_TOKEN',
      'NOTION_API_KEY',
      'OPENROUTER_API_KEY',
      'GROQ_API_KEY',
      'XAI_API_KEY',
      'AEXUS_BOT_TOKEN',
    ]) {
      assert.equal(baseChild[key], undefined, `childEnv() must strip ${key}`)
    }
    assert.equal(baseChild.AGENTS_WORKSPACE, workEmpDir)
    assert.ok(baseChild.PATH.split(path.delimiter).includes(workBinDir))
    const withExplicitExtra = mod.childEnv(workEmpDir, workParent, { GITHUB_TOKEN: 'explicit-override' })
    assert.equal(withExplicitExtra.GITHUB_TOKEN, 'explicit-override')

    // 4C. engineProcessEnvironment scopes strictly per engine
    const claudeEnv = mod.engineProcessEnvironment('claude', baseChild)
    assert.equal(claudeEnv.ANTHROPIC_API_KEY, 'sk-ant-anthropic-1234567890')
    assert.equal(claudeEnv.OPENAI_API_KEY, undefined)
    assert.equal(claudeEnv.GEMINI_API_KEY, undefined)
    assert.equal(claudeEnv.DEEPSEEK_API_KEY, undefined)
    assert.equal(claudeEnv.CLINE_API_KEY, undefined)
    assert.equal(claudeEnv.PI_API_KEY, undefined)

    const codexEnv = mod.engineProcessEnvironment('codex', baseChild)
    assert.equal(codexEnv.OPENAI_API_KEY, 'sk-proj-openai-1234567890')
    assert.equal(codexEnv.ANTHROPIC_API_KEY, undefined)
    assert.equal(codexEnv.GEMINI_API_KEY, undefined)
    assert.equal(codexEnv.DEEPSEEK_API_KEY, undefined)
    assert.equal(codexEnv.CLINE_API_KEY, undefined)
    assert.equal(codexEnv.PI_API_KEY, undefined)

    const antigravityEnv = mod.engineProcessEnvironment('antigravity', baseChild)
    assert.equal(antigravityEnv.GEMINI_API_KEY, 'gem-secret-1234567890')
    assert.equal(antigravityEnv.OPENAI_API_KEY, undefined)
    assert.equal(antigravityEnv.ANTHROPIC_API_KEY, undefined)

    // 4D. agentEnvironment() preserves workRoot/.aexus-bot/bin in PATH & emits zero undefined keys
    const workEmpId = 'emp_work_path_s08'
    mod.writeStore({
      ...mod.readStore(),
      sessions: [
        ...mod.readStoreReadOnly().sessions,
        {
          id: workEmpId,
          title: 'Work Employee',
          cwd: workEmpDir,
          workspaceMode: 'work',
          pluginId: 'notebook',
          engine: 'claude',
          createdAt: Date.now(),
          managementRole: 'employee',
        },
      ],
    })
    const agentEnv = mod.agentEnvironment(workEmpId)
    const agentPathParts = agentEnv.PATH.split(path.delimiter)
    assert.ok(
      agentPathParts.includes(workBinDir),
      `agentEnvironment() PATH must preserve ${workBinDir}, got: ${agentEnv.PATH}`,
    )
    for (const [k, v] of Object.entries(agentEnv)) {
      assert.notEqual(v, undefined, `agentEnvironment() must not assign undefined key ${k}`)
    }
    assert.equal('AEXUS_BOT_TOKEN' in agentEnv, false)
    assert.equal('AEXUS_BOT_URL' in agentEnv, false)

    for (const key of Object.keys(injectedSecrets)) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    pass('Test 4 (R2-SEC-06): nativeWorkerEnv, childEnv, engineProcessEnvironment strip secrets and agentEnvironment preserves work .aexus-bot/bin PATH')
  }

  // ---------------------------------------------------------------------------
  // Test 5: R2-SEC-05 timingSafeEqual auth, control.token rotation cache, verifyGatewayToken, & hygiene
  // ---------------------------------------------------------------------------
  {
    mod.initializeAccessChannel()
    const controlTokenPath = path.join(isolatedHome, 'control.token')
    const initialOperatorToken = fs.readFileSync(controlTokenPath, 'utf8').trim()
    assert.equal(initialOperatorToken.length, 64)

    // Valid operator auth
    const opCtx = mod.authenticate(initialOperatorToken)
    assert.equal(opCtx.principal.kind, 'operator')

    // Wrong-length, empty, non-string, and 1-char-mutated tokens
    assert.throws(() => mod.authenticate(''), /Authentication required/)
    assert.throws(() => mod.authenticate(null), /Authentication required/)
    assert.throws(() => mod.authenticate(12345), /Authentication required/)
    assert.throws(() => mod.authenticate('short'), /Invalid or revoked Agent credential/)
    assert.throws(() => mod.authenticate('a'.repeat(500)), /Invalid or revoked Agent credential/)
    const flipped =
      (initialOperatorToken[0] === 'a' ? 'b' : 'a') + initialOperatorToken.slice(1)
    assert.throws(() => mod.authenticate(flipped), /Invalid or revoked Agent credential/)

    // Rotate control.token in-place with an identically sized 64-char token -> cache MUST invalidate immediately
    const rotatedOperatorToken =
      (initialOperatorToken[0] === 'f' ? 'e' : 'f') +
      initialOperatorToken.slice(1, 63) +
      (initialOperatorToken[63] === '1' ? '2' : '1')
    assert.equal(rotatedOperatorToken.length, initialOperatorToken.length)
    fs.writeFileSync(controlTokenPath, rotatedOperatorToken, { mode: 0o600 })

    assert.throws(
      () => mod.authenticate(initialOperatorToken),
      /Invalid or revoked Agent credential/,
      'Old operator token must be rejected immediately after control.token rotation',
    )
    const rotatedCtx = mod.authenticate(rotatedOperatorToken)
    assert.equal(rotatedCtx.principal.kind, 'operator')

    // Agent credential issuance, malformed hash resilience, and revocation
    const cred = mod.agentCredential('emp_codex_s08')
    const agentCtx = mod.authenticate(cred.token)
    assert.deepEqual(agentCtx.principal, { kind: 'agent', employeeId: 'emp_codex_s08' })
    assert.equal(mod.credentialActive('emp_codex_s08', agentCtx.credentialHash), true)
    assert.equal(mod.credentialActive('emp_codex_s08', 'not-hex'), false)

    // Inject a malformed hash entry alongside valid entry in tokens.json to confirm timingSafeHexMatch never throws
    const registryFile = path.join(isolatedHome, 'agent-access', 'tokens.json')
    const currentRegistry = JSON.parse(fs.readFileSync(registryFile, 'utf8'))
    fs.writeFileSync(
      registryFile,
      JSON.stringify([{ employeeId: 'ghost', hash: 'malformed_short_hash' }, ...currentRegistry]),
    )
    assert.deepEqual(mod.authenticate(cred.token).principal, {
      kind: 'agent',
      employeeId: 'emp_codex_s08',
    })

    mod.revokeAgentCredential('emp_codex_s08')
    assert.throws(() => mod.authenticate(cred.token), /Invalid or revoked Agent credential/)
    assert.equal(mod.credentialActive('emp_codex_s08', agentCtx.credentialHash), false)

    // verifyGatewayToken constant-time SHA-256 check
    assert.equal(mod.verifyGatewayToken('gateway-secret-token', 'gateway-secret-token'), true)
    assert.equal(mod.verifyGatewayToken('gateway-secret-token', 'gateway-secret-tokeN'), false)
    assert.equal(mod.verifyGatewayToken('short', 'gateway-secret-token'), false)
    assert.equal(mod.verifyGatewayToken(undefined, 'gateway-secret-token'), false)

    // Source hygiene checks: 0 readStore() calls across Seat 08 files & native-workers.ts < 800 LOC
    const seat08Files = [
      'src/main/agent-access.ts',
      'src/main/codex-executor.ts',
      'src/main/codex-native.ts',
      'src/main/codex-process.ts',
      'src/main/codex.ts',
      'src/main/engines/codex-discussion.ts',
      'src/main/engines/codex-runtime.ts',
      'src/main/engines/configuration.ts',
      'src/main/engines/executable.ts',
      'src/main/exec.ts',
      'src/main/native-sessions.ts',
      'src/main/native-tool-result.ts',
      'src/main/native-worker-env.ts',
      'src/main/native-worker-history.ts',
      'src/main/native-worker-state.ts',
      'src/main/native-worker-lifecycle.ts',
      'src/main/native-workers.ts',
      'src/main/protocol-lines.ts',
      'src/main/remote-agent-access.ts',
      'src/main/remote-agent-process.ts',
    ]
    for (const rel of seat08Files) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8')
      assert.ok(!/\breadStore\s*\(/.test(content), `${rel} must use readStoreReadOnly() instead of readStore()`)
    }
    const nwLines = fs.readFileSync(path.join(root, 'src/main/native-workers.ts'), 'utf8').split('\n')
    assert.ok(nwLines.length <= 800, `native-workers.ts must stay <= 800 LOC (got ${nwLines.length})`)
    assert.ok(
      Math.max(...nwLines.map((l) => l.length)) < 160,
      'native-workers.ts must be formatted into readable multi-line TypeScript',
    )
    pass('Test 5 (R2-SEC-05 & R2-PRF-01 & NN-12): timingSafeEqual auth, control.token rotation cache, verifyGatewayToken, and Seat 08 source hygiene verified')
  }

  console.log(`\nALL ${checks.length} SEAT-08 R2 CHECKS PASSED`)
} finally {
  Object.keys(process.env).forEach((k) => {
    if (!(k in savedEnv)) delete process.env[k]
  })
  Object.assign(process.env, savedEnv)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
