// Seat 04 regression suite: Cross-Cloud Tunnel Client, Cloud Hosts, Remote Codex & Workspace Removal
// Covers CAT2-06, CAT2-07, CAT3-01, CAT3-02, CAT3-04, CAT3-06, CAT3-07, CAT3-11, CAT3-12, CAT3-13, CAT3-15
// Uses isolated temporary AEXUS_BOT_HOME, temporary workspaces, and deterministic local SSH/RPC fixtures (zero live hosts, zero model calls, zero UI windows).

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import WebSocket from 'ws'

const root = path.resolve(import.meta.dirname, '..')
const rawTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-04-'))
const temp = fs.realpathSync(rawTemp)
const bin = path.join(temp, 'bin')
const stateHome = path.join(temp, 'state')
const fakeUserHome = path.join(temp, 'user-home')
const workspacesRoot = path.join(temp, 'workspaces')
const remoteRoot = path.join(temp, 'remote-root')
const remoteStandalone = path.join(temp, 'remote-standalone')
const sshLogFile = path.join(temp, 'ssh-invocations.jsonl')

for (const dir of [bin, stateHome, fakeUserHome, workspacesRoot, remoteRoot, remoteStandalone]) {
  fs.mkdirSync(dir, { recursive: true })
}

// Deterministic local SSH mock supporting:
// - `ssh -G ... -- <host>`: logs argv and prints resolved hostname/port
// - Windows virtual target (`win-fixture`): simulates Windows remote.py MCP directory RPCs without touching live hosts
// - POSIX loopback target: executes remote command locally inside isolated temp folders
fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!/usr/bin/env python3
import json, os, sys

argv = sys.argv[1:]
with open(${JSON.stringify(sshLogFile)}, 'a', encoding='utf-8') as log:
    log.write(json.dumps({'tool': 'ssh', 'argv': argv}) + '\\n')

if '-G' in argv:
    host_arg = argv[-1]
    print('hostname ' + host_arg.split('@')[-1])
    port = '22'
    if '-p' in argv:
        idx = argv.index('-p')
        if idx + 1 < len(argv):
            port = argv[idx + 1]
    print('port ' + port)
    sys.exit(0)

if any('win-fixture' in a for a in argv):
    # Minimal deterministic MCP responder for Windows cross-drive directory checks
    cmd_str = argv[-1]
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        if 'id' not in req:
            continue
        method = req.get('method')
        res = {'jsonrpc': '2.0', 'id': req['id']}
        if method == 'initialize':
            res['result'] = {
                'protocolVersion': '2024-11-05',
                'capabilities': {'tools': {}},
                'serverInfo': {'name': 'workspace', 'version': '2.0.0'},
                'environment': {'os': 'Windows', 'hostname': 'win-fixture', 'cwd': 'D:\\\\repos\\\\proj', 'shell': 'powershell.exe', 'pid': os.getpid()},
            }
        elif method == 'tools/call':
            params = req.get('params', {})
            arguments = params.get('arguments', {})
            op = arguments.get('operation')
            op_args = arguments.get('args', {})
            # Extract configured target directory embedded in remote bootstrap or default to D:\\repos\\proj
            target_dir = 'D:\\\\repos\\\\proj'
            if 'C:\\\\\\\\Users\\\\\\\\dev' in cmd_str or 'C:\\\\Users\\\\dev' in cmd_str:
                target_dir = 'C:\\\\Users\\\\dev'
            rel_path = op_args.get('path', '.')
            if op == 'directory':
                if rel_path in ('.', ''):
                    payload = {'path': target_dir, 'root': target_dir}
                    res['result'] = {'content': [{'type': 'text', 'text': json.dumps(payload)}], 'isError': False}
                elif ':' in rel_path or rel_path.startswith('..'):
                    payload = {'error': '文件路径或软链接超出工作目录'}
                    res['result'] = {'content': [{'type': 'text', 'text': json.dumps(payload)}], 'isError': True}
                else:
                    joined = target_dir.rstrip('\\\\') + '\\\\' + rel_path.replace('/', '\\\\')
                    payload = {'path': joined, 'root': target_dir}
                    res['result'] = {'content': [{'type': 'text', 'text': json.dumps(payload)}], 'isError': False}
            else:
                payload = {'exists': False}
                res['result'] = {'content': [{'type': 'text', 'text': json.dumps(payload)}], 'isError': False}
        else:
            res['result'] = {}
        print(json.dumps(res), flush=True)
    sys.exit(0)

os.execv('/bin/sh', ['sh', '-c', argv[-1]])
`,
  { mode: 0o755 },
)

fs.writeFileSync(
  path.join(bin, 'ssh-keyscan'),
  `#!/usr/bin/env python3
import json, sys
argv = sys.argv[1:]
with open(${JSON.stringify(sshLogFile)}, 'a', encoding='utf-8') as log:
    log.write(json.dumps({'tool': 'ssh-keyscan', 'argv': argv}) + '\\n')
addr = argv[-1]
print(f'{addr} ssh-ed25519 Zml4dHVyZS1rZXk=')
`,
  { mode: 0o755 },
)

fs.writeFileSync(
  path.join(bin, 'claude'),
  `#!/bin/sh
case "$*" in
  *--version*) echo "2.1.999 Claude Code";;
  *--help*) echo "--input-format stream-json --output-format stream-json";;
  *"auth status --json"*) echo '{"loggedIn":true}';;
  *) exit 2;;
