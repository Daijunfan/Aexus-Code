// Round 6 Seat 08 regression suite: Tunnel U+2028/U+2029 Framing, writableEnded, Pool HOL Eviction & resizeTerminal Safety (R6-TNL-01)
// Runs in an isolated temporary AEXUS_BOT_HOME with deterministic local loopback SSH & RPC fixtures (zero live hosts, zero model calls, zero UI windows).

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r6-08-')))

const binDir = path.join(temp, 'bin')
const stateHome = path.join(temp, 'state-home')
const workspacesRoot = path.join(temp, 'workspaces')
const remoteDirA = path.join(temp, 'remote-a')
const remoteDirB = path.join(temp, 'remote-b')
const holBlockFlag = path.join(temp, 'hol-block-next')
const holAlwaysFlag = path.join(temp, 'hol-block-always')

for (const dir of [binDir, stateHome, workspacesRoot, remoteDirA, remoteDirB]) {
  fs.mkdirSync(dir, { recursive: true })
}

// Loopback SSH mock:
// - Normal target (`fixture`): executes real bundled Python remote.py + workspace_files.py via /bin/sh
// - HOL test target (`hol-fixture`): single-threaded synchronous JSON-RPC responder (matching remote.py's 1-by-1 queue)
//   that blocks for 4s when holBlockFlag (consumed once) or holAlwaysFlag is present.
fs.writeFileSync(
  path.join(binDir, 'ssh'),
  `#!/usr/bin/env python3
import json, os, sys, time

args = sys.argv[1:]
if '-G' in args:
    print('hostname ' + args[-1])
    print('user test')
    print('port 22')
    sys.exit(0)

if any('hol-fixture' in a for a in args):
    # Consume initial source_line emitted by transport.serve() / transport.doctor()
    first = sys.stdin.readline()
    if not first:
        sys.exit(0)
    def handle_req(req):
        rid = req.get('id')
        if rid is None:
            return
        method = req.get('method')
        res = {'jsonrpc': '2.0', 'id': rid}
        if method == 'initialize':
            res['result'] = {
                'protocolVersion': '2024-11-05',
                'capabilities': {'tools': {}},
                'serverInfo': {'name': 'workspace', 'version': '2.0.0'},
                'environment': {'os': 'Linux', 'hostname': 'hol-fixture', 'cwd': '/tmp', 'shell': '/bin/bash', 'pid': os.getpid()},
                'instructions': 'hol-fixture',
            }
        elif method == 'tools/call':
            op_args = req.get('params', {}).get('arguments', {}).get('args', {})
            should_stall = os.path.exists(${JSON.stringify(holAlwaysFlag)})
            if not should_stall and os.path.exists(${JSON.stringify(holBlockFlag)}):
                try:
                    os.unlink(${JSON.stringify(holBlockFlag)})
                    should_stall = True
                except OSError:
                    pass
            if should_stall or op_args.get('stall'):
                time.sleep(4.0)
            payload = {'pid': os.getpid(), 'ok': True, 'tag': op_args.get('tag', '')}
            res['result'] = {'content': [{'type': 'text', 'text': json.dumps(payload, ensure_ascii=False)}], 'isError': False}
        else:
            res['result'] = {}
        print(json.dumps(res, ensure_ascii=False), flush=True)

    # First line might already be JSON if invoked directly, otherwise source_line was consumed above
    try:
        maybe_json = json.loads(first)
        if isinstance(maybe_json, dict) and 'jsonrpc' in maybe_json:
            handle_req(maybe_json)
    except Exception:
        pass
    for raw in sys.stdin:
        line = raw.rstrip('\\r\\n')
        if not line:
            continue
        handle_req(json.loads(line))
    sys.exit(0)

cmd = args[-1]
os.execv('/bin/sh', ['sh', '-c', cmd])
`,
  { mode: 0o755 },
)

process.env.PATH = [binDir, path.dirname(process.execPath), process.env.PATH].join(path.delimiter)
process.env.AEXUS_BOT_HOME = stateHome
process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = workspacesRoot
process.env.AEXUS_BOT_TUNNEL_DIR = path.join(root, 'Modules/Tunnel')

fs.writeFileSync(path.join(stateHome, 'control.token'), 'seat-r6-08-test-token\n', { mode: 0o600 })

