import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import assert from 'node:assert/strict'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cross-host-clone-')))
const run = promisify(execFile)
const log = path.join(temp, 'events.jsonl')
const bin = path.join(temp, 'bin')
const sdkDir = path.join(bin, 'sdk')
const sdk = path.join(sdkDir, 'sdk.mjs')
const home = path.join(temp, 'state')
const localWorkspaces = path.join(temp, 'employee-workspaces')
const remoteA = path.join(temp, 'remote-host-a')
const remoteB = path.join(temp, 'remote-host-b')
const remoteBAlt = path.join(temp, 'remote-host-b-alt')
const hostAHome = path.join(temp, 'home-host-a')
const hostBHome = path.join(temp, 'home-host-b')

for (const dir of [bin, sdkDir, home, localWorkspaces, remoteA, remoteB, remoteBAlt, hostAHome, hostBHome]) {
  fs.mkdirSync(dir, { recursive: true })
}

const sourceLocalThreadId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const failForkThreadId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

// Deterministic fake codex CLI supporting local, host-a, and host-b app-server protocol + version/auth checks.
fs.writeFileSync(
  path.join(bin, 'codex'),
  `#!/usr/bin/env node
const fs = require('node:fs')
const readline = require('node:readline')
const crypto = require('node:crypto')
const args = process.argv.slice(2)
const hostTag = process.env.FAKE_SSH_HOST || 'local'
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
const record = (entry) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ engine: 'codex', host: hostTag, cwd: process.cwd(), ...entry }) + '\\n')

if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.99.0-fixture\\n')
  process.exit(0)
}
if (args[0] === 'login' && args[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true }) + '\\n')
  process.exit(0)
}
if (args.includes('app-server')) {
  let activeThread = ''
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let r
    try { r = JSON.parse(line) } catch { return }
    if (r.id === undefined) return
    record({ method: r.method, params: r.params })
    if (r.method === 'initialize') return emit({ id: r.id, result: { userAgent: 'codex-fixture-' + hostTag } })
    if (r.method === 'config/read') return emit({ id: r.id, result: { config: { model: 'codex-fixture-' + hostTag } } })
    if (r.method === 'model/list') {
      return emit({
        id: r.id,
        result: {
          data: [
            { id: 'codex-fixture-' + hostTag, model: 'codex-fixture-' + hostTag, displayName: 'Codex ' + hostTag, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'low' },
          ],
          nextCursor: null,
        },
      })
    }
    if (r.method === 'environment/info') return emit({ id: r.id, result: { environmentId: 'remote', status: 'ready' } })
    if (r.method === 'thread/fork') {
      if (r.params?.threadId === ${JSON.stringify(failForkThreadId)}) {
        return emit({ id: r.id, error: { message: 'fixture remote fork failure' } })
      }
      return emit({ id: r.id, result: { thread: { id: crypto.randomUUID(), cwd: r.params?.cwd || process.cwd() } } })
    }
    if (r.method === 'thread/start' || r.method === 'thread/resume') {
      activeThread = r.params?.threadId || (hostTag === 'local' ? ${JSON.stringify(sourceLocalThreadId)} : crypto.randomUUID())
      return emit({ id: r.id, result: { thread: { id: activeThread, cwd: r.params?.cwd || process.cwd(), turns: [] } } })
    }
    if (r.method === 'thread/backgroundTerminals/list') return emit({ id: r.id, result: { data: [] } })
    if (r.method === 'thread/read') return emit({ id: r.id, result: { thread: { id: r.params?.threadId || activeThread, cwd: process.cwd(), environments: [], turns: [] } } })
    if (r.method === 'turn/start') {
      const turnId = 'turn-' + crypto.randomUUID().slice(0, 8)
      const promptText = (r.params?.input || []).map((part) => part.text || '').join('\\n')
      record({ kind: 'turn', threadId: r.params?.threadId || activeThread, promptText })
      emit({ id: r.id, result: { turn: { id: turnId, status: 'inProgress' } } })
      emit({ method: 'turn/started', params: { threadId: r.params?.threadId || activeThread, turn: { id: turnId } } })
      emit({ method: 'item/completed', params: { threadId: r.params?.threadId || activeThread, turnId, item: { id: 'msg-' + turnId, type: 'agentMessage', text: 'Codex[' + hostTag + '] ack: ' + promptText.slice(-80) } } })
      emit({ method: 'turn/completed', params: { threadId: r.params?.threadId || activeThread, turn: { id: turnId, status: 'completed' } } })
      return
    }
    if (r.method === 'turn/interrupt') {
      emit({ id: r.id, result: {} })
      emit({ method: 'turn/completed', params: { threadId: activeThread, turn: { status: 'interrupted' } } })
      return
    }
    emit({ id: r.id, result: {} })
  })
} else {
  process.exit(0)
}
`,
  { mode: 0o755 },
)

// Deterministic fake claude CLI for remote checkCloudNative (--version, --help, auth status --json).
fs.writeFileSync(
  path.join(bin, 'claude'),
  `#!/bin/sh
case "$*" in
  *--version*) echo "2.1.233 Claude Code ($FAKE_SSH_HOST)";;
  *--help*) echo "--input-format stream-json --output-format stream-json";;
  *"auth status --json"*) echo "{\\"loggedIn\\":true}";;
  *) exit 0;;
esac
`,
  { mode: 0o755 },
)

// Per-host fake SSH transport exercising real Modules/Tunnel scripts (bridge.py, remote.py, workspace_files.py, agent_process.py).
fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!/usr/bin/env python3
import os, sys, time

args = sys.argv[1:]
if 'offline' in args:
    sys.exit(255)
if '-G' in args:
    host = args[-1]
    print('hostname ' + host)
    print('port 22')
    sys.exit(0)
if '-R' in args:
    idx = args.index('-R')
    port = args[idx + 1].split(':')[-1]
    sys.stderr.write('Allocated port ' + port + '\\n')
    sys.stderr.flush()
    while True:
        time.sleep(1)

