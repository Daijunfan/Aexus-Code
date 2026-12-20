// Seat 13 regression suite: Channel Migration & Conversation Workspaces (Round 2)
// Covers:
// - R2-CLD-01: Fail-closed remote channel-tree-inventory scan (abort before commit/source delete)
// - R2-CLD-03: promoteLocalStage recursive bind conflict preflight & full mid-way rollback
// - CAT2-01 / R2-SEC-02: conversation.download-local assertSafeLocalDestination path guard
// - R2-CLD-03: provisionedRemoteMemberDirs invalidation on channel migration, error retry & async awaiting
// - R2-CLD-03: SQLite channel_migrations pruneDisk (>100 terminal rows pruned, cleanup_pending=1 & running preserved)
// - R2-PRF-01 & R2-CLN-13: readStoreReadOnly() in conversation-policy.ts & module decomposition LOC bounds
// Runs in strictly isolated disposable AEXUS_BOT_HOME and fake HOME; touches zero real user state.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat13-r2-')))
const passed = []
const pass = (label) => {
  passed.push(label)
  console.log(`PASS [${passed.length}] ${label}`)
}

const prevEnv = {
  HOME: process.env.HOME,
  AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
  AEXUS_BOT_WORKSPACES: process.env.AEXUS_BOT_WORKSPACES,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES,
  AEXUS_BOT_TUNNEL_DIR: process.env.AEXUS_BOT_TUNNEL_DIR,
  AEXUS_TEST_FAIL_INVENTORY_FILE: process.env.AEXUS_TEST_FAIL_INVENTORY_FILE,
  AEXUS_TEST_REMOTE_DIR_LOG: process.env.AEXUS_TEST_REMOTE_DIR_LOG,
  AEXUS_TEST_FAIL_REMOTE_DIR_ONCE: process.env.AEXUS_TEST_FAIL_REMOTE_DIR_ONCE,
  PATH: process.env.PATH,
}