esac
`,
  { mode: 0o755 },
)

process.env.PATH = [bin, path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(path.delimiter)
process.env.HOME = fakeUserHome
process.env.USERPROFILE = fakeUserHome
process.env.AEXUS_BOT_HOME = stateHome
process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = workspacesRoot
process.env.AEXUS_BOT_TUNNEL_DIR = path.join(root, 'Modules/Tunnel')

fs.writeFileSync(path.join(stateHome, 'control.token'), 'seat-04-test-token\n', { mode: 0o600 })

const entryFile = path.join(temp, 'seat-04-entry.ts')
const bundleFile = path.join(temp, 'seat-04-bundle.cjs')
fs.writeFileSync(
  entryFile,
  `export { APP_HOME, SOCKET_PATH } from ${JSON.stringify(path.join(root, 'src/shared/protocol.ts'))}
export { remoteTarget } from ${JSON.stringify(path.join(root, 'src/shared/remote.ts'))}
export {
  inside,
  normalizeRemotePath,
  sameRemotePath,
  isRemotePathInside,
} from ${JSON.stringify(path.join(root, 'src/main/workspaces.ts'))}
export {
  createCloudHost,
  updateCloudHost,
  removeCloudHost,
  getCloudHost,
  cloudHostTarget,
  cloudHostCredentials,
  cloudHostFingerprints,
  expandHomePath,
} from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}
export { windowsAskpass } from ${JSON.stringify(path.join(root, 'src/main/windows-askpass.ts'))}
export { cloudHostsDomain } from ${JSON.stringify(path.join(root, 'src/main/domains/cloud-hosts.ts'))}
export {
  codexControlCwd,
  openCodexExecutor,
} from ${JSON.stringify(path.join(root, 'src/main/codex-executor.ts'))}
export {
  listCloudNativeSessions,
  readCloudNativeSession,
} from ${JSON.stringify(path.join(root, 'src/main/cloud-native.ts'))}
export {
  RemoteFiles,
  remoteFiles,
  executeRemote,
  closeRemoteFiles,
  closeRemoteForHost,
  closeRemoteExecPoolForHost,
  remoteFilesPoolStats,
  remoteExecPoolStats,
  resolveEmployeeWorkspace,
  prepareRemote,
  openTunnelTools,
  hostConnectionId,
} from ${JSON.stringify(path.join(root, 'src/main/tunnel.ts'))}
export { removeEmployeeWorkspace } from ${JSON.stringify(path.join(root, 'src/main/employee-workspace-removal.ts'))}
export { downloadInfo, downloadChunk, saveDownload } from ${JSON.stringify(path.join(root, 'src/main/uploads.ts'))}
export { startTransfer, getTransfer, cancelTransfer, closeTransfers } from ${JSON.stringify(path.join(root, 'src/main/transfers.ts'))}
export { openHostTerminal, hostTerminals, closeHostTerminals } from ${JSON.stringify(path.join(root, 'src/main/host-connections.ts'))}
export { inputTerminal, resizeTerminal, waitTerminalOutput, closeTerminals } from ${JSON.stringify(path.join(root, 'src/main/terminals.ts'))}
export { trustCloudHostFingerprint } from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}
export { readStore, updateStore } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
export { run, closeChannelStore } from ${JSON.stringify(path.join(root, 'src/main/channel-store.ts'))}
export { withCaller, operatorContext } from ${JSON.stringify(path.join(root, 'src/main/request-context.ts'))}
`,
)

await build({
  entryPoints: [entryFile],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundleFile,
  external: ['electron', 'better-sqlite3', 'node-pty'],
})

const require = createRequire(import.meta.url)
const m = require(bundleFile)

const asOperator = (fn) =>
  m.withCaller({ ...m.operatorContext(), clientId: 'seat-04-test' }, fn)

const callDomain = (cmd, args = {}) =>
  asOperator(() =>
    m.cloudHostsDomain.handlers[cmd]({
      cmd,
      args,
      s: (v) => String(v ?? ''),
      publishEvent: () => {},
      handleRequest: (req) => callDomain(req.cmd, req.args),
    }),
  )

const readSshLogs = () =>
  fs.existsSync(sshLogFile)
    ? fs
        .readFileSync(sshLogFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []

try {
  // -------------------------------------------------------------------------
  // 1. CAT2-06: workspaces.inside() enforces realpath: true against symlinks
  // -------------------------------------------------------------------------
  const outsideSecretDir = path.join(temp, 'outside-secret')
  const realChildDir = path.join(workspacesRoot, 'real-child')
  fs.mkdirSync(outsideSecretDir, { recursive: true })
  fs.mkdirSync(realChildDir, { recursive: true })
  fs.writeFileSync(path.join(outsideSecretDir, 'secret.txt'), 'top-secret')
  const escapeLink = path.join(workspacesRoot, 'symlink-escape')
  fs.symlinkSync(outsideSecretDir, escapeLink)

  assert.equal(m.inside(workspacesRoot, path.join(realChildDir, 'note.md')), true)
  assert.equal(
    m.inside(workspacesRoot, path.join(escapeLink, 'secret.txt')),
    false,
    'CAT2-06: symlink inside workspace root pointing outside must NOT pass inside()',
  )
  // Also verify raw uncanonicalized os.tmpdir() (/var/... on macOS) vs realpath (/private/var/...)
  assert.equal(m.inside(rawTemp, path.join(temp, 'workspaces', 'real-child')), true)
  console.log('PASS [CAT2-06]: workspaces.inside() enforces canonical realpath containment')

  // -------------------------------------------------------------------------
  // 2. CAT2-07: SSH option injection guard, `--` end-of-options, & `~/` expansion
  // -------------------------------------------------------------------------
  assert.throws(() =>
    m.remoteTarget({ host: '-oProxyCommand=evil', directory: '/tmp', os: 'linux' }),
  )
  assert.throws(() =>
    m.remoteTarget({ host: 'dev@example.com', directory: '/tmp', os: 'linux', sshConfig: '-oProxyCommand=evil' }),
  )
  assert.throws(() =>
    m.remoteTarget({ host: 'dev@example.com', directory: '/tmp', os: 'linux', identityFile: '-i/tmp/x' }),
  )
  assert.throws(() =>
    m.remoteTarget({ host: 'dev@example.com', directory: '/tmp', os: 'linux', knownHosts: '-oFoo=Bar' }),
  )

  const userSshDir = path.join(fakeUserHome, '.ssh')
  fs.mkdirSync(userSshDir, { recursive: true })
  fs.writeFileSync(path.join(userSshDir, 'custom_config'), 'Host fixture-box\n  HostName 127.0.0.1\n', { mode: 0o600 })
  fs.writeFileSync(path.join(userSshDir, 'id_test'), 'TEST-KEY-CONTENT\n', { mode: 0o600 })

  const sshHost = m.createCloudHost({
    name: 'SSH Home Expansion Host',
    host: 'djf@fixture-box',
    os: 'linux',
    port: 2222,
    defaultDirectory: remoteRoot,
    sshConfig: '~/.ssh/custom_config',
    identityFile: '~/.ssh/id_test',
  })

  // Verify expandHomePath falls back to os.homedir() cleanly even when process.env.HOME is unset (e.g. Windows)
  const savedHome = process.env.HOME
  try {
    delete process.env.HOME
    const expandedNoHome = m.expandHomePath('~/.ssh/custom_config')
    assert.ok(!expandedNoHome.includes('undefined'), 'expandHomePath must never produce undefined/ when HOME is unset')
    assert.equal(expandedNoHome, path.join(os.homedir(), '.ssh/custom_config'))
  } finally {
    process.env.HOME = savedHome
  }

  const creds = m.cloudHostCredentials(sshHost.id, true)
  const fps = await m.cloudHostFingerprints(sshHost.id)
  assert.equal(creds.files.identityFile.content.trim(), 'TEST-KEY-CONTENT')
  assert.equal(creds.files.sshConfig.path, path.join(userSshDir, 'custom_config'))
  assert.equal(fps.length, 1)

  const logs = readSshLogs()
  const sshG = logs.find((entry) => entry.tool === 'ssh' && entry.argv.includes('-G'))
  assert.ok(sshG, 'expected ssh -G invocation')
  assert.equal(sshG.argv.at(-2), '--', 'ssh -G must place -- immediately before host')
  assert.equal(sshG.argv.at(-1), 'djf@fixture-box')
  assert.ok(!sshG.argv.some((a) => a.includes('undefined')), 'expanded sshConfig must never use undefined HOME')

  const keyscan = logs.find((entry) => entry.tool === 'ssh-keyscan')
  assert.ok(keyscan, 'expected ssh-keyscan invocation')
  assert.equal(keyscan.argv.at(-2), '--', 'ssh-keyscan must place -- immediately before address')
  assert.equal(keyscan.argv.at(-1), 'fixture-box')
  await m.removeCloudHost(sshHost.id)
  console.log('PASS [CAT2-07]: SSH option injection blocked, `--` passed to ssh/ssh-keyscan, `~/` expanded via os.homedir()')

  // -------------------------------------------------------------------------
  // 3. CAT3-01: codexControlCwd returns APP_HOME for ALL remote targets
  // -------------------------------------------------------------------------
  assert.equal(
    m.codexControlCwd('/home/remote/linux-proj', { host: 'box', os: 'linux', directory: '/home/remote/linux-proj' }),
    m.APP_HOME,
  )
  assert.equal(
    m.codexControlCwd('/Users/remote/mac-proj', { host: 'mac', os: 'macos', directory: '/Users/remote/mac-proj' }),
    m.APP_HOME,
  )
  assert.equal(
    m.codexControlCwd('C:\\Users\\dev\\proj', { host: 'win', os: 'windows', directory: 'C:\\Users\\dev\\proj' }),
    m.APP_HOME,
  )
  assert.equal(m.codexControlCwd('/local/mac/proj', null), '/local/mac/proj')
  assert.equal(m.codexControlCwd('/local/mac/proj', undefined), '/local/mac/proj')
  console.log('PASS [CAT3-01]: codexControlCwd isolates Linux, macOS, and Windows remote paths to APP_HOME')

  // -------------------------------------------------------------------------
  // 4. CAT3-02: Cloud Native Session OS-aware path normalization & confinement
  // -------------------------------------------------------------------------
  assert.equal(m.sameRemotePath('windows', 'C:\\Users\\Dev\\Proj\\', 'c:/users/dev/proj'), true)
  assert.equal(m.sameRemotePath('windows', 'C:\\Users\\Dev\\Proj', 'D:\\Users\\Dev\\Proj'), false)
  assert.equal(m.isRemotePathInside('windows', 'C:\\Users\\Dev\\Proj', 'c:/users/dev/proj/sub/'), true)
  assert.equal(m.isRemotePathInside('windows', 'C:\\Users\\Dev\\Proj', 'C:\\Users\\Dev'), false)
  assert.equal(m.isRemotePathInside('windows', 'C:\\Users\\Dev\\Proj', 'C:\\Users\\Dev\\Proj2'), false)
  assert.equal(m.isRemotePathInside('windows', 'C:\\Users\\Dev\\Proj', 'D:\\Users\\Dev\\Proj\\sub'), false)
  assert.equal(m.isRemotePathInside('linux', '/remote/team/', '/remote/team/member'), true)
  assert.equal(m.isRemotePathInside('linux', '/remote/team', '/remote/team2'), false)
  assert.equal(m.isRemotePathInside('linux', '/remote/team', '/outside/other'), false)

  // End-to-end Claude session confinement & normalized bind read
  const claudeScopedRoot = path.join(remoteRoot, 'team-alpha')
  const claudeSubDir = path.join(claudeScopedRoot, 'sub')
  const claudeSiblingDir = path.join(remoteRoot, 'team-alpha-2')
  const claudeOutsideDir = path.join(temp, 'completely-outside')
  for (const d of [claudeScopedRoot, claudeSubDir, claudeSiblingDir, claudeOutsideDir]) {
    fs.mkdirSync(d, { recursive: true })
  }
  const claudeProjects = path.join(fakeUserHome, '.claude/projects/seat04')
  fs.mkdirSync(claudeProjects, { recursive: true })
  const idExact = '11111111-1111-4111-8111-111111111111'
  const idSub = '22222222-2222-4222-8222-222222222222'
  const idSibling = '33333333-3333-4333-8333-333333333333'
  const idOutside = '44444444-4444-4444-8444-444444444444'
  const writeClaudeJsonl = (sid, cwdVal, msg) => {
    fs.writeFileSync(
      path.join(claudeProjects, `${sid}.jsonl`),
      JSON.stringify({ type: 'user', cwd: cwdVal, message: { content: msg } }) +
        '\n' +
        JSON.stringify({ type: 'assistant', cwd: cwdVal, message: { content: [{ type: 'text', text: 'ack:' + msg }] } }) +
        '\n',
    )
  }
  writeClaudeJsonl(idExact, claudeScopedRoot + '/', 'exact-trailing-slash')
  writeClaudeJsonl(idSub, claudeSubDir, 'descendant-dir')
  writeClaudeJsonl(idSibling, claudeSiblingDir, 'sibling-leak')
  writeClaudeJsonl(idOutside, claudeOutsideDir, 'outside-leak')

  const nativeHost = m.createCloudHost({
    name: 'NativeFixture',
    host: 'fixture',
    os: 'linux',
    defaultDirectory: remoteRoot,
  })
  const listedScoped = await m.listCloudNativeSessions(nativeHost.id, 'claude', claudeScopedRoot)
  const listedIds = listedScoped.sessions.map((s) => s.id).sort()
  assert.deepEqual(
    listedIds,
    [idExact, idSub],
    'CAT3-02: listCloudNativeSessions must include normalized exact + descendant sessions and exclude sibling/outside dirs',
  )

  const fakeNativeCard = {
    id: 'emp_native_04',
    title: 'Native Emp',
    engine: 'claude',
    kind: 'cloud-native-worker',
    workspaceMode: 'cloud',
    hostId: nativeHost.id,
    cwd: claudeScopedRoot,
    createdAt: Date.now(),
  }
  m.updateStore((s) => {
    s.sessions.push(fakeNativeCard)
  })
  const itemsExact = await m.readCloudNativeSession(fakeNativeCard, idExact)
  assert.equal(itemsExact.length, 2, 'readCloudNativeSession must accept trailing-slash normalized match')
  await assert.rejects(
    () => m.readCloudNativeSession(fakeNativeCard, idSibling),
    /不一致/,
    'readCloudNativeSession must reject sibling directory session',
  )
  m.updateStore((s) => {
    s.sessions = s.sessions.filter((c) => c.id !== fakeNativeCard.id)
  })
  console.log('PASS [CAT3-02]: listCloudNativeSessions & readCloudNativeSession enforce normalized OS-aware confinement')

  // -------------------------------------------------------------------------
  // 5. CAT3-04: host.update evicts pools & host.remove blocks channel storage
  // -------------------------------------------------------------------------
  m.closeRemoteFiles()
  const poolTarget = m.cloudHostTarget(nativeHost.id)
  await m.remoteFiles('host-files-' + nativeHost.id, poolTarget, 'list', { path: '.' })
  await m.remoteFiles('asset-info-custom', poolTarget, 'list', { path: '.' })
  const execRes = await m.executeRemote(poolTarget, 'pwd', 10)
  assert.equal(execRes.exit_code, 0)
  assert.ok(m.remoteFilesPoolStats().entries >= 2, 'expected active remoteFiles pool entries before host.update')
  assert.ok(m.remoteExecPoolStats().pooled >= 1, 'expected active execPool entry before host.update')

  await callDomain('host.update', { id: nativeHost.id, patch: { name: 'NativeFixtureRenamed' } })
  assert.equal(m.remoteFilesPoolStats().entries, 0, 'CAT3-04: host.update must evict all remoteFiles pool entries for that host')
  assert.equal(m.remoteExecPoolStats().pooled, 0, 'CAT3-04: host.update must evict all execPool entries for that host')

  // Insert a channel + remote channel_storage row referencing nativeHost.id
  m.run(
    "INSERT INTO channels(id,name,kind,created_at,updated_at) VALUES('ch_seat04','Tech News','news',1,1)",
  )
  m.run(
    "INSERT INTO channel_storage(channel_id,config,updated_at) VALUES('ch_seat04',?,1)",
    JSON.stringify({ kind: 'remote', hostId: nativeHost.id, directory: remoteRoot }),
  )
  await assert.rejects(
    () => callDomain('host.remove', { id: nativeHost.id }),
    /channel/i,
    'CAT3-04: host.remove must reject a host referenced by channel_storage',
  )
  m.run("DELETE FROM channel_storage WHERE channel_id='ch_seat04'")

  // Also test global archive `content_storage` metadata reference
  m.run(
    "INSERT INTO metadata(key,value) VALUES('content_storage',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    JSON.stringify({ collectorId: 'col_1', hostId: nativeHost.id, directory: remoteRoot }),
  )
  await assert.rejects(
    () => callDomain('host.remove', { id: nativeHost.id }),
    /channel/i,
    'CAT3-04: host.remove must reject a host referenced by global content_storage',
  )
  m.run("DELETE FROM metadata WHERE key='content_storage'")
  console.log('PASS [CAT3-04]: host.update evicts all connections/execPool entries and host.remove blocks channel storage hosts')

  // -------------------------------------------------------------------------
  // 6. CAT3-06: resolveEmployeeWorkspace re-roots cross-drive Windows paths
  // -------------------------------------------------------------------------
  const winHost = m.createCloudHost({
    name: 'WindowsFixture',
    host: 'win-fixture',
    os: 'windows',
    defaultDirectory: 'C:\\Users\\dev',
  })
  const resolvedWin = await m.resolveEmployeeWorkspace(m.readStore(), {
    title: 'WinCrossDrive',
    workspaceMode: 'cloud',
    hostId: winHost.id,
    directoryMode: 'bind',
    remoteDir: 'C:\\Users\\dev',
    cwd: 'D:\\repos\\proj',
  })
  assert.equal(resolvedWin.cwd, 'D:\\repos\\proj')
  assert.equal(resolvedWin.remoteRoot, 'D:\\repos\\proj')
  console.log('PASS [CAT3-06]: resolveEmployeeWorkspace cleanly re-roots cross-drive Windows paths (C:\\ -> D:\\)')

  // -------------------------------------------------------------------------
  // 7. CAT3-07 & CAT3-15: removeEmployeeWorkspace (standalone root + ancestor protection) & askpass cleanup
  // -------------------------------------------------------------------------
  const standaloneDir = path.join(remoteStandalone, 'dedicated-emp')
  fs.mkdirSync(path.join(standaloneDir, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(standaloneDir, 'sub/work.txt'), 'hello')

  const standaloneEmp = {
    id: 'emp_standalone_04',
    title: 'Standalone Remote',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: nativeHost.id,
    remoteRoot: standaloneDir,
    cwd: standaloneDir,
    createdAt: Date.now(),
  }
  const ancestorRemoteDir = path.join(temp, 'remote-ancestor')
  const childRemoteDir = path.join(ancestorRemoteDir, 'nested-protected-emp')
  fs.mkdirSync(childRemoteDir, { recursive: true })
  const ancestorEmp = {
    id: 'emp_ancestor_04',
    title: 'Ancestor Remote',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: nativeHost.id,
    remoteRoot: ancestorRemoteDir,
    cwd: ancestorRemoteDir,
    createdAt: Date.now(),
  }
  const childEmp = {
    id: 'emp_child_04',
    title: 'Child Remote',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: nativeHost.id,
    remoteRoot: childRemoteDir,
    cwd: childRemoteDir,
    createdAt: Date.now(),
  }
  const hostDefaultEmp = {
    id: 'emp_host_default_04',
    title: 'Host Default Bound',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: nativeHost.id,
    remoteRoot: remoteRoot,
    cwd: remoteRoot,
    createdAt: Date.now(),
  }

  // Local ancestor protection via symlink alias
  const localParentDir = path.join(workspacesRoot, 'local-parent')
  const localChildDir = path.join(localParentDir, 'local-child')
  fs.mkdirSync(localChildDir, { recursive: true })
  const localParentAlias = path.join(temp, 'local-parent-symlink-parent')
  fs.mkdirSync(localParentAlias, { recursive: true })
  const symlinkedParentRef = path.join(localParentAlias, 'alias')
  fs.symlinkSync(localParentDir, symlinkedParentRef)

  const localAncestorEmp = {
    id: 'emp_local_ancestor_04',
    title: 'Local Ancestor',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'local',
    cwd: localParentDir,
    createdAt: Date.now(),
  }
  const localChildEmp = {
    id: 'emp_local_child_04',
    title: 'Local Child',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'local',
    cwd: path.join(symlinkedParentRef, 'local-child'),
    createdAt: Date.now(),
  }

  m.updateStore((s) => {
    s.sessions.push(
      standaloneEmp,
      ancestorEmp,
      childEmp,
      hostDefaultEmp,
      localAncestorEmp,
      localChildEmp,
    )
  })

  // CAT3-07: Removing standalone remote employee where card.cwd === card.remoteRoot succeeds!
  const removedStandalone = await m.removeEmployeeWorkspace(standaloneEmp.id, false)
  assert.equal(removedStandalone.removed, true)
  assert.equal(fs.existsSync(standaloneDir), false, 'CAT3-07: standalone remote workspace (cwd === remoteRoot) must be deleted')

  // CAT3-15: Deleting remote ancestor of another employee's workspace is blocked!
  await assert.rejects(
    () => m.removeEmployeeWorkspace(ancestorEmp.id, false),
    /其他员工/,
    'CAT3-15: remote ancestor of another employee workspace must be protected',
  )
  assert.equal(fs.existsSync(childRemoteDir), true)

  // CAT3-15: Deleting host.defaultDirectory is blocked!
  await assert.rejects(
    () => m.removeEmployeeWorkspace(hostDefaultEmp.id, false),
    /其他员工|Team/,
    'CAT3-15: CloudHost defaultDirectory must never be deleted by removeEmployeeWorkspace',
  )
  assert.equal(fs.existsSync(remoteRoot), true)

  // CAT3-15: Deleting local ancestor when child uses a symlinked alias path is blocked!
  await assert.rejects(
    () => m.removeEmployeeWorkspace(localAncestorEmp.id, false),
    /其他员工/,
    'CAT3-15: local ancestor of a symlinked-path child workspace must be protected',
  )
  assert.equal(fs.existsSync(localChildDir), true)

  m.updateStore((s) => {
    s.sessions = []
  })

  // CAT3-15: removeCloudHost cleans askpass-<id>-*.exe and .exe.json without touching askpass-<id>-sub-*.exe
  const cloudHostsDir = path.join(stateHome, 'cloud-hosts')
  const siblingPrefixHost = m.createCloudHost({
    name: 'PrefixSibling',
    host: 'win-fixture',
    os: 'windows',
    defaultDirectory: 'C:\\Users\\dev',
  })
  // Force deterministic files for winHost.id and a hypothetical `${winHost.id}-extra`
  const extraHost = m.createCloudHost({
    name: 'ExtraHost',
    host: 'win-fixture',
    os: 'windows',
    defaultDirectory: 'C:\\Users\\dev2',
  })
  // Simulate askpass artifacts
  const exe1 = path.join(cloudHostsDir, `askpass-${winHost.id}-0123456789abcdef.exe`)
  const json1 = `${exe1}.json`
  const py1 = path.join(cloudHostsDir, `askpass-${winHost.id}.py`)
  const otherExe = path.join(cloudHostsDir, `askpass-${extraHost.id}-0123456789abcdef.exe`)
  for (const f of [exe1, json1, py1, otherExe]) fs.writeFileSync(f, 'stub')

  await callDomain('host.remove', { id: winHost.id })
  assert.equal(fs.existsSync(exe1), false, 'askpass-<id>-<hash>.exe must be removed')
  assert.equal(fs.existsSync(json1), false, 'askpass-<id>-<hash>.exe.json must be removed')
  assert.equal(fs.existsSync(py1), false, 'askpass-<id>.py must be removed')
  assert.equal(fs.existsSync(otherExe), true, 'other host askpass executable must remain untouched')

  // Also test windowsAskpass stale .json refresh & pre-existing binary/helper race tolerance using fake SystemRoot csc.exe
  const fakeWinRoot = path.join(temp, 'fake-windows')
  const fakeCscDir = path.join(fakeWinRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
  fs.mkdirSync(fakeCscDir, { recursive: true })
  fs.writeFileSync(
    path.join(fakeCscDir, 'csc.exe'),
    `#!/usr/bin/env python3