host = 'unknown'
for candidate in ('host-a', 'host-b'):
    if candidate in args:
        host = candidate
        break

env = os.environ.copy()
env['FAKE_SSH_HOST'] = host
env['HOME'] = ${JSON.stringify(hostAHome)} if host == 'host-a' else ${JSON.stringify(hostBHome)}
env['CLAUDE_CONFIG_DIR'] = os.path.join(env['HOME'], '.claude')
env['CODEX_HOME'] = os.path.join(env['HOME'], '.codex')
env['PATH'] = ${JSON.stringify(bin)} + ':' + env.get('PATH', '')
os.execve('/bin/sh', ['/bin/sh', '-c', args[-1]], env)
`,
  { mode: 0o755 },
)

// Deterministic fixture Claude Agent SDK capturing every prompt (local, Tunnel worker, and cloud-native-worker).
fs.writeFileSync(
  sdk,
  `import fs from 'node:fs'
import { randomUUID } from 'node:crypto'

export const forkSession = async (id, options) => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ engine: 'claude', method: 'claude/fork', id, options }) + '\\n')
  return { sessionId: randomUUID() }
}

export const deleteSession = async (id) => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ engine: 'claude', method: 'claude/delete', id }) + '\\n')
}

export function createSdkMcpServer(config) {
  return { type: 'sdk', name: config.name, tools: config.tools }
}

export function tool(name, description, schema, handler) {
  return { name, description, schema, handler }
}

export function query({ prompt, options = {} }) {
  const sessionId = options.resume || randomUUID()
  const isRemoteNative = Boolean(options.spawnClaudeCodeProcess && options.pathToClaudeCodeExecutable === 'claude')
  const modelName = options.model || (isRemoteNative ? 'claude-remote-fixture' : 'claude-local-fixture')
  return {
    supportedCommands: async () => [],
    supportedModels: async () => [
      { value: modelName, displayName: modelName, description: 'Fixture Claude model', isDefault: true, supportedEffortLevels: ['low', 'high'] },
    ],
    setModel: async () => {},
    setPermissionMode: async () => {},
    setMaxThinkingTokens: async () => {},
    applyFlagSettings: async () => {},
    interrupt: async () => {},
    close() {},
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: sessionId, model: modelName }
      for await (const item of prompt) {
        const content = item?.message?.content
        const promptText = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.filter((part) => part.type === 'text').map((part) => part.text).join('\\n')
            : ''
        fs.appendFileSync(
          ${JSON.stringify(log)},
          JSON.stringify({
            engine: 'claude',
            kind: 'turn',
            sessionId,
            cwd: options.cwd,
            model: modelName,
            isRemoteNative,
            promptText,
          }) + '\\n',
        )
        yield {
          type: 'assistant',
          session_id: sessionId,
          message: { content: [{ type: 'text', text: 'Claude ack: ' + promptText.slice(-80) }] },
        }
        yield { type: 'result', subtype: 'success', is_error: false, session_id: sessionId }
      }
    },
  }
}
`,
)

// Stub openCodexExecutor so Codex cloud worker sessions run deterministically without a remote codex-exec binary.
const executorStub = path.join(temp, 'executor.ts')
fs.writeFileSync(
  executorStub,
  `export const codexControlCwd = (cwd: string) => cwd
export async function openCodexExecutor() {
  return { url: 'ws://127.0.0.1:1', error: () => '', connected: () => true, close: async () => {} }
}
`,
)

// Bundle both the Core daemon and a direct helper bundle for testing clone-remote/tunnel/cloud-native/engine-models primitives.
const daemonEntry = path.join(temp, 'daemon.cjs')
const helperEntry = path.join(temp, 'helpers.cjs')
const helperSource = path.join(temp, 'helpers-entry.ts')
fs.writeFileSync(
  helperSource,
  `export * from ${JSON.stringify(path.join(root, 'src/main/clone-remote.ts'))}
export { resolveEmployeeWorkspace, hostConnectionId, closeRemoteFiles } from ${JSON.stringify(path.join(root, 'src/main/tunnel.ts'))}
export { checkCloudNative } from ${JSON.stringify(path.join(root, 'src/main/cloud-native.ts'))}
export { engineModels } from ${JSON.stringify(path.join(root, 'src/main/engine-models.ts'))}
export { createCloudHost, cloudHostTarget } from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}
export { readStore } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
`,
)

const buildPlugins = [
  {
    name: 'fixture-executor',
    setup(b) {
      b.onResolve({ filter: /^\.\/codex-executor$/ }, () => ({ path: executorStub }))
    },
  },
]

await Promise.all([
  build({
    entryPoints: ['src/main/daemon.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: daemonEntry,
    alias: { '@anthropic-ai/claude-agent-sdk': sdk },
    plugins: buildPlugins,
    logLevel: 'silent',
  }),
  build({
    entryPoints: [helperSource],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: helperEntry,
    alias: { '@anthropic-ai/claude-agent-sdk': sdk },
    plugins: buildPlugins,
    logLevel: 'silent',
  }),
])

const localClaudeDir = path.join(temp, 'local-claude')
const localCodexDir = path.join(temp, 'local-codex')
fs.mkdirSync(localClaudeDir, { recursive: true })
fs.mkdirSync(localCodexDir, { recursive: true })

const env = {
  ...process.env,
  AEXUS_BOT_HOME: home,
  AEXUS_BOT_PROJECTS: localWorkspaces,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: localWorkspaces,
  AEXUS_BOT_WORKSPACES: path.join(temp, 'work'),
  AEXUS_BOT_BUILTIN_PLUGINS: path.join(root, 'build/plugins'),
  AEXUS_BOT_TUNNEL_DIR: path.join(root, 'Modules/Tunnel'),
  CLAUDE_CONFIG_DIR: localClaudeDir,
  CODEX_HOME: localCodexDir,
  CODEX_BIN: path.join(bin, 'codex'),
  CLAUDE_BIN: path.join(bin, 'claude'),
  PATH: bin + ':' + path.dirname(process.execPath) + ':' + process.env.PATH,
}
for (const key of Object.keys(env)) {
  if (
    key.startsWith('AEXUS_BOT_TOKEN') ||
    key.startsWith('ANTHROPIC_') ||
    key.startsWith('DEEPSEEK_') ||
    ['AEXUS_BOT_EMPLOYEE', 'AEXUS_BOT_SOCKET', 'AEXUS_BOT_PORT'].includes(key)
  ) {
    delete env[key]
  }
}

// ---------- PART 1: Direct real-SSH unit verification of clone-remote.ts, tunnel.ts, cloud-native.ts, engine-models.ts ----------
const directProbeScript = `
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const h = require(${JSON.stringify(helperEntry)})

