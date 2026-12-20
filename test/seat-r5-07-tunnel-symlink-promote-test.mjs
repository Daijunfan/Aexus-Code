// Round 5 Seat 07 regression suite: Tunnel Symlink Safety, Remote Promote, Atomic Write & Win PATH (R5-TNL-01..05, R5-MIG-03)
// Runs in an isolated temporary AEXUS_BOT_HOME with a deterministic local loopback SSH fixture (zero live hosts, zero model calls, zero UI windows).

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r5-07-')))

const binDir = path.join(temp, 'bin')
const stateHome = path.join(temp, 'state-home')
const workspacesRoot = path.join(temp, 'workspaces')
const remoteDefaultDir = path.join(temp, 'remote-default')
const remoteStandaloneContainer = path.join(temp, 'remote-standalone')

for (const dir of [binDir, stateHome, workspacesRoot, remoteDefaultDir, remoteStandaloneContainer]) {
  fs.mkdirSync(dir, { recursive: true })
}

const offlineFlag = path.join(temp, 'ssh-offline')
fs.writeFileSync(
  path.join(binDir, 'ssh'),
  `#!/usr/bin/env python3
import os, sys
if os.path.exists(${JSON.stringify(offlineFlag)}):
    sys.stderr.write("ssh: connect to host fixture port 22: Connection refused\\n")
    sys.exit(255)
args = sys.argv[1:]
if '-G' in args:
    print('hostname ' + args[-1])
    print('user test')
    print('port 22')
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

fs.writeFileSync(path.join(stateHome, 'control.token'), 'seat-r5-07-test-token\n', { mode: 0o600 })

const entryFile = path.join(temp, 'seat-r5-07-entry.ts')
const bundleFile = path.join(temp, 'seat-r5-07-bundle.cjs')
fs.writeFileSync(
  entryFile,
  `export * as tunnel from ${JSON.stringify(path.join(root, 'src/main/tunnel.ts'))}
export { createCloudHost, cloudHostTarget } from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}
export { removeEmployeeWorkspace } from ${JSON.stringify(path.join(root, 'src/main/employee-workspace-removal.ts'))}
export { updateStore } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}
export { closeChannelStore } from ${JSON.stringify(path.join(root, 'src/main/channel-store.ts'))}
`,
)

await build({
  entryPoints: [entryFile],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundleFile,
  external: ['electron', 'better-sqlite3'],
  logLevel: 'silent',
})

const require = createRequire(import.meta.url)
const m = require(bundleFile)

const remoteOs = process.platform === 'darwin' ? 'macos' : 'linux'

try {
  const host = m.createCloudHost({
    name: 'LoopbackR5Seat07',
    host: 'fixture',
    os: remoteOs,
    defaultDirectory: remoteDefaultDir,
  })
  const connId = m.tunnel.hostConnectionId(host.id)

  // -------------------------------------------------------------------------
  // 1. R5-TNL-01: Symlinked remote workspace root (!parentBase and parentBase) & dangling symlink refusal
  // -------------------------------------------------------------------------
  const protectedVictimDir = path.join(temp, 'victim-real-folder')
  fs.mkdirSync(protectedVictimDir, { recursive: true })
  fs.writeFileSync(path.join(protectedVictimDir, 'secret-keep.txt'), 'NEVER_DELETE_TARGET')

  const standaloneSymlinkCwd = path.join(remoteStandaloneContainer, 'emp-symlink-root')
  fs.symlinkSync(protectedVictimDir, standaloneSymlinkCwd, 'dir')

  const childSymlinkCwd = path.join(remoteDefaultDir, 'child-symlink-emp')
  fs.symlinkSync(protectedVictimDir, childSymlinkCwd, 'dir')

  const danglingSymlinkCwd = path.join(remoteStandaloneContainer, 'emp-dangling-root')
  fs.symlinkSync(path.join(temp, 'missing-symlink-target'), danglingSymlinkCwd, 'dir')

  const symRootEmp = {
    id: 'emp_r5_sym_root',
    title: 'Symlink Root Remote',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: host.id,
    remoteRoot: standaloneSymlinkCwd,
    cwd: standaloneSymlinkCwd,
    createdAt: Date.now(),
  }
  const symChildEmp = {
    id: 'emp_r5_sym_child',
    title: 'Symlink Child Remote',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: host.id,
    remoteRoot: remoteDefaultDir,
    cwd: childSymlinkCwd,
    createdAt: Date.now(),
  }
  const danglingRootEmp = {
    id: 'emp_r5_dangling_root',
    title: 'Dangling Symlink Root Remote',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: host.id,
    remoteRoot: danglingSymlinkCwd,
    cwd: danglingSymlinkCwd,
    createdAt: Date.now(),
  }

  const internalVictimDir = path.join(remoteDefaultDir, 'internal-victim')
  fs.mkdirSync(internalVictimDir, { recursive: true })
  fs.writeFileSync(path.join(internalVictimDir, 'internal-keep.txt'), 'INTERNAL_DO_NOT_DELETE')
  const childInternalSymlinkCwd = path.join(remoteDefaultDir, 'child-internal-symlink')
  fs.symlinkSync('internal-victim', childInternalSymlinkCwd, 'dir')

  const symInternalChildEmp = {
    id: 'emp_r5_sym_internal_child',
    title: 'Symlink Internal Child Remote',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: host.id,
    remoteRoot: remoteDefaultDir,
    cwd: childInternalSymlinkCwd,
    createdAt: Date.now(),
  }

  m.updateStore((s) => {
    s.sessions.push(symRootEmp, symChildEmp, symInternalChildEmp, danglingRootEmp)
  })

  for (const preview of [true, false]) {
    await assert.rejects(
      () => m.removeEmployeeWorkspace(symRootEmp.id, preview),
      /普通文件夹/,
      `standalone symlinked remote root must be rejected (preview=${preview})`,
    )
    await assert.rejects(
      () => m.removeEmployeeWorkspace(symChildEmp.id, preview),
      /软链接超出工作目录|普通文件夹/,
      `child external symlinked remote workspace must be rejected (preview=${preview})`,
    )
    await assert.rejects(
      () => m.removeEmployeeWorkspace(symInternalChildEmp.id, preview),
      /普通文件夹/,
      `child internal symlinked remote workspace must be rejected (preview=${preview})`,
    )
    await assert.rejects(
      () => m.removeEmployeeWorkspace(danglingRootEmp.id, preview),
      /普通文件夹/,
      `dangling symlinked remote root must be rejected (preview=${preview})`,
    )
  }

  assert.equal(fs.lstatSync(standaloneSymlinkCwd).isSymbolicLink(), true)
  assert.equal(fs.readFileSync(path.join(protectedVictimDir, 'secret-keep.txt'), 'utf8'), 'NEVER_DELETE_TARGET')
  assert.equal(fs.readFileSync(path.join(internalVictimDir, 'internal-keep.txt'), 'utf8'), 'INTERNAL_DO_NOT_DELETE')
  assert.equal(
    fs.readdirSync(protectedVictimDir).filter((n) => n.startsWith('.aexus-bot-tmp-')).length,
    0,
    'remote.py serve() must not leak temp dirs inside symlink target',
  )
  console.log('PASS [1]: R5-TNL-01 symlinked & dangling remote workspace roots rejected without touching target')

  // -------------------------------------------------------------------------
  // 2. R5-TNL-01: Already-deleted remote !parentBase workspace returns { removed: false } while live check still errors
  // -------------------------------------------------------------------------
  const vanishedStandaloneCwd = path.join(remoteStandaloneContainer, 'already-deleted-emp')
  const vanishedEmp = {
    id: 'emp_r5_vanished_root',
    title: 'Already Deleted Standalone',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: host.id,
    remoteRoot: vanishedStandaloneCwd,
    cwd: vanishedStandaloneCwd,
    createdAt: Date.now(),
  }
  m.updateStore((s) => {
    s.sessions.push(vanishedEmp)
  })

  const previewMissing = await m.removeEmployeeWorkspace(vanishedEmp.id, true)
  assert.equal(previewMissing.removed, false)
  const removedMissing = await m.removeEmployeeWorkspace(vanishedEmp.id, false)
  assert.equal(removedMissing.removed, false)

  // Live checkRemote on missing directory is NOT weakened
  await assert.rejects(
    () => m.tunnel.checkRemote(m.cloudHostTarget(host.id, vanishedStandaloneCwd)),
    /云端工作目录不存在|Target working directory does not exist/,
  )

  // Offline SSH still rejects instead of falsely returning { removed: false }
  const liveStandaloneCwd = path.join(remoteStandaloneContainer, 'live-standalone-emp')
  fs.mkdirSync(liveStandaloneCwd, { recursive: true })
  fs.writeFileSync(path.join(liveStandaloneCwd, 'work.txt'), 'alive')
  const liveStandaloneEmp = {
    id: 'emp_r5_live_standalone',
    title: 'Live Standalone',
    engine: 'codex',
    kind: 'worker',
    workspaceMode: 'cloud',
    hostId: host.id,
    remoteRoot: liveStandaloneCwd,
    cwd: liveStandaloneCwd,
    createdAt: Date.now(),
  }
  m.updateStore((s) => {
    s.sessions.push(liveStandaloneEmp)
  })
  fs.writeFileSync(offlineFlag, '1')
  try {
    await assert.rejects(() => m.removeEmployeeWorkspace(liveStandaloneEmp.id, false))
    assert.equal(fs.existsSync(path.join(liveStandaloneCwd, 'work.txt')), true)
  } finally {
    fs.rmSync(offlineFlag, { force: true })
  }
  const removedLive = await m.removeEmployeeWorkspace(liveStandaloneEmp.id, false)
  assert.equal(removedLive.removed, true)
  assert.equal(fs.existsSync(liveStandaloneCwd), false)
  console.log('PASS [2]: R5-TNL-01 missing remote !parentBase returns { removed: false } while preserving live & offline errors')

  // -------------------------------------------------------------------------
  // 3. R5-TNL-02: Remote channel-promote-stage bind conflict preflight & data preservation over SSH
  // -------------------------------------------------------------------------
  const channelContainer = path.join(temp, 'remote-channels')
  const stageName = '.aexus-channel-migrate-22222222-2222-4222-8222-222222222222'
  const stageDir = path.join(channelContainer, stageName)
  const bindDir = path.join(channelContainer, 'bound-feed')
  fs.mkdirSync(path.join(stageDir, '.aexus-channel'), { recursive: true })
  fs.mkdirSync(path.join(stageDir, 'posts'), { recursive: true })
  fs.writeFileSync(path.join(stageDir, '.aexus-channel', 'manifest.json'), '{"stage":true}')
  fs.writeFileSync(path.join(stageDir, 'posts', 'item1.json'), '{"id":1}')
  fs.writeFileSync(path.join(stageDir, 'posts', 'dangling-collide.json'), '{"id":2}')

  fs.mkdirSync(path.join(bindDir, '.aexus-channel'), { recursive: true })
  fs.mkdirSync(path.join(bindDir, 'posts'), { recursive: true })
  fs.writeFileSync(path.join(bindDir, '.aexus-channel', 'manifest.json'), '{"old":true}')
  fs.writeFileSync(path.join(bindDir, 'keep.md'), '# Keep')
  fs.symlinkSync('missing-target', path.join(bindDir, 'posts', 'dangling-collide.json'))

  const chTarget = m.cloudHostTarget(host.id, channelContainer)
  await assert.rejects(
    () =>
      m.tunnel.remoteFiles(connId, chTarget, 'channel-promote-stage', {
        stagePath: stageName,
        targetPath: 'bound-feed',
        mode: 'bind',
        allowManagedChannel: true,
      }),
    /conflicting entry: posts\/dangling-collide\.json/,
  )
  assert.equal(fs.readFileSync(path.join(bindDir, '.aexus-channel', 'manifest.json'), 'utf8'), '{"old":true}')
  assert.equal(fs.readFileSync(path.join(stageDir, 'posts', 'item1.json'), 'utf8'), '{"id":1}')
  assert.equal(fs.readFileSync(path.join(stageDir, 'posts', 'dangling-collide.json'), 'utf8'), '{"id":2}')

  fs.unlinkSync(path.join(bindDir, 'posts', 'dangling-collide.json'))
  const promoted = await m.tunnel.remoteFiles(connId, chTarget, 'channel-promote-stage', {
    stagePath: stageName,
    targetPath: 'bound-feed',
    mode: 'bind',
    allowManagedChannel: true,
  })
  assert.equal(promoted.promoted, true)
  assert.equal(fs.existsSync(stageDir), false)
  assert.equal(fs.readFileSync(path.join(bindDir, '.aexus-channel', 'manifest.json'), 'utf8'), '{"stage":true}')
  assert.equal(fs.readFileSync(path.join(bindDir, 'posts', 'item1.json'), 'utf8'), '{"id":1}')
  assert.equal(fs.readFileSync(path.join(bindDir, 'posts', 'dangling-collide.json'), 'utf8'), '{"id":2}')
  assert.equal(fs.readFileSync(path.join(bindDir, 'keep.md'), 'utf8'), '# Keep')
  console.log('PASS [3]: R5-TNL-02 remote channel-promote-stage bind preflight & promotion verified over SSH')

  // -------------------------------------------------------------------------
  // 4. R5-TNL-03 & R5-TNL-05 & R5-MIG-03: Remote atomic write (create=True) & list migrationLink filtering over SSH
  // -------------------------------------------------------------------------
  const empWs = path.join(remoteDefaultDir, 'atomic-and-aliases')
  fs.mkdirSync(path.join(empWs, '旧文档'), { recursive: true })
  fs.writeFileSync(path.join(empWs, '旧文档', 'guide.md'), '# Guide')
  const wsTarget = m.cloudHostTarget(host.id, empWs)

  const created = await m.tunnel.remoteFiles(connId, wsTarget, 'write', {
    path: 'notes/new.md',
    content: 'atomic-v1',
    create: true,
  })
  assert.equal(created.saved, true)
  await assert.rejects(
    () =>
      m.tunnel.remoteFiles(connId, wsTarget, 'write', {
        path: 'notes/new.md',
        content: 'atomic-v2',
        create: true,
      }),
    /同名文件已存在/,
  )
  assert.equal(fs.readFileSync(path.join(empWs, 'notes', 'new.md'), 'utf8'), 'atomic-v1')

  const dirPlan = await m.tunnel.remoteFiles(connId, wsTarget, 'directory-plan', {})
  const legacyRow = dirPlan.directories.find((d) => d.name === '旧文档')
  assert.ok(legacyRow)
  await m.tunnel.remoteFiles(connId, wsTarget, 'directory-apply', {
    plan: {
      root: empWs,
      renames: [
        {
          from: legacyRow.fromPath,
          to: path.join(empWs, 'migrated-docs'),
          inode: legacyRow.inode,
          device: legacyRow.device,
        },
      ],
    },
  })

  const listedVisible = await m.tunnel.remoteFiles(connId, wsTarget, 'list', { path: '.', hidden: false })
  assert.deepEqual(
    listedVisible.entries.map((e) => e.name),
    ['migrated-docs', 'notes'],
    'migrationLink compatibility symlink must be hidden when hidden=false',
  )
  const listedHidden = await m.tunnel.remoteFiles(connId, wsTarget, 'list', { path: '.', hidden: true })
  assert.ok(listedHidden.entries.some((e) => e.name === '旧文档' && e.symlink === true))
  console.log('PASS [4]: R5-TNL-03 atomic exclusive write & R5-TNL-05 migrationLink filtering verified over SSH')

  console.log('ALL SEAT-07 ROUND 5 REGRESSION TESTS PASSED')
} finally {
  m.tunnel.closeRemoteFiles()
  m.closeChannelStore()
  fs.rmSync(temp, { recursive: true, force: true })
}