let mod
try {
  const fakeHome = path.join(temp, 'fake-user-home')
  const unitHome = path.join(temp, 'app-home')
  const unitWorkspaces = path.join(temp, 'workspaces')
  const sshBin = path.join(temp, 'ssh-bin')
  const remoteHostA = path.join(temp, 'remote-host-a')
  const remoteHostB = path.join(temp, 'remote-host-b')
  const downloadsDir = path.join(temp, 'safe-downloads')
  const remoteDirLog = path.join(temp, 'remote-dir-ops.jsonl')

  for (const dir of [
    fakeHome,
    path.join(fakeHome, '.ssh'),
    path.join(fakeHome, 'Library', 'LaunchAgents'),
    path.join(fakeHome, '.vscode'),
    unitHome,
    unitWorkspaces,
    sshBin,
    remoteHostA,
    remoteHostB,
    downloadsDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const tunnelDir = path.join(temp, 'tunnel-dir')
  fs.cpSync(path.join(root, 'Modules', 'Tunnel'), tunnelDir, { recursive: true })
  const patchTargetFile = fs.existsSync(path.join(tunnelDir, 'workspace_transfer.py'))
    ? path.join(tunnelDir, 'workspace_transfer.py')
    : path.join(tunnelDir, 'workspace_files.py')
  fs.appendFileSync(
    patchTargetFile,
    `
import json as _s13_json, os as _s13_os, pathlib as _s13_pathlib
_s13_orig_wf = workspace_files
def workspace_files(root, operation, op_args=None):
    op_args = op_args or {}
    fail_file = _s13_os.environ.get("AEXUS_TEST_FAIL_INVENTORY_FILE", "")
    if operation == "channel-tree-inventory" and fail_file and _s13_pathlib.Path(fail_file).exists():
        fail_mode = _s13_pathlib.Path(fail_file).read_text(encoding="utf-8").strip()
        if fail_mode == "all" or (fail_mode == "managed" and op_args.get("includeManaged")):
            raise OSError("Simulated SSH/remote inventory failure (" + fail_mode + ")")
    if operation == "directory" and op_args.get("create"):
        log_file = _s13_os.environ.get("AEXUS_TEST_REMOTE_DIR_LOG", "")
        if log_file:
            with open(log_file, "a", encoding="utf-8") as lf:
                lf.write(_s13_json.dumps({"root": str(root), "path": op_args.get("path")}) + "\\n")
        fail_marker = _s13_os.environ.get("AEXUS_TEST_FAIL_REMOTE_DIR_ONCE", "")
        if fail_marker and _s13_pathlib.Path(fail_marker).exists() and op_args.get("path") not in (".", ""):
            _s13_pathlib.Path(fail_marker).unlink()
            raise OSError("Simulated transient remote member mkdir failure")
    return _s13_orig_wf(root, operation, op_args)
`,
    'utf8',
  )

  // Local fake ssh that executes python3 locally against temp directories
  fs.writeFileSync(
    path.join(sshBin, 'ssh'),
    `#!/usr/bin/env python3
import os, sys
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

  const failInventoryFile = path.join(temp, 'fail-inventory-mode.txt')
  const failOnceMarker = path.join(temp, 'fail-remote-dir-once.flag')
  process.env.HOME = fakeHome
  process.env.AEXUS_BOT_HOME = unitHome
  process.env.AEXUS_BOT_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_TUNNEL_DIR = tunnelDir
  process.env.AEXUS_TEST_FAIL_INVENTORY_FILE = failInventoryFile
  process.env.AEXUS_TEST_FAIL_REMOTE_DIR_ONCE = failOnceMarker
  process.env.AEXUS_TEST_REMOTE_DIR_LOG = remoteDirLog
  process.env.PATH = `${sshBin}:${process.env.PATH}`

  const bundleOut = path.join(temp, 'seat13-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export * from './src/main/channel-migration.ts'
        export * from './src/main/channel-migration-staging.ts'
        export { MAX_RETAINED_JOBS } from './src/main/migration-job.ts'
        export * from './src/main/conversation-workspaces.ts'
        export * from './src/main/conversation-workspaces-channels.ts'
        export * from './src/main/conversation-attachments.ts'
        export * from './src/main/conversation-policy.ts'
        export * from './src/main/channels.ts'
        export * from './src/main/channel-store.ts'
        export * from './src/main/channel-storage.ts'
        export * from './src/main/chat-groups.ts'
        export * from './src/main/cloud-hosts.ts'
        export * from './src/main/authorization.ts'
        export * from './src/main/store.ts'
        export { closeRemoteFiles } from './src/main/tunnel.ts'
        export { closeTransfers } from './src/main/transfers.ts'
        export { assetIndex } from './src/main/asset-index.ts'
        export { closeMessageIndex } from './src/main/message-index.ts'
        export { fileEndpoint } from './src/main/domains/shared-helpers.ts'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundleOut,
    external: ['electron', 'better-sqlite3', 'node-pty'],
    logLevel: 'silent',
  })

  const require = createRequire(import.meta.url)
  mod = require(bundleOut)

  const asOperator = (fn) => mod.withCaller({ principal: { kind: 'operator' }, transport: 'ipc' }, fn)
  const asAgent = (employeeId, fn) =>
    mod.withCaller({ principal: { kind: 'agent', employeeId }, transport: 'socket', requestId: 'seat13-req' }, fn)

  // ===========================================================================
  // Suite 1: R2-CLN-13 & R2-PRF-01 — Module decomposition LOC & readStoreReadOnly
  // ===========================================================================
  {
    const locChecks = [
      ['src/main/channel-migration.ts', 650],
      ['src/main/channel-migration-staging.ts', 500],
      ['src/main/conversation-workspaces.ts', 580],
      ['src/main/conversation-workspaces-channels.ts', 280],
    ]
    for (const [rel, limit] of locChecks) {
      const lines = fs.readFileSync(path.join(root, rel), 'utf8').split('\n').length
      // Note: trailing newline adds 1 empty element in split('\n'); wc -l is lines - 1 when file ends with \n
      const content = fs.readFileSync(path.join(root, rel), 'utf8')
      const wcLines = content.endsWith('\n') ? lines - 1 : lines
      assert.ok(wcLines <= limit, `Expected ${rel} <= ${limit} LOC, got ${wcLines}`)
    }
    const policySrc = fs.readFileSync(path.join(root, 'src/main/conversation-policy.ts'), 'utf8')
    assert.equal(/\breadStore\s*\(/.test(policySrc), false, 'conversation-policy.ts must not call mutable readStore()')
    assert.equal(/\breadStoreReadOnly\s*\(/.test(policySrc), true, 'conversation-policy.ts must use readStoreReadOnly()')
    pass('R2-CLN-13 & R2-PRF-01: Decomposed module LOC bounds and readStoreReadOnly() verified')
  }

  // ===========================================================================
  // Suite 2: R2-CLD-03 — promoteLocalStage recursive bind conflict preflight & rollback
  // ===========================================================================
  {
    // 2A: Nested subdirectory file conflict aborts BEFORE moving .aexus-channel or any sibling file
    const stageConflict = path.join(temp, 'promote-conflict-stage')
    const targetConflict = path.join(temp, 'promote-conflict-target')
    fs.mkdirSync(path.join(stageConflict, '.aexus-channel'), { recursive: true })
    fs.mkdirSync(path.join(stageConflict, 'alpha'), { recursive: true })
    fs.mkdirSync(path.join(stageConflict, 'nested', 'deep'), { recursive: true })
    fs.writeFileSync(path.join(stageConflict, '.aexus-channel', 'manifest.json'), '{"new":true}')
    fs.writeFileSync(path.join(stageConflict, 'alpha', 'first.txt'), 'staged first')
    fs.writeFileSync(path.join(stageConflict, 'nested', 'deep', 'collide.txt'), 'staged collide')

    fs.mkdirSync(path.join(targetConflict, '.aexus-channel'), { recursive: true })
    fs.mkdirSync(path.join(targetConflict, 'nested', 'deep'), { recursive: true })
    fs.writeFileSync(path.join(targetConflict, '.aexus-channel', 'manifest.json'), '{"original":true}')
    fs.writeFileSync(path.join(targetConflict, 'nested', 'deep', 'collide.txt'), 'ORIGINAL_DO_NOT_OVERWRITE')

    assert.throws(
      () => mod.promoteLocalStage(stageConflict, targetConflict, 'bind'),
      (err) => err && err.code === 'STORAGE_CONFLICT' && err.status === 409,
    )
    assert.equal(
      fs.readFileSync(path.join(targetConflict, '.aexus-channel', 'manifest.json'), 'utf8'),
      '{"original":true}',
      '.aexus-channel must remain untouched on nested bind conflict',
    )
    assert.equal(
      fs.readFileSync(path.join(targetConflict, 'nested', 'deep', 'collide.txt'), 'utf8'),
      'ORIGINAL_DO_NOT_OVERWRITE',
      'Conflicting nested file must not be overwritten',
    )
    assert.equal(fs.existsSync(path.join(targetConflict, 'alpha')), false, 'No sibling directory may be created on conflict')
    assert.equal(fs.existsSync(path.join(stageConflict, 'alpha', 'first.txt')), true, 'Staged files remain intact')

    // 2B: Symlink obstacle inside target subdirectory is rejected before moving anything
    const stageSym = path.join(temp, 'promote-sym-stage')
    const targetSym = path.join(temp, 'promote-sym-target')
    fs.mkdirSync(path.join(stageSym, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(stageSym, 'sub', 'doc.md'), 'hello')
    fs.mkdirSync(targetSym, { recursive: true })
    fs.symlinkSync(downloadsDir, path.join(targetSym, 'sub'))
    assert.throws(
      () => mod.promoteLocalStage(stageSym, targetSym, 'bind'),
      (err) => err && err.code === 'STORAGE_CONFLICT',
    )

    // 2C: Simulated mid-way renameSync failure rolls back already moved files, removes newly created dirs, and restores .aexus-channel backup
    const stageMid = path.join(temp, 'promote-mid-stage')
    const targetMid = path.join(temp, 'promote-mid-target')
    fs.mkdirSync(path.join(stageMid, '.aexus-channel', 'media'), { recursive: true })
    fs.mkdirSync(path.join(stageMid, '01-moved-dir', 'inner'), { recursive: true })
    fs.mkdirSync(path.join(stageMid, '02-fail-dir'), { recursive: true })
    fs.writeFileSync(path.join(stageMid, '.aexus-channel', 'manifest.json'), '{"version":"new"}')
    fs.writeFileSync(path.join(stageMid, '.aexus-channel', 'media', 'm1.bin'), 'NEW_MEDIA')
    fs.writeFileSync(path.join(stageMid, '01-moved-dir', 'inner', 'a.txt'), 'moved first then rolled back')
    fs.writeFileSync(path.join(stageMid, '02-fail-dir', 'b.txt'), 'triggers rename error')

    fs.mkdirSync(path.join(targetMid, '.aexus-channel'), { recursive: true })
    fs.writeFileSync(path.join(targetMid, '.aexus-channel', 'manifest.json'), '{"version":"old-preserved"}')
    fs.writeFileSync(path.join(targetMid, 'keep-existing.txt'), 'PREEXISTING')

    let fileRenameCalls = 0
    assert.throws(
      () =>
        mod.promoteLocalStage(stageMid, targetMid, 'bind', {
          renameSync: (oldP, newP) => {
            if (String(newP).endsWith('b.txt')) {
              const e = new Error('Simulated EXDEV/EIO mid-promotion')
              e.code = 'EIO'
              throw e
            }
            if (String(newP).endsWith('a.txt')) fileRenameCalls += 1
            return fs.renameSync(oldP, newP)
          },
        }),
      /Simulated EXDEV\/EIO mid-promotion/,
    )
    assert.equal(fileRenameCalls, 1, 'First file must have moved before second file failed')
    assert.equal(fs.readFileSync(path.join(targetMid, 'keep-existing.txt'), 'utf8'), 'PREEXISTING')
    assert.equal(
      fs.readFileSync(path.join(targetMid, '.aexus-channel', 'manifest.json'), 'utf8'),
      '{"version":"old-preserved"}',
      'Original .aexus-channel backup must be restored on mid-way failure',
    )
    assert.equal(fs.existsSync(path.join(targetMid, '.aexus-channel', 'media')), false)
    assert.equal(fs.existsSync(path.join(targetMid, '01-moved-dir')), false, 'Newly created directories must be removed on rollback')
    assert.equal(fs.existsSync(path.join(targetMid, '02-fail-dir')), false)
    assert.equal(
      fs.readFileSync(path.join(stageMid, '01-moved-dir', 'inner', 'a.txt'), 'utf8'),
      'moved first then rolled back',
      'Moved file must be rolled back into stageDir',
    )
    pass('R2-CLD-03: promoteLocalStage recursive conflict preflight & atomic mid-way rollback verified')
  }

  // ===========================================================================
  // Suite 3: R2-CLD-01 — Remote scan failure aborts migration and preserves source!
  // ===========================================================================
  await asOperator(async () => {
    const hostA = mod.createCloudHost({
      name: 'Seat13 Host A',
      host: 'seat13-host-a.local',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: remoteHostA,
    })
    const hostB = mod.createCloudHost({
      name: 'Seat13 Host B',
      host: 'seat13-host-b.local',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: remoteHostB,
    })

    const ch = await mod.channelOperation('channel.create', {
      name: 'Fail-Closed Remote Channel',
      engine: { kind: 'external', location: 'local', name: 'Fixture' },
      hostId: hostA.id,
      folderName: 'remote-chan-source',
    })
    const { storage: sourceStorage } = mod.effectiveChannelStorage(ch.id, ch.name)
    assert.equal(sourceStorage.kind, 'remote')
    assert.equal(sourceStorage.hostId, hostA.id)

    // Populate remote source directory with precious workspace & managed asset files
    fs.mkdirSync(path.join(sourceStorage.directory, 'reports'), { recursive: true })
    fs.mkdirSync(path.join(sourceStorage.directory, '.aexus-channel', 'media'), { recursive: true })
    fs.writeFileSync(path.join(sourceStorage.directory, 'reports', 'critical-data.md'), 'PRECIOUS_REMOTE_WORKSPACE_DATA')
    fs.writeFileSync(path.join(sourceStorage.directory, '.aexus-channel', 'media', 'asset1.bin'), 'PRECIOUS_MANAGED_ASSET')

    // Inject remote inventory failure (both workspace & managed inventory scans)
    // Note: using a file flag works even when the persistent Python tunnel process is already pooled and alive!
    for (const failMode of ['all', 'managed']) {
      fs.writeFileSync(failInventoryFile, failMode, 'utf8')
      const targetLocalParent = path.join(temp, `fail-closed-dst-${failMode}`)
      fs.mkdirSync(targetLocalParent, { recursive: true })
      try {
        await assert.rejects(
          () =>
            mod.migrateChannelStorage({
              id: ch.id,
              hostId: null,
              storageDir: targetLocalParent,
              folderName: 'should-never-commit',
              mode: 'create',
              keepSource: false,
              wait: true,
            }),
          (err) => err && err.code === 'MIGRATION_SCAN_FAILED',
        )
      } finally {
        fs.rmSync(failInventoryFile, { force: true })
      }

      // Verify job transitioned to 'failed', target was never committed, and remote source files are 100% intact!
      const lastJob = mod.getChannelMigrationStatus({ channelId: ch.id })
      assert.equal(lastJob.status, 'failed')
      assert.equal(lastJob.stage, 'failed')
      assert.equal(lastJob.rolledBack, true)
      assert.equal(fs.existsSync(path.join(targetLocalParent, 'should-never-commit')), false)
      const { storage: stillOnHostA } = mod.effectiveChannelStorage(ch.id, ch.name)
      assert.equal(stillOnHostA.kind, 'remote')
      assert.equal(stillOnHostA.directory, sourceStorage.directory)
      assert.equal(
        fs.readFileSync(path.join(sourceStorage.directory, 'reports', 'critical-data.md'), 'utf8'),
        'PRECIOUS_REMOTE_WORKSPACE_DATA',
        `Source workspace file must never be deleted when remote scan fails (mode=${failMode})`,
      )
      assert.equal(
        fs.readFileSync(path.join(sourceStorage.directory, '.aexus-channel', 'media', 'asset1.bin'), 'utf8'),
        'PRECIOUS_MANAGED_ASSET',
        `Source managed asset must never be deleted when remote scan fails (mode=${failMode})`,
      )
    }

    // =========================================================================
    // Suite 4: R2-CLD-03 — provisionedRemoteMemberDirs invalidation & error recovery
    // =========================================================================
    const empAlice = {
      id: 'emp_seat13_alice',
      title: 'Alice Researcher',
      engine: 'codex',
      cwd: path.join(unitWorkspaces, 'alice'),
      createdAt: Date.now(),
    }
    const secAgent = {
      id: 'emp_seat13_sec',
      title: 'Chief Secretary',
      engine: 'codex',
      managementRole: 'secretary',
      cwd: path.join(unitWorkspaces, 'secretary'),
      createdAt: Date.now(),
    }
    fs.mkdirSync(empAlice.cwd, { recursive: true })
    fs.mkdirSync(secAgent.cwd, { recursive: true })
    mod.updateStore((store) => {
      store.sessions.push(empAlice, secAgent)
    })
    mod.run('INSERT OR REPLACE INTO channel_membership(channel_id, owner_id, member_ids) VALUES(?, ?, ?)', ch.id, null, JSON.stringify([empAlice.id]))
    mod.run('INSERT OR REPLACE INTO channel_read_access(channel_id, employee_ids) VALUES(?, ?)', ch.id, JSON.stringify([empAlice.id]))

    fs.writeFileSync(remoteDirLog, '', 'utf8')
    const readDirOps = () =>
      fs
        .readFileSync(remoteDirLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))

    // 4A: Transient remote directory provisioning failure is NOT cached and succeeds on retry
    fs.writeFileSync(failOnceMarker, '1')
    try {
      await assert.rejects(
        () =>
          asAgent(empAlice.id, () =>
            mod.conversationFile({
              conversation: 'channel:' + ch.id,
              operation: 'list',
              path: '.',
            }),
          ),
        /Simulated transient remote member mkdir failure/,
      )
      // Retry immediately: failed key was evicted, so provisioning runs again and succeeds!
      const listAfterRetry = await asAgent(empAlice.id, () =>
        mod.conversationFile({
          conversation: 'channel:' + ch.id,
          operation: 'list',
          path: '.',
        }),
      )
      assert.ok(Array.isArray(listAfterRetry.entries))
    } finally {
      fs.rmSync(failOnceMarker, { force: true })
    }

    const wsOnHostA = await asAgent(empAlice.id, () => mod.workspaceForMember('channel:' + ch.id, empAlice.id))
    assert.ok(wsOnHostA.memberDirectory)
    assert.equal(fs.existsSync(path.join(sourceStorage.directory, wsOnHostA.memberDirectory)), true)

    const opsBeforeSecondRead = readDirOps().filter((op) => op.path === wsOnHostA.memberDirectory).length
    assert.ok(opsBeforeSecondRead >= 1)
    await asAgent(empAlice.id, () => mod.conversationFile({ conversation: 'channel:' + ch.id, operation: 'list', path: '.' }))
    const opsCached = readDirOps().filter((op) => op.path === wsOnHostA.memberDirectory).length
    assert.equal(opsCached, opsBeforeSecondRead, 'Provisioned remote member dir must hit cache within TTL')

    // 4B: Manual invalidateRemoteMemberDirsCache forces re-provisioning even if remote dir was removed externally
    fs.rmSync(path.join(sourceStorage.directory, wsOnHostA.memberDirectory), { recursive: true, force: true })
    mod.invalidateRemoteMemberDirsCache(ch.id)
    await asAgent(empAlice.id, () =>
      mod.conversationFile({
        conversation: 'channel:' + ch.id,
        operation: 'write',
        path: `${wsOnHostA.memberDirectory}/note.md`,
        content: 're-provisioned after cache invalidation',
        create: true,
      }),
    )
    assert.equal(
      fs.readFileSync(path.join(sourceStorage.directory, wsOnHostA.memberDirectory, 'note.md'), 'utf8'),
      're-provisioned after cache invalidation',
    )

    // 4C: Migrating channel to Host B automatically invalidates cache & provisions member folder on Host B
    const migToHostB = await mod.migrateChannelStorage({
      id: ch.id,
      hostId: hostB.id,
      folderName: 'remote-chan-host-b',
      mode: 'create',
      wait: true,
    })
    assert.equal(migToHostB.status, 'completed')
    const { storage: hostBStorage } = mod.effectiveChannelStorage(ch.id, ch.name)
    assert.equal(hostBStorage.hostId, hostB.id)

    // Remove the migrated physical folder on Host B to prove ensureRemoteChannelMemberDirs re-creates it (cache was invalidated on commit)
    fs.rmSync(path.join(hostBStorage.directory, wsOnHostA.memberDirectory), { recursive: true, force: true })
    await asAgent(empAlice.id, () =>
      mod.conversationFile({
        conversation: 'channel:' + ch.id,
        operation: 'write',
        path: `${wsOnHostA.memberDirectory}/after-migrate.md`,
        content: 'written on Host B after migration',
        create: true,
      }),
    )
    assert.equal(
      fs.readFileSync(path.join(hostBStorage.directory, wsOnHostA.memberDirectory, 'after-migrate.md'), 'utf8'),
      'written on Host B after migration',
    )
    pass('R2-CLD-01 & R2-CLD-03: Fail-closed remote scan, remote member dir cache invalidation, and post-migration provisioning verified')

    // =========================================================================
    // Suite 5: CAT2-01 — conversation.download-local assertSafeLocalDestination
    // =========================================================================
    const grp = await mod.createChatGroup({ name: 'Attachment Security Group', members: [empAlice.id] })
    const grpConv = 'group:' + grp.id
    await mod.conversationFile({
      conversation: grpConv,
      operation: 'write',
      path: 'report.txt',
      content: 'Safe attachment payload',
      create: true,
    })
    const posted = await asAgent(empAlice.id, () =>
      mod.postChatMessage({
        id: grp.id,
        text: 'See attached report',
        kind: 'summary',
        mentions: [],
        files: ['@workspace/report.txt'],
        clientMessageId: 'cmsg-seat13-dl-1',
      }),
    )
    const postedEntryId = posted.message?.id ?? posted.id
    const entry = await mod.conversationEntry({ conversation: grpConv, id: postedEntryId })
    assert.equal(entry.attachments.length, 1)
    const attId = entry.attachments[0].id

    // Pre-seed control.token inside APP_HOME to ensure it can NEVER be overwritten
    const controlTokenPath = path.join(unitHome, 'control.token')
    fs.writeFileSync(controlTokenPath, 'IMMUTABLE_OPERATOR_TOKEN')

    const symlinkToSsh = path.join(downloadsDir, 'sneaky-ssh-dir')
    fs.symlinkSync(path.join(fakeHome, '.ssh'), symlinkToSsh)
    const leafSymlink = path.join(downloadsDir, 'leaf-link.txt')
    fs.symlinkSync(controlTokenPath, leafSymlink)

    const forbiddenSecretaryTargets = [
      ['APP_HOME/control.token', controlTokenPath],
      ['APP_HOME/sessions.json', path.join(unitHome, 'sessions.json')],
      ['applicationRoot()/package-hijack.txt', path.join(root, 'package-hijack.txt')],
      ['~/.zshrc', path.join(fakeHome, '.zshrc')],
      ['~/.zshenv', path.join(fakeHome, '.zshenv')],
      ['~/.bash_profile', path.join(fakeHome, '.bash_profile')],
      ['~/Library/LaunchAgents/evil.plist', path.join(fakeHome, 'Library', 'LaunchAgents', 'evil.plist')],
      ['~/.ssh/authorized_keys', path.join(fakeHome, '.ssh', 'authorized_keys')],
      ['symlinked parent -> ~/.ssh/authorized_keys', path.join(symlinkToSsh, 'authorized_keys')],
      ['leaf symlink -> control.token', leafSymlink],
    ]

    for (const [label, badPath] of forbiddenSecretaryTargets) {
      await assert.rejects(
        () =>
          asAgent(secAgent.id, () =>
            mod.downloadAttachmentLocal({
              conversation: grpConv,
              entryId: postedEntryId,
              attachmentId: attId,
              path: badPath,
              overwrite: true,
            }),
          ),
        /Forbidden|Symlinks are not permitted/i,
        `Secretary downloadAttachmentLocal must block ${label}`,
      )
    }
    // Operator is ALSO blocked from overwriting APP_HOME, applicationRoot(), and leaf symlinks
    for (const badOperatorPath of [controlTokenPath, path.join(root, 'package-hijack.txt'), leafSymlink]) {
      await assert.rejects(
        () =>
          mod.downloadAttachmentLocal({
            conversation: grpConv,
            entryId: postedEntryId,
            attachmentId: attId,
            path: badOperatorPath,
            overwrite: true,
          }),
        /Forbidden|Symlinks are not permitted/i,
      )
    }
    assert.equal(fs.readFileSync(controlTokenPath, 'utf8'), 'IMMUTABLE_OPERATOR_TOKEN')
    assert.equal(fs.existsSync(path.join(root, 'package-hijack.txt')), false)

    // Valid Downloads/temp destination succeeds for Secretary
    const validDest = path.join(downloadsDir, 'exported-report.txt')
    const saved = await asAgent(secAgent.id, () =>
      mod.downloadAttachmentLocal({
        conversation: grpConv,
        entryId: postedEntryId,
        attachmentId: attId,
        path: validDest,
        overwrite: true,
      }),
    )
    assert.equal(saved.path, validDest)
    assert.equal(fs.readFileSync(validDest, 'utf8'), 'Safe attachment payload')
    pass('CAT2-01: conversation.download-local enforces assertSafeLocalDestination for Secretary & Operator while allowing safe paths')

    // =========================================================================
    // Suite 6: R2-CLD-03 — SQLite channel_migrations pruneDisk (>100 rows)
    // =========================================================================
    mod.run('DELETE FROM channel_migrations')
    const baseTs = Date.now() - 500_000

    // Insert 1 very old row with cleanup_pending = 1 and 1 very old row with state = 'running'
    const mkProgressJson = (jobId, status) =>
      JSON.stringify({
        jobId,
        entityKind: 'channel',
        entityId: ch.id,
        entityName: ch.name,
        stage: status === 'running' ? 'cleaning' : status,
        status,
        from: { kind: 'local', directory: '/tmp/a' },
        to: { kind: 'local', directory: '/tmp/b' },
        filesDone: 1,
        filesTotal: 1,
        bytesDone: 10,
        bytesTotal: 10,
        startedAt: baseTs,
        updatedAt: baseTs,
      })

    mod.run(
      `INSERT INTO channel_migrations(id,channel_id,client_request_id,fingerprint,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      'cmig_keep_cleanup_pending',
      ch.id,
      null,
      null,
      'completed',
      mkProgressJson('cmig_keep_cleanup_pending', 'completed'),
      1,
      '{"pending":true}',
      baseTs,
      baseTs,
    )
    mod.run(
      `INSERT INTO channel_migrations(id,channel_id,client_request_id,fingerprint,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      'cmig_keep_running',
      ch.id,
      null,
      null,
      'running',
      mkProgressJson('cmig_keep_running', 'running'),
      0,
      null,
      baseTs + 1,
      baseTs + 1,
    )

    // Insert 115 completed/failed/cancelled terminal rows with cleanup_pending = 0
    for (let i = 0; i < 115; i++) {
      const id = `cmig_term_${String(i).padStart(3, '0')}`
      const st = i % 3 === 0 ? 'completed' : i % 3 === 1 ? 'failed' : 'cancelled'
      const ts = baseTs + 100 + i * 10
      mod.run(
        `INSERT INTO channel_migrations(id,channel_id,client_request_id,fingerprint,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        id,
        ch.id,
        null,
        null,
        st,
        mkProgressJson(id, st),
        0,
        null,
        ts,
        ts,
      )
    }

    // Trigger a real local migration so channelMigrationRunner invokes persistence.pruneDisk automatically!
    const pruneTargetParent = path.join(temp, 'prune-trigger-target')
    fs.mkdirSync(pruneTargetParent, { recursive: true })
    const pruneMig = await mod.migrateChannelStorage({
      id: ch.id,
      hostId: null,
      storageDir: pruneTargetParent,
      folderName: 'pruned-local-chan',
      mode: 'create',
      wait: true,
    })
    assert.equal(pruneMig.status, 'completed')

    const remainingRows = mod.all('SELECT id, state, cleanup_pending FROM channel_migrations ORDER BY updated_at ASC')
    const remainingIds = new Set(remainingRows.map((r) => String(r.id)))
    assert.equal(remainingIds.has('cmig_keep_cleanup_pending'), true, 'cleanup_pending = 1 row must never be pruned')
    assert.equal(remainingIds.has('cmig_keep_running'), true, 'running row must never be pruned')
    assert.equal(remainingIds.has('cmig_term_000'), false, 'Oldest terminal rows beyond MAX_RETAINED_JOBS must be pruned')
    assert.equal(remainingIds.has('cmig_term_015'), false, '16th oldest terminal row must be pruned')
    assert.equal(remainingIds.has('cmig_term_114'), true, 'Newest terminal rows within MAX_RETAINED_JOBS must be retained')
    const terminalCleanCount = remainingRows.filter((r) => r.state !== 'running' && Number(r.cleanup_pending) === 0).length
    assert.equal(terminalCleanCount, mod.MAX_RETAINED_JOBS, `Expected exactly ${mod.MAX_RETAINED_JOBS} retained terminal rows, got ${terminalCleanCount}`)
    pass('R2-CLD-03: channel_migrations pruneDisk bounds terminal rows to MAX_RETAINED_JOBS while preserving cleanup_pending=1 & running')
  })

  console.log(`\nALL ${passed.length} SEAT-13 ROUND 2 REGRESSION SUITES PASSED`)
} finally {
  try {
    mod?.closeConversationDownloads?.()
    await mod?.closeTransfers?.()
    await mod?.assetIndex?.close?.()
    mod?.closeMessageIndex?.()
    mod?.closeChannelStoragePool?.()
    mod?.closeChannels?.()
    mod?.closeChannelStore?.()
    mod?.closeRemoteFiles?.()
  } catch {}
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