import sys
out = [a[5:] for a in sys.argv[1:] if a.startswith('/out:')][0]
open(out, 'wb').write(b'MZ-FAKE-ASKPASS')
`,
    { mode: 0o755 },
  )
  process.env.SystemRoot = fakeWinRoot
  const helperExe = m.windowsAskpass(siblingPrefixHost.id)
  const helperJson = `${helperExe}.json`
  assert.equal(fs.existsSync(helperExe), true)
  assert.equal(JSON.parse(fs.readFileSync(helperJson, 'utf8')).endpoint, m.SOCKET_PATH)
  // Tamper endpoint in .exe.json to simulate stale SOCKET_PATH from an old session, then call windowsAskpass again
  fs.writeFileSync(helperJson, JSON.stringify({ endpoint: '/stale/old.sock', tokenFile: '/stale/token', hostId: siblingPrefixHost.id }))
  m.windowsAskpass(siblingPrefixHost.id)
  const refreshedCfg = JSON.parse(fs.readFileSync(helperJson, 'utf8'))
  assert.equal(refreshedCfg.endpoint, m.SOCKET_PATH, 'CAT3-15: windowsAskpass must refresh stale endpoint in .exe.json')

  await callDomain('host.remove', { id: siblingPrefixHost.id })
  assert.equal(fs.existsSync(helperExe), false)
  assert.equal(fs.existsSync(helperJson), false)
  await callDomain('host.remove', { id: extraHost.id })
  console.log('PASS [CAT3-07 & CAT3-15]: standalone workspace removal, ancestor protection, and Windows askpass lifecycle verified')

  // -------------------------------------------------------------------------
  // 8. CAT3-11: RemoteFiles circuit-breaker resists late replies + openTunnelTools restores cwd
  // -------------------------------------------------------------------------
  const slowServerScript = path.join(temp, 'slow-rpc-server.py')
  fs.writeFileSync(
    slowServerScript,
    `import json, sys, threading, time