;(async () => {
  try {
    const remoteA = ${JSON.stringify(remoteA)}
    const remoteB = ${JSON.stringify(remoteB)}
    const remoteBAlt = ${JSON.stringify(remoteBAlt)}

    const hostA = h.createCloudHost({ name: 'Direct Host A', host: 'host-a', os: 'linux', defaultDirectory: remoteA })
    const hostB = h.createCloudHost({ name: 'Direct Host B', host: 'host-b', os: 'linux', defaultDirectory: path.join(remoteB, 'nonexistent-default') })

    // 1. checkCloudNative works with absolute directory AND confined relative directory, and rejects traversal.
    const subA = path.join(remoteA, 'probe-sub')
    fs.mkdirSync(subA, { recursive: true })
    const chkAbs = await h.checkCloudNative(hostA.id, 'codex', subA)
    assert.equal(chkAbs.directory, subA)
    const chkRel = await h.checkCloudNative(hostA.id, 'codex', 'probe-sub')
    assert.equal(chkRel.directory, subA)
    await assert.rejects(() => h.checkCloudNative(hostA.id, 'codex', '../escape'))

    // 2. engineModels supports explicit remoteDir even when host.defaultDirectory does not exist.
    const modelsB = await h.engineModels('codex', 'cloud-native-worker', hostB.id, undefined, remoteBAlt)
    assert.ok(modelsB.models.some((m) => m.value === 'codex-fixture-host-b'))

    // 3. readRemoteWorkspaceMemory reads allowlisted files, redacts embedded secrets, skips symlinks and .env, respects byte cap.
    const memWs = path.join(remoteA, 'mem-ws')
    fs.mkdirSync(memWs, { recursive: true })
    fs.writeFileSync(
      path.join(memWs, 'AGENTS.md'),
      'Agent rule: deploy safely\\nANTHROPIC_API_KEY=sk-ant-api03-REMOTELEAK1234567890\\nAuthorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig\\n',
    )
    fs.writeFileSync(path.join(memWs, 'MEMORY.md'), 'Remember remote-mem-token-77\\n')
    fs.writeFileSync(path.join(memWs, '.env'), 'TOP_SECRET_ENV=should-never-be-read\\n')
    fs.symlinkSync('/etc/hosts', path.join(memWs, 'CLAUDE.md'))
    const mem = await h.readRemoteWorkspaceMemory({
      connId: h.hostConnectionId(hostA.id),
      remote: h.cloudHostTarget(hostA.id, remoteA),
      cwd: memWs,
      remoteBase: remoteA,
      maxTotalBytes: 2048,
    })
    assert.deepEqual(mem.map((m) => m.relativePath), ['AGENTS.md', 'MEMORY.md'])
    assert.ok(mem.some((m) => m.content.includes('remote-mem-token-77')))
    assert.ok(!mem.some((m) => m.content.includes('TOP_SECRET_ENV')))
    assert.ok(!mem.some((m) => m.content.includes('sk-ant-api03-REMOTELEAK1234567890')), 'remote AGENTS.md API key must be redacted')
    assert.ok(!mem.some((m) => m.content.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')), 'remote AGENTS.md Bearer token must be redacted')
    assert.ok(mem.some((m) => m.content.includes('[redacted')), 'redaction placeholder must be present')

    // 4. writeRemoteClonedContext + rollbackRemoteCloneWorkspace (createdWorkspaceDir=true removes non-empty dir!).
    const newDir = path.join(remoteA, 'rollback-new-dir')
    fs.mkdirSync(newDir)
    const writtenNew = await h.writeRemoteClonedContext({
      connId: h.hostConnectionId(hostA.id),
      remote: h.cloudHostTarget(hostA.id, remoteA),
      cwd: newDir,
      remoteBase: remoteA,
      files: [
        { relativePath: '.aexus-cloned-context/context.md', content: '# Cloned context' },
        { relativePath: '.aexus-cloned-context/transcript.json', content: '[]' },
      ],
    })
    assert.equal(writtenNew.contextDirRelative, '.aexus-cloned-context')
    assert.ok(fs.existsSync(path.join(newDir, '.aexus-cloned-context/context.md')))
    await h.rollbackRemoteCloneWorkspace({
      connId: h.hostConnectionId(hostA.id),
      remote: h.cloudHostTarget(hostA.id, remoteA),
      cwd: newDir,
      remoteBase: remoteA,
      createdWorkspaceDir: true,
      contextDirRelative: writtenNew.contextDirRelative,
    })
    assert.ok(!fs.existsSync(newDir), 'createdWorkspaceDir rollback must remove non-empty created remote directory')

    // 5. writeRemoteClonedContext + rollbackRemoteCloneWorkspace on BOUND existing dir with pre-existing .aexus-cloned-context.
    const boundDir = path.join(remoteA, 'rollback-bound-dir')
    fs.mkdirSync(path.join(boundDir, '.aexus-cloned-context'), { recursive: true })
    fs.writeFileSync(path.join(boundDir, 'user-work.txt'), 'preserve user work')
    fs.writeFileSync(path.join(boundDir, '.aexus-cloned-context/prior.md'), 'preserve prior clone')
    const writtenBound = await h.writeRemoteClonedContext({
      connId: h.hostConnectionId(hostA.id),
      remote: h.cloudHostTarget(hostA.id, remoteA),
      cwd: boundDir,
      remoteBase: remoteA,
      files: [{ relativePath: '.aexus-cloned-context/context.md', content: '# Second clone' }],
    })
    assert.notEqual(writtenBound.contextDirRelative, '.aexus-cloned-context')
    assert.ok(writtenBound.contextDirRelative.startsWith('.aexus-cloned-context/clone-'))
    assert.ok(fs.existsSync(path.join(boundDir, writtenBound.contextDirRelative, 'context.md')))
    await h.rollbackRemoteCloneWorkspace({
      connId: h.hostConnectionId(hostA.id),
      remote: h.cloudHostTarget(hostA.id, remoteA),
      cwd: boundDir,
      remoteBase: remoteA,
      createdWorkspaceDir: false,
      contextDirRelative: writtenBound.contextDirRelative,
    })
    assert.ok(!fs.existsSync(path.join(boundDir, writtenBound.contextDirRelative)), 'bound rollback removes only its isolated context dir')
    assert.equal(fs.readFileSync(path.join(boundDir, 'user-work.txt'), 'utf8'), 'preserve user work')
    assert.equal(fs.readFileSync(path.join(boundDir, '.aexus-cloned-context/prior.md'), 'utf8'), 'preserve prior clone')

    // 6. Symlinked .aexus-cloned-context is rejected fail-closed.
    const linkDir = path.join(remoteA, 'symlink-trap')
    fs.mkdirSync(linkDir)
    fs.symlinkSync(remoteBAlt, path.join(linkDir, '.aexus-cloned-context'))
    await assert.rejects(() =>
      h.writeRemoteClonedContext({
        connId: h.hostConnectionId(hostA.id),
        remote: h.cloudHostTarget(hostA.id, remoteA),
        cwd: linkDir,
        remoteBase: remoteA,
        files: [{ relativePath: '.aexus-cloned-context/context.md', content: 'blocked' }],
      }),
    )

    // 7. resolveEmployeeWorkspace honors explicit local (hostId:null / workspaceMode:'local') and rebases absolute bind paths on Host B.
    const fakeStore = {
      sessions: [
        { id: 'src_cloud', title: 'Cloud Src', engine: 'codex', kind: 'worker', workspaceMode: 'cloud', hostId: hostA.id, remoteRoot: remoteA, cwd: memWs, createdAt: 1 },
      ],
    }
    const localRes = await h.resolveEmployeeWorkspace(fakeStore, { title: 'BackToLocal', id: 'src_cloud', workspaceMode: 'local', hostId: null, directoryMode: 'default', preview: true })
    assert.equal(localRes.remote, undefined)
    assert.ok(localRes.cwd.startsWith(${JSON.stringify(localWorkspaces)}))
    const rebasedB = await h.resolveEmployeeWorkspace(fakeStore, { title: 'RebasedB', id: 'src_cloud', workspaceMode: 'cloud', hostId: hostB.id, directoryMode: 'bind', cwd: remoteBAlt, preview: true })
    assert.equal(rebasedB.cwd, remoteBAlt)
    assert.equal(rebasedB.remoteRoot, remoteBAlt)

    console.log('PASS_PART_1_DIRECT_REMOTE_PRIMITIVES')
  } finally {
    h.closeRemoteFiles()
  }
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
`
const part1Home = path.join(temp, 'part1-state')
fs.mkdirSync(part1Home, { recursive: true })
const part1Out = await run(process.execPath, ['-e', directProbeScript], {
  env: { ...env, AEXUS_BOT_HOME: part1Home },
  timeout: 45000,
})
assert.match(part1Out.stdout, /PASS_PART_1_DIRECT_REMOTE_PRIMITIVES/)
console.log('PASS Part 1: direct real-SSH clone-remote, tunnel, cloud-native & engine-models verification')

// ---------- PART 2: End-to-end Core daemon tests covering all 4 host topologies, rollback & Governor security ----------
const server = spawn(process.execPath, [daemonEntry], { env, stdio: ['ignore', 'ignore', 'pipe'] })
let daemonStderr = ''
server.stderr.on('data', (chunk) => {
  daemonStderr = (daemonStderr + chunk).slice(-8000)
})
const done = new Promise((resolve) => server.once('exit', resolve))

const rawCli = async (token, ...args) => {
  try {
    const out = (
      await run(process.execPath, [path.join(root, 'bin/agents'), ...args, '--json'], {
        env: { ...env, ...(token ? { AEXUS_BOT_TOKEN: token } : {}) },
        timeout: 45000,
        maxBuffer: 8e6,
      })
    ).stdout
    return JSON.parse(out)
  } catch (error) {
    if (error.stdout) return JSON.parse(error.stdout)
    throw new Error(`CLI failed (${args.join(' ')}): ${error.message}\n${daemonStderr}`)
  }
}
const cli = async (...args) => {
  const r = await rawCli(null, ...args)
  assert.ok(r.ok, `CLI ${args.join(' ')} failed: ${r.error}\n${daemonStderr}`)
  return r.data
}
const until = async (fn, label = 'condition') => {
  for (let i = 0; i < 150; i++) {
    const res = await fn()
    if (res) return res
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`Timed out waiting for ${label}\n${daemonStderr}`)
}
const readEvents = () =>
  fs.existsSync(log)
    ? fs
        .readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []

const sendAndWait = async (employeeId, text) => {
  const opened = await cli('session', 'open', employeeId)
  await cli('session', 'send', opened.sessionId, text)
  await until(async () => !(await cli('session', 'snapshot', opened.sessionId)).busy, `turn done for ${employeeId}`)
  return opened.sessionId
}

try {
  await until(async () => {
    try {
      return (await cli('status')).running
    } catch {
      return false
    }
  }, 'daemon ready')

  const hostA = await cli(
    'host',
    'create',
    '--data',
    JSON.stringify({ name: 'Cloud Host A', host: 'host-a', os: 'linux', defaultDirectory: remoteA }),
  )
  const hostB = await cli(
    'host',
    'create',
    '--data',
    JSON.stringify({ name: 'Cloud Host B', host: 'host-b', os: 'linux', defaultDirectory: remoteB }),
  )

  // ===== (a) Local -> Cloud Host A (both Tunnel worker AND cloud-native-worker Codex/Claude) =====
  const localSource = await cli('card', 'create', '--title', 'Local Source', '--engine', 'codex', '--model', 'codex-fixture-local')
  fs.writeFileSync(path.join(localSource.cwd, 'MEMORY.md'), 'Local memory guideline: local-mem-101\n')
  fs.writeFileSync(path.join(localSource.cwd, '.env'), 'LOCAL_SECRET=never-copy-this\n')
  await sendAndWait(localSource.id, 'Remember alpha-local-context-42')

  // a0: Default auto mode on Local Codex -> Cloud Host A Tunnel worker (Claude) seeds native session
  const localToCloudWorkerSeeded = await cli(
    'card',
    'clone',
    localSource.id,
    '--title',
    'CloudA Tunnel Claude Seeded',
    '--host-id',
    hostA.id,
    '--kind',
    'worker',
    '--engine',
    'claude',
    '--model',
    'claude-local-fixture',
  )
  assert.equal(localToCloudWorkerSeeded.clonedContext?.mode, 'native-seeded')
  assert.equal(localToCloudWorkerSeeded.clonedContext?.pendingInjection, false)
  assert.equal(localToCloudWorkerSeeded.clonedContext?.hasFallbackPrompt, true)
  assert.ok(localToCloudWorkerSeeded.claudeSessionId)
  await cli('card', 'remove', localToCloudWorkerSeeded.id, '--delete-workspace')

  // a1: Local Codex -> Cloud Host A Tunnel worker (Claude, cross-engine + cross-host + workspace memory, explicit portable)
  const localToCloudWorker = await cli(
    'card',
    'clone',
    localSource.id,
    '--title',
    'CloudA Tunnel Claude',
    '--host-id',
    hostA.id,
    '--kind',
    'worker',
    '--engine',
    'claude',
    '--model',
    'claude-local-fixture',
    '--context-mode',
    'portable',
    '--include-workspace-memory',
  )
  assert.equal(localToCloudWorker.workspaceMode, 'cloud')
  assert.equal(localToCloudWorker.hostId, hostA.id)
  assert.equal(localToCloudWorker.kind, 'worker')
  assert.equal(localToCloudWorker.engine, 'claude')
  assert.equal(localToCloudWorker.clonedFrom, localSource.id)
  assert.equal(localToCloudWorker.clonedContext?.mode, 'portable')
  assert.equal(localToCloudWorker.clonedContext?.pendingInjection, true)
  assert.ok(localToCloudWorker.cwd.startsWith(remoteA + path.sep))
  assert.equal(localToCloudWorker.remote?.directory, localToCloudWorker.cwd)

  const a1ContextFile = path.join(
    localToCloudWorker.cwd,
    localToCloudWorker.clonedContext?.archiveDir || '.aexus-cloned-context',
    'context.md',
  )
  assert.ok(fs.existsSync(a1ContextFile), 'Host A Tunnel worker workspace must contain .aexus-cloned-context/context.md')
  const a1ContextText = fs.readFileSync(a1ContextFile, 'utf8')
  assert.match(a1ContextText, /alpha-local-context-42/)
  assert.match(a1ContextText, /local-mem-101/)
  assert.ok(!a1ContextText.includes('LOCAL_SECRET'))

  const evBeforeA1 = readEvents().length
  await sendAndWait(localToCloudWorker.id, 'First cloud worker task')
  const evAfterA1Turn1 = readEvents().slice(evBeforeA1).filter((e) => e.engine === 'claude' && e.kind === 'turn')
  assert.equal(evAfterA1Turn1.length, 1)
  assert.match(evAfterA1Turn1[0].promptText, /alpha-local-context-42/, 'Turn 1 on Cloud worker must inject portable context')
  const a1ProfileAfterTurn1 = (await cli('session', 'list')).sessions.find((c) => c.id === localToCloudWorker.id)
  assert.equal(a1ProfileAfterTurn1.clonedContext?.pendingInjection, false, 'pendingInjection clears after successful Turn 1')

  const evBeforeA1Turn2 = readEvents().length
  await sendAndWait(localToCloudWorker.id, 'Second cloud worker task')
  const evAfterA1Turn2 = readEvents().slice(evBeforeA1Turn2).filter((e) => e.engine === 'claude' && e.kind === 'turn')
  assert.equal(evAfterA1Turn2.length, 1)
  assert.ok(!evAfterA1Turn2[0].promptText.includes('alpha-local-context-42'), 'Turn 2 must NOT duplicate cloned context')

  // a2: Local Codex -> Cloud Host A cloud-native-worker (Codex, explicit portable mode)
  const localToCloudNativeCodex = await cli(
    'card',
    'clone',
    localSource.id,
    '--title',
    'CloudA Native Codex',
    '--host-id',
    hostA.id,
    '--kind',
    'cloud-native-worker',
    '--engine',
    'codex',
    '--context-mode',
    'portable',
  )
  assert.equal(localToCloudNativeCodex.kind, 'cloud-native-worker')
  assert.equal(localToCloudNativeCodex.hostId, hostA.id)
  assert.equal(localToCloudNativeCodex.engine, 'codex')
  assert.equal(localToCloudNativeCodex.nativeOrigin?.hostId, hostA.id)
  assert.equal(localToCloudNativeCodex.nativeOrigin?.directory, localToCloudNativeCodex.cwd)
  assert.equal(localToCloudNativeCodex.clonedContext?.mode, 'portable')
  assert.equal(localToCloudNativeCodex.clonedContext?.pendingInjection, true)
  assert.ok(fs.existsSync(path.join(localToCloudNativeCodex.cwd, localToCloudNativeCodex.clonedContext?.archiveDir || '.aexus-cloned-context', 'context.md')))

  const evBeforeA2 = readEvents().length
  await sendAndWait(localToCloudNativeCodex.id, 'First cloud-native codex turn')
  const a2Turns = readEvents().slice(evBeforeA2).filter((e) => e.engine === 'codex' && e.kind === 'turn')
  assert.equal(a2Turns.length, 1)
  assert.equal(a2Turns[0].host, 'host-a', 'cloud-native-worker Codex must execute on Host A via SSH')
  assert.equal(a2Turns[0].cwd, localToCloudNativeCodex.cwd)
  assert.match(a2Turns[0].promptText, /alpha-local-context-42/, 'Turn 1 on cloud-native-worker Codex must receive portable context')

  // a3: Local Codex -> Cloud Host A cloud-native-worker (Claude, explicit portable mode)
  const localToCloudNativeClaude = await cli(
    'card',
    'clone',
    localSource.id,
    '--title',
    'CloudA Native Claude',
    '--host-id',
    hostA.id,
    '--kind',
    'cloud-native-worker',
    '--engine',
    'claude',
    '--model',
    'claude-remote-fixture',
    '--context-mode',
    'portable',
  )
  assert.equal(localToCloudNativeClaude.kind, 'cloud-native-worker')
  assert.equal(localToCloudNativeClaude.engine, 'claude')
  assert.equal(localToCloudNativeClaude.hostId, hostA.id)
  assert.equal(localToCloudNativeClaude.clonedContext?.mode, 'portable')
  assert.ok(fs.existsSync(path.join(localToCloudNativeClaude.cwd, localToCloudNativeClaude.clonedContext?.archiveDir || '.aexus-cloned-context', 'context.md')))
  console.log('PASS (a) Local -> Cloud Host A (worker Tunnel + cloud-native-worker Codex & Claude + Turn-1 injection)')

  // ===== (b) Cloud Host A -> Local (cross-engine + remote workspace memory + secret redaction + symlink/secret filtering) =====
  fs.writeFileSync(
    path.join(localToCloudNativeCodex.cwd, 'AGENTS.md'),
    'Host-A runbook\nANTHROPIC_API_KEY=sk-ant-api03-HOSTALEAK9876543210\nAuthorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.hosta.sig\n',
  )
  fs.writeFileSync(path.join(localToCloudNativeCodex.cwd, 'MEMORY.md'), 'Host-A architecture note: host-a-mem-88\n')
  fs.writeFileSync(path.join(localToCloudNativeCodex.cwd, '.env'), 'HOST_A_SECRET=must-not-leak\n')
  fs.symlinkSync('/etc/hosts', path.join(localToCloudNativeCodex.cwd, 'CLAUDE.md'))
  await sendAndWait(localToCloudNativeCodex.id, 'Host-A deployment plan omega-99')

  const cloudAToLocal = await cli(
    'card',
    'clone',
    localToCloudNativeCodex.id,
    '--title',
    'Back To Local Claude',
    '--local',
    '--engine',
    'claude',
    '--model',
    'claude-local-fixture',
    '--context-mode',
    'portable',
    '--include-workspace-memory',
  )
  assert.equal(cloudAToLocal.workspaceMode, 'local')
  assert.equal(cloudAToLocal.hostId, undefined)
  assert.equal(cloudAToLocal.remoteRoot, undefined)
  assert.equal(cloudAToLocal.remote, null)
  assert.equal(cloudAToLocal.nativeOrigin, undefined)
  assert.equal(cloudAToLocal.kind, 'worker')
  assert.equal(cloudAToLocal.engine, 'claude')
  assert.ok(cloudAToLocal.cwd.startsWith(localWorkspaces + path.sep), 'Cloud->Local must create workspace under local root')
  assert.equal(cloudAToLocal.clonedContext?.mode, 'portable')

  const localArchiveDir = path.join(cloudAToLocal.cwd, cloudAToLocal.clonedContext?.archiveDir || '.aexus-cloned-context')
  const localContextFile = path.join(localArchiveDir, 'context.md')
  assert.ok(fs.existsSync(localContextFile))
  const localContextText = fs.readFileSync(localContextFile, 'utf8')
  assert.match(localContextText, /omega-99/)
  assert.match(localContextText, /host-a-mem-88/)
  assert.ok(!localContextText.includes('HOST_A_SECRET'))
  assert.ok(!localContextText.includes('sk-ant-api03-HOSTALEAK9876543210'), 'remote AGENTS.md API key must be redacted in context.md')
  assert.ok(!localContextText.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.hosta.sig'), 'remote AGENTS.md Bearer token must be redacted in context.md')
  assert.ok(!localContextText.includes('localhost'), 'symlinked CLAUDE.md -> /etc/hosts must not be read')
  const localMemFile = path.join(localArchiveDir, 'workspace-memory.md')
  if (fs.existsSync(localMemFile)) {
    const localMemText = fs.readFileSync(localMemFile, 'utf8')
    assert.ok(!localMemText.includes('sk-ant-api03-HOSTALEAK9876543210'), 'workspace-memory.md must redact API key')
    assert.ok(!localMemText.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.hosta.sig'), 'workspace-memory.md must redact Bearer token')
    assert.match(localMemText, /\[redacted/)
  }

  const evBeforeB = readEvents().length
  await sendAndWait(cloudAToLocal.id, 'Continue locally')
  const bTurns = readEvents().slice(evBeforeB).filter((e) => e.engine === 'claude' && e.kind === 'turn')
  assert.equal(bTurns.length, 1)
  assert.match(bTurns[0].promptText, /omega-99/)
  assert.ok(!bTurns[0].promptText.includes('sk-ant-api03-HOSTALEAK9876543210'), 'Turn-1 prompt must not leak remote API key')
  assert.ok(!bTurns[0].promptText.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.hosta.sig'), 'Turn-1 prompt must not leak remote Bearer token')
  console.log('PASS (b) Cloud Host A -> Local (cross-engine, remote memory redaction & filtering, local Turn-1 injection)')

  // ===== (c) Cloud Host A -> Cloud Host B (cross-host & cross-engine + bind existing dir isolation) =====
  const cloudAToHostB = await cli(
    'card',
    'clone',
    localToCloudNativeCodex.id,
    '--title',
    'HostB Native Claude',
    '--host-id',
    hostB.id,
    '--kind',
    'cloud-native-worker',
    '--engine',
    'claude',
    '--model',
    'claude-remote-fixture',
    '--context-mode',
    'portable',
    '--include-workspace-memory',
  )
  assert.equal(cloudAToHostB.workspaceMode, 'cloud')
  assert.equal(cloudAToHostB.hostId, hostB.id)
  assert.equal(cloudAToHostB.remoteRoot, remoteB, 'Cloud A -> Cloud B must use Host B defaultDirectory, never Host A remoteRoot')
  assert.ok(cloudAToHostB.cwd.startsWith(remoteB + path.sep))
  assert.equal(cloudAToHostB.nativeOrigin?.hostId, hostB.id)
  assert.equal(cloudAToHostB.nativeOrigin?.host, 'host-b')
  assert.equal(cloudAToHostB.clonedContext?.mode, 'portable')

  const bArchiveDir = path.join(cloudAToHostB.cwd, cloudAToHostB.clonedContext?.archiveDir || '.aexus-cloned-context')
  const bContextFile = path.join(bArchiveDir, 'context.md')
  assert.ok(fs.existsSync(bContextFile))
  const bContextText = fs.readFileSync(bContextFile, 'utf8')
  assert.match(bContextText, /omega-99/)
  assert.match(bContextText, /host-a-mem-88/)
  assert.ok(!bContextText.includes('sk-ant-api03-HOSTALEAK9876543210'), 'Host B context.md must redact Host A API key')
  assert.ok(!bContextText.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.hosta.sig'), 'Host B context.md must redact Host A Bearer token')
  const bMemFile = path.join(bArchiveDir, 'workspace-memory.md')
  if (fs.existsSync(bMemFile)) {
    const bMemText = fs.readFileSync(bMemFile, 'utf8')
    assert.ok(!bMemText.includes('sk-ant-api03-HOSTALEAK9876543210'))
    assert.ok(!bMemText.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.hosta.sig'))
  }
  assert.ok(fs.existsSync(path.join(localToCloudNativeCodex.cwd, 'MEMORY.md')), 'Host A source workspace must remain untouched')

  const evBeforeC = readEvents().length
  await sendAndWait(cloudAToHostB.id, 'Continue on Host B')
  const cTurns = readEvents().slice(evBeforeC).filter((e) => e.engine === 'claude' && e.kind === 'turn')
  assert.equal(cTurns.length, 1)
  assert.equal(cTurns[0].isRemoteNative, true)
  assert.match(cTurns[0].promptText, /omega-99/)
  assert.ok(!cTurns[0].promptText.includes('sk-ant-api03-HOSTALEAK9876543210'))
  assert.ok(!cTurns[0].promptText.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.hosta.sig'))

  // Bind existing Host B directory that already has .aexus-cloned-context/preexisting.md -> must isolate in subdir!
  const existingHostBDir = path.join(remoteB, 'existing-host-b-project')
  fs.mkdirSync(path.join(existingHostBDir, '.aexus-cloned-context'), { recursive: true })
  fs.writeFileSync(path.join(existingHostBDir, '.aexus-cloned-context/preexisting.md'), 'keep existing context')
  const cloudAToHostBBound = await cli(
    'card',
    'clone',
    localToCloudNativeCodex.id,
    '--title',
    'HostB Bound Worker',
    '--host-id',
    hostB.id,
    '--kind',
    'worker',
    '--engine',
    'claude',
    '--model',
    'claude-local-fixture',
    '--context-mode',
    'portable',
    '--directory-mode',
    'bind',
    '--cwd',
    existingHostBDir,
  )
  assert.equal(cloudAToHostBBound.cwd, existingHostBDir)
  assert.equal(fs.readFileSync(path.join(existingHostBDir, '.aexus-cloned-context/preexisting.md'), 'utf8'), 'keep existing context')
  assert.ok(cloudAToHostBBound.clonedContext?.archiveDir?.startsWith('.aexus-cloned-context/clone-'))
  assert.ok(fs.existsSync(path.join(existingHostBDir, cloudAToHostBBound.clonedContext.archiveDir, 'context.md')))
  console.log('PASS (c) Cloud Host A -> Cloud Host B (cross-host/cross-engine + existing bound dir isolation)')

  // ===== (d) Cloud Host A -> Cloud Host A (cloud-native Claude portable + worker <-> cloud-native-worker) =====
  await sendAndWait(localToCloudNativeClaude.id, 'Host-A native claude state sigma-7')
  const sameHostClaudePortable = await cli(
    'card',
    'clone',
    localToCloudNativeClaude.id,
    '--title',
    'CloudA Native Claude Clone',
    '--model',
    'claude-remote-fixture',
    '--context-mode',
    'portable',
  )
  assert.equal(sameHostClaudePortable.hostId, hostA.id)
  assert.equal(sameHostClaudePortable.kind, 'cloud-native-worker')
  assert.equal(sameHostClaudePortable.engine, 'claude')
  assert.equal(sameHostClaudePortable.clonedContext?.mode, 'portable')
  assert.match(
    fs.readFileSync(
      path.join(sameHostClaudePortable.cwd, sameHostClaudePortable.clonedContext?.archiveDir || '.aexus-cloned-context', 'context.md'),
      'utf8',
    ),
    /sigma-7/,
  )

  const nativeToTunnelSameHost = await cli(
    'card',
    'clone',
    localToCloudNativeCodex.id,
    '--title',
    'CloudA Native To Tunnel',
    '--host-id',
    hostA.id,
    '--kind',
    'worker',
    '--engine',
    'codex',
    '--model',
    'codex-fixture-local',
    '--context-mode',
    'portable',
  )
  assert.equal(nativeToTunnelSameHost.hostId, hostA.id)
  assert.equal(nativeToTunnelSameHost.kind, 'worker')
  assert.equal(nativeToTunnelSameHost.nativeOrigin, undefined)
  assert.equal(nativeToTunnelSameHost.clonedContext?.mode, 'portable')

  const tunnelToNativeSameHost = await cli(
    'card',
    'clone',
    nativeToTunnelSameHost.id,
    '--title',
    'CloudA Tunnel To Native',
    '--host-id',
    hostA.id,
    '--kind',
    'cloud-native-worker',
    '--engine',
    'codex',
    '--context-mode',
    'portable',
  )
  assert.equal(tunnelToNativeSameHost.hostId, hostA.id)
  assert.equal(tunnelToNativeSameHost.kind, 'cloud-native-worker')
  assert.equal(tunnelToNativeSameHost.nativeOrigin?.hostId, hostA.id)
  assert.equal(tunnelToNativeSameHost.clonedContext?.mode, 'portable')
  console.log('PASS (d) Cloud Host A -> Cloud Host A (cloud-native Claude portable + worker <-> cloud-native-worker)')

  // ===== (e) End-to-end atomic rollback on mid-clone failures =====
  // e1: Bound existing dir with symlinked .aexus-cloned-context -> fails & preserves bound dir + user file + zero orphan record.
  const rollbackBoundDir = path.join(remoteB, 'e2e-rollback-bound')
  fs.mkdirSync(rollbackBoundDir)
  fs.writeFileSync(path.join(rollbackBoundDir, 'keep.txt'), 'safe')
  fs.symlinkSync(remoteBAlt, path.join(rollbackBoundDir, '.aexus-cloned-context'))
  const countBeforeBoundFail = (await cli('session', 'list')).sessions.length
  const boundFail = await rawCli(
    null,
    'card',
    'clone',
    localSource.id,
    '--title',
    'Should Rollback Bound',
    '--host-id',
    hostB.id,
    '--kind',
    'worker',
    '--engine',
    'claude',
    '--model',
    'claude-local-fixture',
    '--context-mode',
    'portable',
    '--directory-mode',
    'bind',
    '--cwd',
    rollbackBoundDir,
  )
  assert.equal(boundFail.ok, false)
  assert.equal((await cli('session', 'list')).sessions.length, countBeforeBoundFail)
  assert.equal(fs.readFileSync(path.join(rollbackBoundDir, 'keep.txt'), 'utf8'), 'safe')

  // e2: Same-host cloud-native Codex native fork failure -> newly created remote directory is rolled back cleanly!
  const stateFile = path.join(home, 'sessions.json')
  const failForkSource = await cli(
    'card',
    'create',
    '--title',
    'ForkFail Source',
    '--host-id',
    hostA.id,
    '--kind',
    'cloud-native-worker',
    '--engine',
    'codex',
    '--model',
    'codex-fixture-host-a',
  )
  const rawState = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  rawState.sessions.find((c) => c.id === failForkSource.id).threadId = failForkThreadId
  fs.writeFileSync(stateFile, JSON.stringify(rawState, null, 2))
  const forkFailRes = await rawCli(
    null,
    'card',
    'clone',
    failForkSource.id,
    '--title',
    'Should Rollback New Remote Dir',
    '--context-mode',
    'native',
  )
  assert.equal(forkFailRes.ok, false)
  assert.ok(!fs.existsSync(path.join(remoteA, 'Should Rollback New Remote Dir')))
  assert.ok(!fs.existsSync(path.join(remoteA, 'should-rollback-new-remote-dir')))
  console.log('PASS (e) Atomic rollback for remote newly-created & bound workspaces')

  // ===== (f) Security: Governor without target host write grant is rejected, then allowed once granted =====
  const governor = await cli(
    'card',
    'create',
    '--title',
    'Ops Governor',
    '--management-role',
    'governor',
    '--engine',
    'codex',
    '--model',
    'codex-fixture-local',
  )
  const govToken = (await cli('auth', 'agent-token', governor.id)).token

  const deniedClone = await rawCli(
    govToken,
    'card',
    'clone',
    localSource.id,
    '--title',
    'Gov Unauthorized HostB',
    '--host-id',
    hostB.id,
    '--kind',
    'worker',
    '--engine',
    'claude',
    '--model',
    'claude-local-fixture',
  )
  assert.equal(deniedClone.ok, false, 'Governor without target host write grant MUST be rejected')
  assert.ok(!fs.existsSync(path.join(remoteB, 'Gov Unauthorized HostB')))
  assert.ok(!fs.existsSync(path.join(remoteB, 'gov-unauthorized-hostb')))

  // Grant Governor read+write on Host B via host.access
  const currentAccess = await cli('host', 'access')
  await cli(
    'host',
    'access',
    '--resources',
    JSON.stringify(['host:' + hostB.id]),
    '--employees',
    JSON.stringify([{ employeeId: governor.id, read: true, write: true, create: false }]),
    '--expected-revision',
    String(currentAccess.revision),
  )

  const allowedClone = await rawCli(
    govToken,
    'card',
    'clone',
    localSource.id,
    '--title',
    'Gov Authorized HostB',
    '--host-id',
    hostB.id,
    '--kind',
    'worker',
    '--engine',
    'claude',
    '--model',
    'claude-local-fixture',
  )
  assert.ok(allowedClone.ok, `Governor with Host B write grant should succeed: ${allowedClone.error}`)
  assert.equal(allowedClone.data.hostId, hostB.id)
  assert.equal(allowedClone.data.clonedContext?.mode, 'native-seeded')
  assert.ok(fs.existsSync(allowedClone.data.cwd))
  console.log('PASS (f) Security: Governor rejected without Host B write grant, allowed after explicit host.access grant')

  console.log('ALL PASS: Cross-Host Employee Cloning (Part 1 + Part 2a-f)')
} finally {
  server.kill('SIGTERM')
  await done
  fs.rmSync(temp, { recursive: true, force: true })
}
