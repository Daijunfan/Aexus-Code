// Round 5 Seat 08 regression suite covering R5-MIG-01, R5-MIG-02, and R5-MIG-03:
// - R5-MIG-01: card-migrate.ts clears stale nativeConfigRoot (and piSessionFile) on migration commit,
//   clears clonedFrom when workspace/host changes, preserves clonedFrom on same-location kind switch,
//   and archives prior nativeSessionRefs intact.
// - R5-MIG-02: channel-migration.ts recoverInterruptedChannelMigrations queues/triggers remote
//   .aexus-channel-migrate-${id} cleanup asynchronously without blocking Core startup on offline hosts,
//   and reaps queued remote staging directories once the host becomes reachable.
// - R5-MIG-03: directory-migration.ts applyDirectoryNames & rollbackDirectoryNames isolate per-entry
//   rollback errors so one failed rollback step never aborts restoring remaining directories, and
//   mergeDirectoryRenameAliases / persistAliases atomically preserves & merges existing aliases.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r5-08-')))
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
  AEXUS_BOT_MIGRATION_TRANSPORT: process.env.AEXUS_BOT_MIGRATION_TRANSPORT,
  AEXUS_TEST_OFFLINE_FLAG: process.env.AEXUS_TEST_OFFLINE_FLAG,
  PATH: process.env.PATH,
}