for raw in sys.stdin:
    req = json.loads(raw)
    rid = req.get('id')
    method = req.get('method')
    if method == 'initialize':
        print(json.dumps({'jsonrpc': '2.0', 'id': rid, 'result': {'ok': True}}), flush=True)
    elif method == 'slow':
        # Reply late AFTER Node's 60ms timeout has already fired, plus emit a notification
        def late(late_id):
            time.sleep(0.14)
            try:
                print(json.dumps({'jsonrpc': '2.0', 'method': 'notifications/progress', 'params': {}}), flush=True)
                print(json.dumps({'jsonrpc': '2.0', 'id': late_id, 'result': {'late': True}}), flush=True)
            except Exception:
                pass
        threading.Thread(target=late, args=(rid,), daemon=True).start()
`,
  )
  const rf = new m.RemoteFiles({
    cwd: temp,
    args: [],
    instructions: '',
    server: { command: 'python3', args: ['-u', slowServerScript] },
  })
  await rf.ready

  // Timeout #1
  await assert.rejects(() => rf.request('slow', {}, 60), (err) => err.code === 'TUNNEL_REQUEST_TIMEOUT')
  assert.equal(rf.consecutiveTimeouts, 1)
  // Wait 200ms so the late reply for request #1 + notification arrive on stdout!
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(
    rf.consecutiveTimeouts,
    1,
    'CAT3-11: late JSON-RPC reply for an already-timed-out ID must NOT reset consecutiveTimeouts',
  )
  // Timeout #2
  await assert.rejects(() => rf.request('slow', {}, 60), (err) => err.code === 'TUNNEL_REQUEST_TIMEOUT')
  assert.equal(rf.consecutiveTimeouts, 2)
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(rf.consecutiveTimeouts, 2)
  // Timeout #3 -> circuit opens!
  await assert.rejects(() => rf.request('slow', {}, 60), (err) => err.code === 'TUNNEL_CIRCUIT_OPEN')
  assert.equal(rf.isAlive(), false, 'RemoteFiles must close when circuit breaker opens on 3rd consecutive timeout')

  // Also test openTunnelTools cwd preservation across abort/reconnect
  const toolsDir = path.join(remoteRoot, 'tunnel-tools-cwd')
  fs.mkdirSync(toolsDir, { recursive: true })
  const launch = await m.prepareRemote('seat04-tools', 'codex', {
    ...m.cloudHostTarget(nativeHost.id),
    directory: toolsDir,
  })
  const tunnelTools = await m.openTunnelTools(launch)
  try {
    const cdReply = await tunnelTools.call('execute', { command: 'mkdir -p deep/sub && cd deep/sub && pwd', timeout: 10 })
    const cdParsed = JSON.parse(cdReply.content[0].text)
    const expectedSubCwd = fs.realpathSync(path.join(toolsDir, 'deep/sub'))
    assert.equal(cdParsed.cwd, expectedSubCwd)

    // Abort an in-flight command so openTunnelTools tears down the current RemoteFiles process
    const abortCtrl = new AbortController()
    const abortedCall = tunnelTools.call('execute', { command: 'sleep 10', timeout: 15 }, abortCtrl.signal)
    setTimeout(() => abortCtrl.abort(), 120)
    await assert.rejects(() => abortedCall)

    // Next call spawns a brand-new RemoteFiles connection and must restore cwd to `deep/sub`!
    const afterReconnect = await tunnelTools.call('execute', { command: 'pwd', timeout: 10 })
    const afterParsed = JSON.parse(afterReconnect.content[0].text)
    assert.equal(
      afterParsed.cwd,
      expectedSubCwd,
      'CAT3-11: openTunnelTools must restore last observed cwd on replacement RemoteFiles client',
    )
    await tunnelTools.call('write_file', { path: 'restored.txt', content: 'survived-reconnect' })
    assert.equal(fs.readFileSync(path.join(expectedSubCwd, 'restored.txt'), 'utf8'), 'survived-reconnect')
  } finally {
    tunnelTools.close()
  }
  console.log('PASS [CAT3-11]: RemoteFiles circuit-breaker ignores late replies & openTunnelTools restores cwd on reconnect')

  // -------------------------------------------------------------------------
  // 9. CAT3-12: downloadChunk with modifiedAt issues 1 copy-read call (no copy-info)
  // -------------------------------------------------------------------------
  const spyOps = []
  const payloadBuf = Buffer.from('AEXUS-SEAT-04-SINGLE-RPC-DOWNLOAD-PAYLOAD')
  const spyEndpoint = {
    root: '/virtual',
    path: 'report.bin',
    read: async (operation, args) => {
      spyOps.push(operation)
      if (operation === 'copy-info') {
        return {
          exists: true,
          regular: true,
          directory: false,
          symlink: false,
          bytes: payloadBuf.length,
          modifiedAt: 1700000123000,
        }
      }
      if (operation === 'copy-read') {
        const slice = payloadBuf.subarray(args.offset, args.offset + args.length)
        return { data: slice.toString('base64'), bytes: slice.length }
      }
      throw new Error('Unexpected op: ' + operation)
    },
  }
  const singleChunk = await asOperator(() => m.downloadChunk(spyEndpoint, 0, 1700000123000))
  assert.deepEqual(
    spyOps,
    ['copy-read'],
    'CAT3-12: downloadChunk with modifiedAt must issue exactly 1 copy-read RPC and 0 copy-info RPCs',
  )
  assert.equal(Buffer.from(singleChunk.data, 'base64').toString(), payloadBuf.toString())
  assert.equal(singleChunk.totalBytes, payloadBuf.length)

  // Multi-chunk saveDownload over remote SSH fixture: 600 KiB = 3 chunks -> only 2 copy-info calls (start + final verify), not 5!
  const multiOps = []
  const bigBuf = Buffer.alloc(600 * 1024, 0x61)
  const multiEndpoint = {
    root: '/virtual',
    path: 'big.bin',
    read: async (operation, args) => {
      multiOps.push(operation)
      if (operation === 'copy-info') {
        return { exists: true, regular: true, directory: false, symlink: false, bytes: bigBuf.length, modifiedAt: 1700000999000, version: 'v1' }
      }
      if (operation === 'copy-read') {
        const slice = bigBuf.subarray(args.offset, args.offset + args.length)
        return { data: slice.toString('base64'), bytes: slice.length }
      }
      throw new Error('Unexpected op: ' + operation)
    },
  }
  const destPath = path.join(temp, 'downloaded-big.bin')
  await asOperator(() => m.saveDownload(multiEndpoint, destPath))
  assert.equal(fs.readFileSync(destPath).length, bigBuf.length)
  assert.deepEqual(
    multiOps,
    ['copy-info', 'copy-read', 'copy-read', 'copy-read', 'copy-info'],
    'CAT3-12: 3-chunk saveDownload must execute 2 boundary copy-info calls + 3 copy-read calls (no per-chunk copy-info)',
  )
  console.log('PASS [CAT3-12]: downloadChunk & saveDownload eliminate per-chunk copy-info round trips')

  // -------------------------------------------------------------------------
  // 10. CAT3-13: openCodexExecutor catches synchronous connection errors cleanly (closes WS 1011, zero crash)
  // -------------------------------------------------------------------------
  const brokenExecutor = await m.openCodexExecutor({
    host: 'fixture',
    os: 'linux',
    directory: remoteRoot,
    identityFile: path.join(temp, 'non-existent-identity-key'),
  })
  try {
    const closeEvent = await new Promise((resolve, reject) => {
      const ws = new WebSocket(brokenExecutor.url)
      const timer = setTimeout(() => reject(new Error('WS close timed out')), 5000)
      ws.on('close', (code, reason) => {
        clearTimeout(timer)
        resolve({ code, reason: reason.toString() })
      })
      ws.on('error', () => {
        /* expected when server closes 1011 immediately */
      })
    })
    assert.equal(closeEvent.code, 1011, 'CAT3-13: openCodexExecutor must close WS with 1011 on spawn/config throw')
    assert.match(brokenExecutor.error(), /不存在/)
  } finally {
    await brokenExecutor.close()
  }
  console.log('PASS [CAT3-13]: openCodexExecutor catches synchronous WS connection errors cleanly with 1011')

  // -------------------------------------------------------------------------
  // 11. End-to-End 0.58.1 Cloud Host Trust, Remote PTY Terminal, Offline Delete Safety & Local<->Remote Transfers
  // -------------------------------------------------------------------------
  // 11a. Password encryption & fingerprint trust
  const pwHost = await callDomain('host.create', {
    name: 'EncryptedPwHost',
    host: 'fixture',
    os: 'linux',
    defaultDirectory: remoteRoot,
    password: 'super-secret-seat04-password',
  })
  assert.equal(pwHost.hasPassword, true)
  assert.ok(!JSON.stringify(pwHost).includes('super-secret-seat04-password'))
  assert.ok(
    !fs.readFileSync(path.join(stateHome, 'cloud-hosts/hosts.json'), 'utf8').includes('super-secret-seat04-password'),
  )
  const decrypted = await callDomain('host.credentials', { id: pwHost.id, files: false })
  assert.equal(decrypted.password, 'super-secret-seat04-password')
  const hostFps = await callDomain('host.fingerprints', { id: pwHost.id })
  assert.equal(hostFps.length, 1)
  await assert.rejects(() => m.trustCloudHostFingerprint(pwHost.id, 'SHA256:invalid'))
  const knownHostsFile = await m.trustCloudHostFingerprint(pwHost.id, hostFps[0].fingerprint)
  assert.equal(fs.existsSync(knownHostsFile), true)
  await callDomain('host.remove', { id: pwHost.id })

  // 11b. Remote SSH PTY terminal open/input/resize/output/close
  const ptyWorkDir = path.join(remoteRoot, 'pty-verify')
  fs.mkdirSync(ptyWorkDir, { recursive: true })
  const term = m.openHostTerminal(nativeHost.id, ptyWorkDir, 100, 24)
  assert.equal(term.running, true)
  await m.inputTerminal(term.id, 'pwd > pty-cwd.txt; printf SEAT04_PTY_OK\n')
  for (let i = 0; i < 80 && !fs.existsSync(path.join(ptyWorkDir, 'pty-cwd.txt')); i++) {
    await new Promise((r) => setTimeout(r, 40))
  }
  assert.equal(fs.readFileSync(path.join(ptyWorkDir, 'pty-cwd.txt'), 'utf8').trim(), ptyWorkDir)
  m.resizeTerminal(term.id, 120, 32)
  const termOut = await m.waitTerminalOutput(term.id, 0, 200)
  assert.ok(termOut.cursor > 0)
  await m.closeHostTerminals(nativeHost.id)
  assert.equal(m.hostTerminals(nativeHost.id).length, 0)

  // 11c. Local <-> Remote chunked transfers, .aexus-bot exclusion, symlink escape rejection
  const transferLocalRoot = path.join(temp, 'transfer-local')
  const transferRemoteRoot = path.join(remoteRoot, 'transfer-remote')
  fs.mkdirSync(path.join(transferLocalRoot, 'pkg', '.aexus-bot'), { recursive: true })
  fs.mkdirSync(transferRemoteRoot, { recursive: true })
  const sampleBytes = Buffer.alloc(600 * 1024, 0x5a)
  fs.writeFileSync(path.join(transferLocalRoot, 'pkg', 'data.bin'), sampleBytes)
  fs.writeFileSync(path.join(transferLocalRoot, 'pkg', '.aexus-bot', 'secret'), 'do-not-copy')

  const waitTransfer = async (jobId) => {
    for (let i = 0; i < 200; i++) {
      const job = m.getTransfer(jobId)
      if (['completed', 'failed', 'cancelled'].includes(job.state)) return job
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('Transfer timed out: ' + jobId)
  }

  const remoteTargetForTransfer = { ...m.cloudHostTarget(nativeHost.id), directory: transferRemoteRoot }
  const jobUp = m.startTransfer(
    { local: true, path: 'pkg' },
    { hostId: nativeHost.id, path: '.' },
    { root: transferLocalRoot, path: 'pkg' },
    { root: transferRemoteRoot, path: '.', remote: remoteTargetForTransfer },
  )
  const finishedUp = await waitTransfer(jobUp.id)
  assert.equal(finishedUp.state, 'completed', finishedUp.error)
  assert.equal(fs.readFileSync(path.join(transferRemoteRoot, 'pkg', 'data.bin')).equals(sampleBytes), true)
  assert.equal(fs.existsSync(path.join(transferRemoteRoot, 'pkg', '.aexus-bot')), false, '.aexus-bot metadata excluded from transfer')

  // Symlink escape rejected during transfer
  fs.symlinkSync(outsideSecretDir, path.join(transferLocalRoot, 'escape-sym'))
  const jobSym = m.startTransfer(
    { local: true, path: 'escape-sym' },
    { hostId: nativeHost.id, path: '.' },
    { root: transferLocalRoot, path: 'escape-sym' },
    { root: transferRemoteRoot, path: '.', remote: remoteTargetForTransfer },
  )
  const finishedSym = await waitTransfer(jobSym.id)
  assert.equal(finishedSym.state, 'failed', 'symlink source must fail transfer cleanly')
  console.log('PASS [E2E-0.58.1]: Cloud Host encrypted secrets/trust, remote SSH PTY, and chunked local<->remote transfers verified')

  await callDomain('host.remove', { id: nativeHost.id })
  console.log('ALL SEAT-04 REGRESSION TESTS PASSED')
} finally {
  await m.closeTerminals()
  await m.closeTransfers()
  m.closeRemoteFiles()
  m.closeChannelStore()
  fs.rmSync(temp, { recursive: true, force: true })
}