const entryFile = path.join(temp, 'seat-r6-08-entry.ts')
const bundleFile = path.join(temp, 'seat-r6-08-bundle.cjs')
fs.writeFileSync(
  entryFile,
  `export * as tunnel from ${JSON.stringify(path.join(root, 'src/main/tunnel.ts'))}
export { createCloudHost, cloudHostTarget } from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}
export { openTerminal, resizeTerminal, closeTerminals } from ${JSON.stringify(path.join(root, 'src/main/terminals.ts'))}
export { closeChannelStore } from ${JSON.stringify(path.join(root, 'src/main/channel-store.ts'))}
`,
)

await build({
  entryPoints: [entryFile],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundleFile,
  external: ['electron', 'better-sqlite3', 'node-pty'],
  logLevel: 'silent',
})

const require = createRequire(import.meta.url)
const m = require(bundleFile)
const remoteOs = process.platform === 'darwin' ? 'macos' : 'linux'

try {
  // -------------------------------------------------------------------------
  // 1. R6-TNL-01: U+2028 & U+2029 JSON-RPC framing over real remote.py (ensure_ascii=False) & chunk-split stdout
  // -------------------------------------------------------------------------
  const host = m.createCloudHost({
    name: 'LoopbackR6Seat08',
    host: 'fixture',
    os: remoteOs,
    defaultDirectory: remoteDirA,
  })
  const connId = m.tunnel.hostConnectionId(host.id)
  const targetA = m.cloudHostTarget(host.id, remoteDirA)

  const trickyContent = [
    'Line 1 before LS\u2028after LS on same logical line',
    'Line 2 before PS\u2029after PS with 中文 & 🚀',
    'Adjacent separators \u2028\u2029\u2028\u2029 end',
  ].join('\n')

  const writeRes = await m.tunnel.remoteFiles(connId, targetA, 'write', {
    path: 'notes/unicode-separators.md',
    content: trickyContent,
    create: true,
  }, 5000)
  assert.equal(writeRes.saved, true)

  const readRes = await m.tunnel.remoteFiles(connId, targetA, 'read', {
    path: 'notes/unicode-separators.md',
  }, 5000)
  assert.equal(readRes.content, trickyContent, 'U+2028 and U+2029 must survive round-trip without splitting JSON-RPC lines')

  // Also test listing a filename containing U+2028/U+2029 and chunked stdout emission mid-U+2028
  const sepFileName = 'sep-\u2028-\u2029-doc.txt'
  fs.writeFileSync(path.join(remoteDirA, 'notes', sepFileName), 'ok', 'utf8')
  const listRes = await m.tunnel.remoteFiles(connId, targetA, 'list', {
    path: 'notes',
    hidden: false,
  }, 5000)
  assert.ok(
    listRes.entries.some((e) => e.name === sepFileName),
    'Directory listing containing U+2028/U+2029 in filename must parse intact',
  )

  const chunkedSepServer = path.join(temp, 'chunked-u2028-server.py')
  fs.writeFileSync(
    chunkedSepServer,
    `import json, sys, time
for raw in sys.stdin:
    req = json.loads(raw)
    rid = req.get('id')
    payload = json.dumps({'jsonrpc': '2.0', 'id': rid, 'result': {'text': 'A\\u2028B\\u2029C-中文'}}, ensure_ascii=False).encode('utf-8')
    # Flush in slices splitting UTF-8 multi-byte U+2028 (E2 80 A8) across chunks
    sys.stdout.buffer.write(payload[:25])
    sys.stdout.buffer.flush()
    time.sleep(0.01)
    sys.stdout.buffer.write(payload[25:] + b'\\n')
    sys.stdout.buffer.flush()
`,
  )
  const chunkedRf = new m.tunnel.RemoteFiles({
    cwd: temp,
    args: [],
    instructions: '',
    server: { command: 'python3', args: ['-u', chunkedSepServer] },
  })
  try {
    await chunkedRf.ready
    const echoReply = await chunkedRf.request('echo', { msg: 'in-\u2028-\u2029' }, 3000)
    assert.equal(echoReply.text, 'A\u2028B\u2029C-中文')
    assert.equal(chunkedRf.consecutiveTimeouts, 0)
  } finally {
    chunkedRf.close(true)
  }
  console.log('PASS [1]: RemoteFiles & remoteFiles preserve U+2028/U+2029 payloads without splitting JSON-RPC lines')

  // -------------------------------------------------------------------------
  // 2. R6-TNL-01: isAlive() checks !writableEnded & request() safely handles synchronous write throw
  // -------------------------------------------------------------------------
  const idleServer = path.join(temp, 'idle-rpc-server.py')
  fs.writeFileSync(
    idleServer,
    `import json, sys, time
for raw in sys.stdin:
    req = json.loads(raw)
    if req.get('method') == 'initialize':
        print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': {'ok': True}}), flush=True)
time.sleep(2.0)
`,
  )
  const rfEnded = new m.tunnel.RemoteFiles({
    cwd: temp,
    args: [],
    instructions: '',
    server: { command: 'python3', args: ['-u', idleServer] },
  })
  try {
    await rfEnded.ready
    assert.equal(rfEnded.isAlive(), true)
    rfEnded.child.stdin.end()
    assert.equal(rfEnded.child.stdin.writableEnded, true)
    assert.equal(rfEnded.isAlive(), false, 'isAlive() must return false immediately when stdin.writableEnded is true')
    await assert.rejects(() => rfEnded.request('ping', {}, 500), /断开|关闭/)
  } finally {
    rfEnded.close(true)
  }

  // Synchronous stdin.write throw (ERR_STREAM_WRITE_AFTER_END) must reject cleanly and clear pending timer/entry
  const rfSyncThrow = new m.tunnel.RemoteFiles({
    cwd: temp,
    args: [],
    instructions: '',
    server: { command: 'python3', args: ['-u', idleServer] },
  })
  try {
    await rfSyncThrow.ready
    rfSyncThrow.child.stdin.write = () => {
      rfSyncThrow.child.stdin.end()
      throw Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' })
    }
    await assert.rejects(
      () => rfSyncThrow.request('ping', {}, 2000),
      (err) => err.code === 'ERR_STREAM_WRITE_AFTER_END',
    )
    assert.equal(rfSyncThrow.pending.size, 0, 'pending map must be cleaned when stdin.write throws synchronously')
    assert.equal(rfSyncThrow.closed, true, 'RemoteFiles must close when synchronous write failure leaves !isAlive()')
  } finally {
    rfSyncThrow.close(true)
  }
  console.log('PASS [2]: isAlive() detects writableEnded and request() safely catches synchronous stdin.write errors')

  // -------------------------------------------------------------------------
  // 3. R6-TNL-01: Pool HOL eviction on TUNNEL_REQUEST_TIMEOUT + per-host 3-strike TUNNEL_CIRCUIT_OPEN tracking
  // -------------------------------------------------------------------------
  m.tunnel.closeRemoteFiles()
  const holHost = m.createCloudHost({
    name: 'HolFixtureHost',
    host: 'hol-fixture',
    os: 'linux',
    defaultDirectory: remoteDirA,
  })
  const holConnId = m.tunnel.hostConnectionId(holHost.id)
  const holTargetA = m.cloudHostTarget(holHost.id, remoteDirA)
  const holTargetB = m.cloudHostTarget(holHost.id, remoteDirB)

  const warm = await m.tunnel.remoteFiles(holConnId, holTargetA, 'ping-op', { tag: 'warm' }, 3000)
  assert.equal(warm.ok, true)
  assert.equal(m.tunnel.remoteFilesPoolStats().entries, 1)
  const firstPid = warm.pid

  // Trigger a single 4-second HOL stall with a 90ms timeout
  fs.writeFileSync(holBlockFlag, '1')
  await assert.rejects(
    () => m.tunnel.remoteFiles(holConnId, holTargetA, 'ping-op', { tag: 'stall-once' }, 90),
    (err) => err.code === 'TUNNEL_REQUEST_TIMEOUT',
  )
  assert.equal(
    m.tunnel.remoteFilesPoolStats().entries,
    0,
    'TUNNEL_REQUEST_TIMEOUT must immediately evict the HOL-blocked pooled RemoteFiles entry',
  )

  // Immediate follow-up call MUST NOT wait behind the 4s stalled worker; it spawns a fresh worker and completes quickly
  const tStart = Date.now()
  const fastAfterStall = await m.tunnel.remoteFiles(holConnId, holTargetA, 'ping-op', { tag: 'fast-after-hol' }, 2000)
  const elapsedMs = Date.now() - tStart
  assert.equal(fastAfterStall.ok, true)
  assert.notEqual(fastAfterStall.pid, firstPid, 'Evicted HOL connection must be replaced by a new RemoteFiles PID')
  assert.ok(elapsedMs < 2500, `Follow-up call should bypass 4s HOL stall immediately (took ${elapsedMs}ms)`)

  // Verify 2 timeouts + 1 success resets per-host strike counter, and 3 consecutive timeouts (even across dirs on same host) open circuit
  fs.writeFileSync(holAlwaysFlag, '1')
  try {
    await assert.rejects(
      () => m.tunnel.remoteFiles(holConnId, holTargetA, 'ping-op', { tag: 's1' }, 80),
      (err) => err.code === 'TUNNEL_REQUEST_TIMEOUT',
    )
    await assert.rejects(
      () => m.tunnel.remoteFiles(holConnId, holTargetB, 'ping-op', { tag: 's2' }, 80),
      (err) => err.code === 'TUNNEL_REQUEST_TIMEOUT',
    )
  } finally {
    fs.rmSync(holAlwaysFlag, { force: true })
  }
  const resetRes = await m.tunnel.remoteFiles(holConnId, holTargetA, 'ping-op', { tag: 'reset' }, 2000)
  assert.equal(resetRes.ok, true)

  fs.writeFileSync(holAlwaysFlag, '1')
  try {
    await assert.rejects(
      () => m.tunnel.remoteFiles(holConnId, holTargetA, 'ping-op', { tag: 'c1' }, 80),
      (err) => err.code === 'TUNNEL_REQUEST_TIMEOUT',
    )
    await assert.rejects(
      () => m.tunnel.remoteFiles(holConnId, holTargetB, 'ping-op', { tag: 'c2' }, 80),
      (err) => err.code === 'TUNNEL_REQUEST_TIMEOUT',
    )
    await assert.rejects(
      () => m.tunnel.remoteFiles(holConnId, holTargetA, 'ping-op', { tag: 'c3' }, 80),
      (err) => err.code === 'TUNNEL_CIRCUIT_OPEN',
    )
  } finally {
    fs.rmSync(holAlwaysFlag, { force: true })
  }
  console.log('PASS [3]: TUNNEL_REQUEST_TIMEOUT evicts HOL-blocked pooled worker while preserving per-host 3-strike circuit breaker')

  // -------------------------------------------------------------------------
  // 4. R6-TNL-01: resizeTerminal safely guards ended / destroyed / throwing stdin
  // -------------------------------------------------------------------------
  const cp = require('node:child_process')
  const origSpawn = cp.spawn
  let capturedTermChild = null
  cp.spawn = function (...spawnArgs) {
    const child = origSpawn.apply(this, spawnArgs)
    capturedTermChild = child
    return child
  }
  let term
  try {
    term = m.openTerminal(
      { id: 'emp-r6-term', cwd: workspacesRoot, remote: undefined },
      100,
      24,
      { program: ['python3', '-c', 'import time; time.sleep(2.0)'], worker: 'w1', root: workspacesRoot },
    )
  } finally {
    cp.spawn = origSpawn
  }
  assert.ok(capturedTermChild, 'expected captured terminal child process')
  assert.equal(m.resizeTerminal(term.id, 110, 30), true)

  // Case 4a: stdin.end() sets writableEnded=true while terminal is still running=true
  let writeAttemptedAfterEnd = false
  const origWrite = capturedTermChild.stdin.write.bind(capturedTermChild.stdin)
  capturedTermChild.stdin.end()
  assert.equal(capturedTermChild.stdin.writableEnded, true)
  capturedTermChild.stdin.write = (...wArgs) => {
    writeAttemptedAfterEnd = true
    return origWrite(...wArgs)
  }
  assert.equal(m.resizeTerminal(term.id, 132, 42), true)
  assert.equal(writeAttemptedAfterEnd, false, 'resizeTerminal must not call stdin.write when stdin.writableEnded is true')

  // Case 4b: even if a stream reports writable=true/writableEnded=false and throws synchronously inside write(), try/catch absorbs it
  const termThrow = (() => {
    let ch = null
    cp.spawn = function (...spawnArgs) {
      ch = origSpawn.apply(this, spawnArgs)
      return ch
    }
    try {
      const info = m.openTerminal(
        { id: 'emp-r6-term-throw', cwd: workspacesRoot, remote: undefined },
        100,
        24,
        { program: ['python3', '-c', 'import time; time.sleep(2.0)'], worker: 'w2', root: workspacesRoot },
      )
      return { info, ch }
    } finally {
      cp.spawn = origSpawn
    }
  })()
  termThrow.ch.stdin.write = () => {
    throw Object.assign(new Error('simulated synchronous write error'), { code: 'ERR_STREAM_WRITE_AFTER_END' })
  }
  assert.doesNotThrow(() => {
    assert.equal(m.resizeTerminal(termThrow.info.id, 120, 35), true)
  })
  await m.closeTerminals()
  console.log('PASS [4]: resizeTerminal guards ended/destroyed/throwing stdin cleanly without throwing')

  console.log('ALL SEAT-08 ROUND 6 REGRESSION TESTS PASSED')
} finally {
  await m.closeTerminals()
  m.tunnel.closeRemoteFiles()
  m.closeChannelStore()
  fs.rmSync(temp, { recursive: true, force: true })
}