let mod
try {
  const fakeHome = path.join(temp, 'fake-home')
  const unitHome = path.join(temp, 'app-home')
  const unitWorkspaces = path.join(temp, 'workspaces')
  const remoteCloudRoot = path.join(temp, 'remote-cloud-root')
  const remoteOfflineRoot = path.join(temp, 'remote-offline-root')
  const sshBin = path.join(temp, 'ssh-bin')
  const offlineFlagFile = path.join(temp, 'host-offline.flag')

  for (const d of [fakeHome, unitHome, unitWorkspaces, remoteCloudRoot, remoteOfflineRoot, sshBin]) {
    fs.mkdirSync(d, { recursive: true })
  }

  // Deterministic fake ssh supporting controllable offline host latency/failure without network calls
  fs.writeFileSync(
    path.join(sshBin, 'ssh'),
    `#!/usr/bin/env python3
import os, sys, time
args = sys.argv[1:]
flag = os.environ.get('AEXUS_TEST_OFFLINE_FLAG', '')
if any('flaky-host.local' in a for a in args) and flag and os.path.exists(flag):
    if '-G' not in args:
        time.sleep(0.6)
        sys.stderr.write('ssh: connect to host flaky-host.local port 22: Operation timed out\\n')
        sys.exit(255)
if '-G' in args:
    print('hostname ' + args[-1])
    print('user test')
    print('port 22')
    sys.exit(0)
os.execv('/bin/sh', ['sh', '-c', args[-1]])
`,
    { mode: 0o755 },
  )

  process.env.HOME = fakeHome
  process.env.AEXUS_BOT_HOME = unitHome
  process.env.AEXUS_BOT_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_TUNNEL_DIR = path.join(root, 'Modules', 'Tunnel')
  process.env.AEXUS_BOT_MIGRATION_TRANSPORT = 'chunks'
  process.env.AEXUS_TEST_OFFLINE_FLAG = offlineFlagFile
  process.env.PATH = `${sshBin}:${process.env.PATH}`

  const bundleOut = path.join(temp, 'seat-r5-08-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export * from './src/main/card-migrate.ts'
        export * from './src/main/channel-migration.ts'
        export * from './src/main/directory-migration.ts'
        export * from './src/main/channels.ts'
        export * from './src/main/channel-store.ts'
        export * from './src/main/channel-persistence.ts'
        export * from './src/main/channel-storage.ts'
        export { createCloudHost } from './src/main/cloud-hosts.ts'
        export { withCaller } from './src/main/authorization.ts'
        export { patchSession, readStoreReadOnly } from './src/main/store.ts'
        export { closeRemoteFiles } from './src/main/tunnel.ts'
        export { closeTransfers } from './src/main/transfers.ts'
        export { assetIndex } from './src/main/asset-index.ts'
        export { closeMessageIndex } from './src/main/message-index.ts'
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

  // ===========================================================================
  // Suite 1: R5-MIG-01 — card-migrate.ts clears nativeConfigRoot & clonedFrom
  // ===========================================================================
  await asOperator(async () => {
    const cloudHost = mod.createCloudHost({
      name: 'Seat08 Cloud Host',
      host: 'seat08-cloud.local',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: remoteCloudRoot,
    })

    const srcCwd = path.join(unitWorkspaces, 'isolated-worker-src')
    fs.mkdirSync(srcCwd, { recursive: true })
    fs.writeFileSync(path.join(srcCwd, 'note.md'), '# Isolated employee file\n')

    const empId = 'emp_r5_08_isolated'
    const staleCodexProfile = path.join(unitHome, 'isolated-profiles', empId, 'codex-home')
    const stalePiSessionFile = path.join(unitHome, 'engines', 'pi', empId, 'old-session.jsonl')

    mod.patchSession(empId, {
      id: empId,
      title: 'Isolated Migrating Worker',
      engine: 'codex',
      kind: 'worker',
      workspaceMode: 'local',
      directoryMode: 'default',
      cwd: srcCwd,
      createdAt: Date.now(),
      managementRole: 'employee',
      accessMode: 'isolated',
      threadId: 'thr_isolated_before_mig',
      nativeConfigRoot: staleCodexProfile,
      piSessionId: 'pi_stale_id',
      piSessionFile: stalePiSessionFile,
      clonedFrom: 'emp_original_template',
    })

    // 1a) Migrate isolated local employee -> local new folder (downgraded to trusted)
    const localMig = await mod.migrateEmployee({
      id: empId,
      hostId: null,
      folderName: 'migrated-local-worker',
      accessMode: 'trusted',
      wait: true,
    })
    assert.equal(localMig.job.status, 'completed')

    const afterLocal = mod.readStoreReadOnly().sessions.find((c) => c.id === empId)
    assert.ok(afterLocal, 'Migrated employee must exist in store')
    assert.equal(afterLocal.nativeConfigRoot, undefined, 'nativeConfigRoot must be cleared on local workspace migration')
    assert.equal(afterLocal.clonedFrom, undefined, 'clonedFrom must be cleared when workspace folder changes')
    assert.equal(afterLocal.threadId, undefined, 'threadId must be cleared on migration')
    assert.equal(afterLocal.piSessionId, undefined, 'piSessionId must be cleared on migration')
    assert.equal(afterLocal.piSessionFile, undefined, 'piSessionFile must be cleared on migration')
    assert.equal(
      afterLocal.nativeSessions?.some((s) => s.engine === 'codex' && s.id === 'thr_isolated_before_mig' && s.profile === staleCodexProfile),
      true,
      'Archived nativeSessionRefs must preserve historical threadId and profile',
    )

    // 1b) Re-seed isolated nativeConfigRoot + clonedFrom and migrate local -> Cloud Host
    const staleClaudeProfile = path.join(unitHome, 'isolated-profiles', empId, 'claude-config')
    mod.patchSession(empId, {
      accessMode: 'isolated',
      nativeConfigRoot: staleClaudeProfile,
      threadId: 'thr_isolated_before_cloud',
      clonedFrom: 'emp_local_clone_parent',
    })

    const cloudMig = await mod.migrateEmployee({
      id: empId,
      hostId: cloudHost.id,
      accessMode: 'trusted',
      wait: true,
    })
    assert.equal(cloudMig.job.status, 'completed')

    const afterCloud = mod.readStoreReadOnly().sessions.find((c) => c.id === empId)
    assert.equal(afterCloud.workspaceMode, 'cloud')
    assert.equal(afterCloud.hostId, cloudHost.id)
    assert.equal(afterCloud.nativeConfigRoot, undefined, 'nativeConfigRoot must be cleared when migrating to Cloud Host')
    assert.equal(afterCloud.clonedFrom, undefined, 'clonedFrom must be cleared when migrating across hosts')
    assert.equal(afterCloud.threadId, undefined)
    assert.equal(
      afterCloud.nativeSessions?.some((s) => s.id === 'thr_isolated_before_cloud' && s.profile === staleClaudeProfile),
      true,
      'Second archived nativeSessionRef must also be preserved',
    )

    // 1c) Same-location kind switch (cloud-native-worker -> worker on exact same host & cwd):
    // clears nativeConfigRoot while preserving clonedFrom when location is unchanged.
    mod.patchSession(empId, {
      kind: 'cloud-native-worker',
      nativeConfigRoot: '/tmp/stale-same-loc-root',
      clonedFrom: 'emp_same_host_clone_source',
    })
    const sameLocSwitch = await mod.migrateEmployee({
      id: empId,
      hostId: cloudHost.id,
      kind: 'worker',
      directoryMode: 'bind',
      cwd: afterCloud.cwd,
      accessMode: 'trusted',
      wait: true,
    })
    assert.equal(sameLocSwitch.job.status, 'completed')
    const afterSameLoc = mod.readStoreReadOnly().sessions.find((c) => c.id === empId)
    assert.equal(afterSameLoc.kind, 'worker')
    assert.equal(afterSameLoc.nativeConfigRoot, undefined, 'nativeConfigRoot must always be cleared on migration commit')
    assert.equal(afterSameLoc.clonedFrom, 'emp_same_host_clone_source', 'clonedFrom is preserved on same-location kind switch')

    pass('R5-MIG-01: card-migrate.ts clears nativeConfigRoot, piSessionFile, and cross-workspace clonedFrom while preserving nativeSessionRefs')
  })

  // ===========================================================================
  // Suite 2: R5-MIG-02 — recoverInterruptedChannelMigrations remote stage cleanup
  // ===========================================================================
  await asOperator(async () => {
    const flakyHost = mod.createCloudHost({
      name: 'Seat08 Flaky Cloud',
      host: 'flaky-host.local',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: remoteOfflineRoot,
    })

    const srcCh = await mod.channelOperation('channel.create', {
      name: 'Seat08 Migration Channel',
      engine: { kind: 'external', location: 'local', name: 'seat08-pub' },
    })

    const remoteChannelsParent = path.join(remoteOfflineRoot, 'channels')
    fs.mkdirSync(remoteChannelsParent, { recursive: true })

    // 2a) Host is OFFLINE during Core startup recovery:
    // recoverInterruptedChannelMigrations() MUST return immediately without blocking on SSH,
    // mark state='interrupted', and retain cleanup_pending=1 until the host comes back online.
    fs.writeFileSync(offlineFlagFile, 'offline', 'utf8')

    const offlineJobId = `cmig_${randomUUID()}`
    const offlineStageDir = path.join(remoteChannelsParent, `.aexus-channel-migrate-${offlineJobId}`)
    fs.mkdirSync(path.join(offlineStageDir, '.aexus-channel'), { recursive: true })
    fs.writeFileSync(path.join(offlineStageDir, 'orphan-offline.bin'), 'ORPHANED_STAGE_PAYLOAD_1')

    const offlineJobId2 = `cmig_${randomUUID()}`
    const offlineStageDir2 = path.join(remoteChannelsParent, `.aexus-channel-migrate-${offlineJobId2}`)
    fs.mkdirSync(path.join(offlineStageDir2, '.aexus-channel'), { recursive: true })
    fs.writeFileSync(path.join(offlineStageDir2, 'orphan-offline-2.bin'), 'ORPHANED_STAGE_PAYLOAD_2')

    const nowTs = Date.now() - 2000
    for (const [jid, slug] of [
      [offlineJobId, 'target-offline-1'],
      [offlineJobId2, 'target-offline-2'],
    ]) {
      mod.run(
        'INSERT INTO channel_migrations(id,channel_id,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at) VALUES(?,?,?,?,0,NULL,?,?)',
        jid,
        srcCh.id,
        'running',
        JSON.stringify({
          jobId: jid,
          entityKind: 'channel',
          entityId: srcCh.id,
          entityName: srcCh.name,
          stage: 'transferring',
          status: 'running',
          from: { kind: 'local', directory: srcCh.storage.directory },
          to: {
            kind: 'remote',
            hostId: flakyHost.id,
            hostName: flakyHost.name,
            os: flakyHost.os,
            directory: path.join(remoteChannelsParent, slug),
          },
          filesDone: 1,
          filesTotal: 4,
          bytesDone: 1024,
          bytesTotal: 4096,
          startedAt: nowTs,
          updatedAt: nowTs,
        }),
        nowTs,
        nowTs,
      )
    }

    const t0 = Date.now()
    const recOffline = mod.recoverInterruptedChannelMigrations()
    const recoveryElapsedMs = Date.now() - t0
    assert.equal(recOffline.interrupted, 2)
    assert.ok(
      recoveryElapsedMs < 250,
      `recoverInterruptedChannelMigrations must not block synchronous startup on offline SSH (took ${recoveryElapsedMs}ms, offline SSH sleeps 600ms)`,
    )

    const rowAfterSync = mod.one('SELECT state, cleanup_pending, cleanup_plan FROM channel_migrations WHERE id=?', offlineJobId)
    assert.equal(rowAfterSync.state, 'interrupted')
    assert.equal(Number(rowAfterSync.cleanup_pending), 1, 'Offline remote stage cleanup must be persisted with cleanup_pending=1')
    assert.equal(JSON.parse(String(rowAfterSync.cleanup_plan)).kind, 'remote-stage')

    // Wait past the 600ms fake offline SSH failure to prove background attempt fails gracefully and keeps cleanup_pending=1
    await new Promise((r) => setTimeout(r, 900))
    const rowStillPending = mod.one('SELECT state, cleanup_pending FROM channel_migrations WHERE id=?', offlineJobId)
    assert.equal(Number(rowStillPending.cleanup_pending), 1, 'Failed offline attempt must keep cleanup_pending=1 for retry when host connects')
    assert.equal(fs.existsSync(offlineStageDir), true)

    // Now bring flakyHost ONLINE: next migration onto flakyHost automatically flushes pending remote stage cleanups!
    fs.rmSync(offlineFlagFile, { force: true })
    const liveMig = await mod.migrateChannelStorage({
      id: srcCh.id,
      hostId: flakyHost.id,
      folderName: 'live-migrated-channel',
      mode: 'create',
      wait: true,
    })
    assert.equal(liveMig.status, 'completed')
    assert.equal(fs.existsSync(offlineStageDir), false, 'Queued remote staging dir 1 must be cleaned when host reconnects')
    assert.equal(fs.existsSync(offlineStageDir2), false, 'Queued remote staging dir 2 must be cleaned when host reconnects')

    for (const jid of [offlineJobId, offlineJobId2]) {
      const rowCleaned = mod.one('SELECT cleanup_pending, cleanup_plan FROM channel_migrations WHERE id=?', jid)
      assert.equal(Number(rowCleaned.cleanup_pending), 0, `cleanup_pending must be cleared after remote cleanup for ${jid}`)
      assert.equal(rowCleaned.cleanup_plan, null)
    }

    // 2b) Host is ONLINE during recoverInterruptedChannelMigrations():
    // Background setImmediate pass cleans orphaned remote staging dir automatically without explicit migration call.
    const onlineJobId = `cmig_${randomUUID()}`
    const onlineStageDir = path.join(remoteChannelsParent, `.aexus-channel-migrate-${onlineJobId}`)
    fs.mkdirSync(path.join(onlineStageDir, '.aexus-channel'), { recursive: true })
    fs.writeFileSync(path.join(onlineStageDir, 'orphan-online.bin'), 'ONLINE_CRASH_STAGE')

    mod.run(
      'INSERT INTO channel_migrations(id,channel_id,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at) VALUES(?,?,?,?,0,NULL,?,?)',
      onlineJobId,
      srcCh.id,
      'running',
      JSON.stringify({
        jobId: onlineJobId,
        entityKind: 'channel',
        entityId: srcCh.id,
        entityName: srcCh.name,
        stage: 'verifying',
        status: 'running',
        from: { kind: 'remote', hostId: flakyHost.id, directory: liveMig.to.directory },
        to: {
          kind: 'remote',
          hostId: flakyHost.id,
          hostName: flakyHost.name,
          os: flakyHost.os,
          directory: path.join(remoteChannelsParent, 'target-online-auto'),
        },
        filesDone: 2,
        filesTotal: 2,
        bytesDone: 512,
        bytesTotal: 512,
        startedAt: nowTs,
        updatedAt: nowTs,
      }),
      nowTs,
      nowTs,
    )

    const recOnline = mod.recoverInterruptedChannelMigrations()
    assert.equal(recOnline.interrupted, 1)

    const deadline = Date.now() + 5000
    while (Date.now() < deadline && fs.existsSync(onlineStageDir)) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(fs.existsSync(onlineStageDir), false, 'Background recovery pass must delete orphaned remote stage dir when host is online')
    const onlineRowAfter = mod.one('SELECT state, cleanup_pending, cleanup_plan FROM channel_migrations WHERE id=?', onlineJobId)
    assert.equal(onlineRowAfter.state, 'interrupted')
    assert.equal(Number(onlineRowAfter.cleanup_pending), 0)
    assert.equal(onlineRowAfter.cleanup_plan, null)

    pass('R5-MIG-02: recoverInterruptedChannelMigrations queues/cleans remote .aexus-channel-migrate-* stages without blocking startup')
  })

  // ===========================================================================
  // Suite 3: R5-MIG-03 — directory-migration.ts fault-tolerant rollback & atomic alias merge
  // ===========================================================================
  {
    // 3a) applyDirectoryNames mid-flight failure where one rollback item ALSO throws:
    // remaining completed items MUST still be rolled back and the original error MUST be preserved.
    const applyRoot = path.join(temp, 'dir-mig-apply-rollback')
    const dirs = ['目录甲', '目录乙', '目录丙', '目录丁']
    for (const d of dirs) {
      fs.mkdirSync(path.join(applyRoot, d), { recursive: true })
      fs.writeFileSync(path.join(applyRoot, d, 'marker.txt'), `content-${d}`, 'utf8')
    }

    const plan = await mod.planDirectoryNames([applyRoot])
    assert.equal(plan.renames.length, 4)

    // Force the 4th rename (index 3) to fail with 'Migration target already exists'
    fs.mkdirSync(plan.renames[3].to, { recursive: true })

    // Fault-inject fsp.rename ONLY when rolling back plan.renames[1] (renaming to -> from)
    const origRename = fsp.rename.bind(fsp)
    let injectedRollbackFailure = false
    fsp.rename = async (oldPath, newPath) => {
      if (oldPath === plan.renames[1].to && newPath === plan.renames[1].from) {
        injectedRollbackFailure = true
        throw Object.assign(new Error('Simulated EACCES during single-entry rollback'), { code: 'EACCES' })
      }
      return origRename(oldPath, newPath)
    }

    try {
      await assert.rejects(
        () => mod.applyDirectoryNames(plan),
        /Migration target already exists/,
        'Original migration failure must not be masked by a rollback error',
      )
    } finally {
      fsp.rename = origRename
    }

    assert.equal(injectedRollbackFailure, true, 'Fault injection must have triggered on entry 1 rollback')
    // Entry 2 (rolled back before entry 1) and Entry 0 (rolled back AFTER entry 1 threw!) must both be restored
    for (const idx of [0, 2]) {
      const restoredFrom = plan.renames[idx].from
      const st = fs.lstatSync(restoredFrom)
      assert.equal(st.isDirectory() && !st.isSymbolicLink(), true, `Entry ${idx} (${restoredFrom}) must be restored to a real directory`)
      assert.equal(fs.existsSync(plan.renames[idx].to), false, `Entry ${idx} target must no longer exist after rollback`)
      assert.equal(fs.readFileSync(path.join(restoredFrom, 'marker.txt'), 'utf8'), `content-${path.basename(restoredFrom)}`)
    }

    // 3b) rollbackDirectoryNames continues past obstructed/missing entries without clobbering real directories
    const rbRoot = path.join(temp, 'dir-mig-explicit-rollback')
    for (const d of ['项目一', '项目二', '项目三']) {
      fs.mkdirSync(path.join(rbRoot, d), { recursive: true })
      fs.writeFileSync(path.join(rbRoot, d, 'data.txt'), d, 'utf8')
    }
    const rbPlan = await mod.planDirectoryNames([rbRoot])
    assert.equal(rbPlan.renames.length, 3)
    await mod.applyDirectoryNames(rbPlan)

    // Replace entry 1's symlink with a real directory containing user data (must not be unlinked or clobbered!)
    fs.unlinkSync(rbPlan.renames[1].from)
    fs.mkdirSync(rbPlan.renames[1].from, { recursive: true })
    fs.writeFileSync(path.join(rbPlan.renames[1].from, 'do-not-clobber.txt'), 'SAFE')

    await mod.rollbackDirectoryNames(rbPlan)
    for (const idx of [0, 2]) {
      const st = fs.lstatSync(rbPlan.renames[idx].from)
      assert.equal(st.isDirectory() && !st.isSymbolicLink(), true, `rollbackDirectoryNames must restore entry ${idx}`)
      assert.equal(fs.readFileSync(path.join(rbPlan.renames[idx].from, 'data.txt'), 'utf8'), path.basename(rbPlan.renames[idx].from))
    }
    assert.equal(fs.readFileSync(path.join(rbPlan.renames[1].from, 'do-not-clobber.txt'), 'utf8'), 'SAFE')

    // 3c) mergeDirectoryRenameAliases & applyDirectoryNames(..., { persistAliases: true }) atomic merge + chain rebase
    const aliasRoot = path.join(temp, 'alias-workspace')
    fs.mkdirSync(path.join(aliasRoot, '.aexus-bot'), { recursive: true })
    fs.mkdirSync(path.join(aliasRoot, '员工 甲'), { recursive: true })
    fs.mkdirSync(path.join(aliasRoot, '资料库'), { recursive: true })
    fs.writeFileSync(
      path.join(aliasRoot, '.aexus-bot', 'directory-renames.json'),
      JSON.stringify({
        version: 1,
        aliases: [
          { from: '旧版员工', to: '员工 甲' },
          { from: 'keep-existing', to: 'docs' },
        ],
      }),
      'utf8',
    )

    const aliasPlan = await mod.planDirectoryNames([aliasRoot])
    await mod.applyDirectoryNames(aliasPlan, { persistAliases: true })

    const aliasMetaFile = path.join(aliasRoot, '.aexus-bot', 'directory-renames.json')
    const parsedMeta = JSON.parse(fs.readFileSync(aliasMetaFile, 'utf8'))
    assert.equal(parsedMeta.version, 1)
    const aliasMap = new Map(parsedMeta.aliases.map((a) => [a.from, a.to]))
    const migratedEmpRel = path.basename(mod.migratedPath(path.join(aliasRoot, '员工 甲'), aliasPlan))
    const migratedLibRel = path.basename(mod.migratedPath(path.join(aliasRoot, '资料库'), aliasPlan))
    assert.equal(aliasMap.get('员工 甲'), migratedEmpRel)
    assert.equal(aliasMap.get('资料库'), migratedLibRel)
    assert.equal(aliasMap.get('旧版员工'), migratedEmpRel, 'Existing transitive alias must rebase cleanly to new target')
    assert.equal(aliasMap.get('keep-existing'), 'docs', 'Unrelated existing aliases must be preserved')
    const leftoverTmps = fs.readdirSync(path.join(aliasRoot, '.aexus-bot')).filter((n) => n.endsWith('.tmp'))
    assert.deepEqual(leftoverTmps, [], 'Atomic alias write must leave zero temporary files')

    pass('R5-MIG-03: applyDirectoryNames & rollbackDirectoryNames continue past per-item rollback failures and merge directory-renames.json atomically')
  }

  console.log(`\nALL ${passed.length} SEAT-08 ROUND 5 REGRESSION SUITES PASSED`)
} finally {
  try {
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
