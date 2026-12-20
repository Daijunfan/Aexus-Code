// Round 6 Seat 09 regression suite covering R6-MIG-01:
// 1. flushPendingRemoteStageCleanups clears cleanup_pending = 0 when remoteError() rewrites
//    missing remote working directory errors to "云端工作目录不存在：..." (both primary copy-remove
//    and fallback remove-directory paths), as well as English "Target working directory does not exist".
// 2. recoverInterruptedChannelMigrations preserves post-commit semantics when progress.stage === 'cleaning':
//    marks state = 'completed', progress.stage = 'completed', progress.status = 'completed', rolledBack = false,
//    preserves any existing source cleanup_plan without overwriting it with a remote-stage plan for the
//    already-promoted target, and safely completes/clears pending source cleanup.
// 3. card-migrate.ts clears stale clineConfigRoot and piConfigRoot alongside nativeConfigRoot while
//    preserving nativeSessionRefs archive history.
// 4. asset-naming.ts isolates per-mount errors in the remote directory-rollback loop so one failing
//    remote rollback does not abort rolling back remaining remote mounts, local directories, or sessions.json.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r6-09-')))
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
  AEXUS_TEST_FORCE_INVALID_STAGE: process.env.AEXUS_TEST_FORCE_INVALID_STAGE,
  PATH: process.env.PATH,
}

let mod
try {
  const fakeHome = path.join(temp, 'fake-home')
  const unitHome = path.join(temp, 'app-home')
  const unitWorkspaces = path.join(temp, 'workspaces')
  const remoteCloudRoot = path.join(temp, 'remote-cloud-root')
  const remoteCloudRootB = path.join(temp, 'remote-cloud-root-b')
  const sshBin = path.join(temp, 'ssh-bin')
  const tunnelDir = path.join(temp, 'tunnel-dir')
  const forceInvalidStageFlag = path.join(temp, 'force-invalid-stage.flag')

  for (const d of [fakeHome, unitHome, unitWorkspaces, remoteCloudRoot, remoteCloudRootB, sshBin]) {
    fs.mkdirSync(d, { recursive: true })
  }
  fs.cpSync(path.join(root, 'Modules', 'Tunnel'), tunnelDir, { recursive: true })

  // Allow deterministic testing of the fallback remove-directory branch in flushPendingRemoteStageCleanups
  const patchTargetFile = fs.existsSync(path.join(tunnelDir, 'workspace_transfer.py'))
    ? path.join(tunnelDir, 'workspace_transfer.py')
    : path.join(tunnelDir, 'workspace_files.py')
  fs.appendFileSync(
    patchTargetFile,
    `
import os as _r6_os, pathlib as _r6_pathlib
_r6_orig_wf = workspace_files
def workspace_files(root, operation, op_args=None):
    op_args = op_args or {}
    flag = _r6_os.environ.get("AEXUS_TEST_FORCE_INVALID_STAGE", "")
    if operation == "copy-remove" and flag and _r6_pathlib.Path(flag).exists():
        raise ValueError("Invalid transfer staging path")
    return _r6_orig_wf(root, operation, op_args)
`,
    'utf8',
  )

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
os.execv('/bin/sh', ['sh', '-c', args[-1]])
`,
    { mode: 0o755 },
  )

  process.env.HOME = fakeHome
  process.env.AEXUS_BOT_HOME = unitHome
  process.env.AEXUS_BOT_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_TUNNEL_DIR = tunnelDir
  process.env.AEXUS_BOT_MIGRATION_TRANSPORT = 'chunks'
  process.env.AEXUS_TEST_FORCE_INVALID_STAGE = forceInvalidStageFlag
  process.env.PATH = `${sshBin}:${process.env.PATH}`

  const bundleOut = path.join(temp, 'seat-r6-09-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export * from './src/main/channel-migration.ts'
        export * from './src/main/card-migrate.ts'
        export * from './src/main/asset-naming.ts'
        export { invalidateAssetCatalog, assetCatalog } from './src/main/assets.ts'
        export * from './src/main/channels.ts'
        export * from './src/main/channel-store.ts'
        export * from './src/main/channel-persistence.ts'
        export * from './src/main/channel-storage.ts'
        export { createCloudHost } from './src/main/cloud-hosts.ts'
        export { withCaller } from './src/main/authorization.ts'
        export { patchSession, readStoreReadOnly } from './src/main/store.ts'
        export { closeRemoteFiles } from './src/main/tunnel.ts'
        export { remoteError } from './src/main/tunnel-files.ts'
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
  // Suite 1: flushPendingRemoteStageCleanups clears cleanup_pending = 0 on
  //          "云端工作目录不存在：/missing" (both primary and fallback paths)
  // ===========================================================================
  await asOperator(async () => {
    const cloudHost = mod.createCloudHost({
      name: 'Seat09 R6 Cloud Host A',
      host: 'seat09-r6-a.local',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: remoteCloudRoot,
    })
    const ch = await mod.channelOperation('channel.create', {
      name: 'Seat09 Cleanup Channel',
      engine: { kind: 'external', location: 'local', name: 'seat09-pub' },
    })

    // Verify remoteError() actually rewrites "Target working directory does not exist: /missing"
    const sampleRewritten = mod.remoteError('Target working directory does not exist: /missing')
    assert.match(sampleRewritten.message, /^云端工作目录不存在：\/missing/)

    const nowTs = Date.now() - 1000
    // 1a) Primary copy-remove path: parentDir does not exist on remote host -> Tunnel bridge/RemoteFiles
    //     throws remoteError("Target working directory does not exist: ...") -> "云端工作目录不存在：..."
    const missingParentDir = path.join(remoteCloudRoot, 'missing-parent-dir')
    const jobIdPrimary = `cmig_${randomUUID()}`
    mod.run(
      'INSERT INTO channel_migrations(id,channel_id,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?)',
      jobIdPrimary,
      ch.id,
      'interrupted',
      JSON.stringify({
        jobId: jobIdPrimary,
        entityKind: 'channel',
        entityId: ch.id,
        entityName: ch.name,
        stage: 'interrupted',
        status: 'interrupted',
        from: { kind: 'local', directory: ch.storage.directory },
        to: { kind: 'remote', hostId: cloudHost.id, directory: path.join(missingParentDir, 'chan-target') },
        filesDone: 0,
        filesTotal: 1,
        bytesDone: 0,
        bytesTotal: 128,
        startedAt: nowTs,
        updatedAt: nowTs,
        rolledBack: true,
      }),
      JSON.stringify({
        kind: 'remote-stage',
        hostId: cloudHost.id,
        parentDir: missingParentDir,
        stageName: `.aexus-channel-migrate-${jobIdPrimary}`,
      }),
      nowTs,
      nowTs,
    )

    const cleanedPrimary = await mod.flushPendingRemoteStageCleanups(cloudHost.id)
    assert.equal(cleanedPrimary, 1, 'flushPendingRemoteStageCleanups must treat 云端工作目录不存在： as cleaned')
    const rowPrimary = mod.one('SELECT cleanup_pending, cleanup_plan FROM channel_migrations WHERE id=?', jobIdPrimary)
    assert.equal(Number(rowPrimary.cleanup_pending), 0)
    assert.equal(rowPrimary.cleanup_plan, null)

    // 1b) Fallback remove-directory path: parentDir exists, copy-remove throws "Invalid transfer staging path",
    //     and stageFull directory does not exist -> throws "云端工作目录不存在：..." at :595!
    const existingParentDir = path.join(remoteCloudRoot, 'existing-parent-dir')
    fs.mkdirSync(existingParentDir, { recursive: true })
    fs.writeFileSync(forceInvalidStageFlag, '1', 'utf8')
    const jobIdFallback = `cmig_${randomUUID()}`
    try {
      mod.run(
        'INSERT INTO channel_migrations(id,channel_id,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?)',
        jobIdFallback,
        ch.id,
        'interrupted',
        JSON.stringify({
          jobId: jobIdFallback,
          entityKind: 'channel',
          entityId: ch.id,
          entityName: ch.name,
          stage: 'interrupted',
          status: 'interrupted',
          from: { kind: 'local', directory: ch.storage.directory },
          to: { kind: 'remote', hostId: cloudHost.id, directory: path.join(existingParentDir, 'chan-target-2') },
          filesDone: 0,
          filesTotal: 1,
          bytesDone: 0,
          bytesTotal: 128,
          startedAt: nowTs,
          updatedAt: nowTs,
          rolledBack: true,
        }),
        JSON.stringify({
          kind: 'remote-stage',
          hostId: cloudHost.id,
          parentDir: existingParentDir,
          stageName: `.aexus-channel-migrate-${jobIdFallback}`,
        }),
        nowTs,
        nowTs,
      )

      const cleanedFallback = await mod.flushPendingRemoteStageCleanups(cloudHost.id)
      assert.equal(cleanedFallback, 1, 'Fallback remove-directory branch must also clear cleanup_pending on 云端工作目录不存在：')
      const rowFallback = mod.one('SELECT cleanup_pending, cleanup_plan FROM channel_migrations WHERE id=?', jobIdFallback)
      assert.equal(Number(rowFallback.cleanup_pending), 0)
      assert.equal(rowFallback.cleanup_plan, null)
    } finally {
      fs.rmSync(forceInvalidStageFlag, { force: true })
    }

    pass('R6-MIG-01 (1): flushPendingRemoteStageCleanups clears cleanup_pending=0 on "云端工作目录不存在：/missing" across primary & fallback paths')
  })

  // ===========================================================================
  // Suite 2: recoverInterruptedChannelMigrations preserves committed semantics
  //          when progress.stage === 'cleaning' (no rolledBack:true, no remote-stage overwrite)
  // ===========================================================================
  await asOperator(async () => {
    const cloudHostB = mod.createCloudHost({
      name: 'Seat09 R6 Cloud Host B',
      host: 'seat09-r6-b.local',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: remoteCloudRootB,
    })
    const ch = await mod.channelOperation('channel.create', {
      name: 'Seat09 Cleaning Recovery Channel',
      engine: { kind: 'external', location: 'local', name: 'seat09-clean-pub' },
    })

    const oldLocalSourceDir = ch.storage.directory
    fs.mkdirSync(oldLocalSourceDir, { recursive: true })
    fs.writeFileSync(path.join(oldLocalSourceDir, 'legacy-post.md'), 'old source file to clean after commit')

    const promotedRemoteDir = path.join(remoteCloudRootB, 'channels', 'promoted-cleaning-channel')
    fs.mkdirSync(path.join(promotedRemoteDir, '.aexus-channel'), { recursive: true })
    fs.writeFileSync(path.join(promotedRemoteDir, '.aexus-channel', 'manifest.json'), '{"version":1}\n')
    fs.writeFileSync(path.join(promotedRemoteDir, 'legacy-post.md'), 'committed remote payload')

    // Simulate post-transaction state right after setChannelStorage committed (:463, :480-483)
    const committedRemoteStorage = {
      kind: 'remote',
      hostId: cloudHostB.id,
      hostName: cloudHostB.name,
      directory: promotedRemoteDir,
      slug: 'promoted-cleaning-channel',
      managed: true,
      migratedAt: Date.now() - 500,
      storageVersion: 1,
    }
    mod.setChannelStorage(ch.id, committedRemoteStorage)

    const cleaningJobId = `cmig_${randomUUID()}`
    const sourceCleanupPlan = {
      from: { kind: 'local', directory: oldLocalSourceDir, slug: path.basename(oldLocalSourceDir), managed: true, storageVersion: 1 },
      fromLegacyLocal: false,
    }
    const startedAt = Date.now() - 1000
    mod.run(
      'INSERT INTO channel_migrations(id,channel_id,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?)',
      cleaningJobId,
      ch.id,
      'running',
      JSON.stringify({
        jobId: cleaningJobId,
        entityKind: 'channel',
        entityId: ch.id,
        entityName: ch.name,
        stage: 'cleaning',
        status: 'running',
        from: { kind: 'local', directory: oldLocalSourceDir, managed: true },
        to: { kind: 'remote', hostId: cloudHostB.id, hostName: cloudHostB.name, os: cloudHostB.os, directory: promotedRemoteDir, managed: true },
        filesDone: 2,
        filesTotal: 2,
        bytesDone: 64,
        bytesTotal: 64,
        startedAt,
        updatedAt: startedAt,
      }),
      JSON.stringify(sourceCleanupPlan),
      startedAt,
      startedAt,
    )

    const rec = mod.recoverInterruptedChannelMigrations()
    assert.equal(rec.interrupted, 0, 'Already-committed stage=cleaning job must NOT be counted as rolled-back/interrupted')

    const row = mod.one('SELECT state, progress, cleanup_pending, cleanup_plan FROM channel_migrations WHERE id=?', cleaningJobId)
    assert.equal(row.state, 'completed', 'stage=cleaning row must recover to state=completed')
    const recoveredProgress = JSON.parse(String(row.progress))
    assert.equal(recoveredProgress.stage, 'completed')
    assert.equal(recoveredProgress.status, 'completed')
    assert.equal(recoveredProgress.rolledBack, false, 'rolledBack must be false for post-commit cleaning recovery')
    assert.equal(recoveredProgress.error, undefined, 'Post-commit cleaning recovery must not fabricate rollback error text')

    const persistedPlan = row.cleanup_plan ? JSON.parse(String(row.cleanup_plan)) : null
    assert.notEqual(persistedPlan?.kind, 'remote-stage', 'cleanup_plan MUST NOT be overwritten with remote-stage for the promoted target')
    assert.deepEqual(persistedPlan, sourceCleanupPlan, 'Existing source cleanup_plan must be preserved intact')
    assert.equal(Number(row.cleanup_pending), 0, 'Completed local source cleanup must clear cleanup_pending=0')

    assert.equal(fs.existsSync(oldLocalSourceDir), false, 'Old committed local source directory must be cleaned safely')
    assert.equal(
      fs.readFileSync(path.join(promotedRemoteDir, 'legacy-post.md'), 'utf8'),
      'committed remote payload',
      'Promoted remote target directory must remain completely intact',
    )

    // 2b) Remote source -> remote target crash during stage='cleaning':
    //     recoverInterruptedChannelMigrations preserves remote source cleanup_plan and async flush removes old remote source!
    const secondRemoteDir = path.join(remoteCloudRootB, 'channels', 'promoted-cleaning-channel-v2')
    fs.mkdirSync(path.join(secondRemoteDir, '.aexus-channel'), { recursive: true })
    fs.writeFileSync(path.join(secondRemoteDir, '.aexus-channel', 'manifest.json'), '{"version":1}\n')
    fs.writeFileSync(path.join(secondRemoteDir, 'v2.md'), 'v2 remote target')
    mod.setChannelStorage(ch.id, {
      kind: 'remote',
      hostId: cloudHostB.id,
      hostName: cloudHostB.name,
      directory: secondRemoteDir,
      slug: 'promoted-cleaning-channel-v2',
      managed: true,
      migratedAt: Date.now(),
      storageVersion: 1,
    })

    const remoteCleaningJobId = `cmig_${randomUUID()}`
    const remoteSourcePlan = {
      from: { kind: 'remote', hostId: cloudHostB.id, directory: promotedRemoteDir, managed: true, storageVersion: 1 },
      fromLegacyLocal: false,
    }
    mod.run(
      'INSERT INTO channel_migrations(id,channel_id,state,progress,cleanup_pending,cleanup_plan,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?)',
      remoteCleaningJobId,
      ch.id,
      'running',
      JSON.stringify({
        jobId: remoteCleaningJobId,
        entityKind: 'channel',
        entityId: ch.id,
        entityName: ch.name,
        stage: 'cleaning',
        status: 'running',
        from: { kind: 'remote', hostId: cloudHostB.id, directory: promotedRemoteDir, managed: true },
        to: { kind: 'remote', hostId: cloudHostB.id, os: cloudHostB.os, directory: secondRemoteDir, managed: true },
        filesDone: 1,
        filesTotal: 1,
        bytesDone: 32,
        bytesTotal: 32,
        startedAt,
        updatedAt: startedAt,
      }),
      JSON.stringify(remoteSourcePlan),
      startedAt,
      startedAt,
    )

    const rec2 = mod.recoverInterruptedChannelMigrations()
    assert.equal(rec2.interrupted, 0)
    await mod.flushPendingRemoteStageCleanups(cloudHostB.id)

    const row2 = mod.one('SELECT state, progress, cleanup_pending, cleanup_plan FROM channel_migrations WHERE id=?', remoteCleaningJobId)
    assert.equal(row2.state, 'completed')
    assert.equal(JSON.parse(String(row2.progress)).rolledBack, false)
    assert.equal(Number(row2.cleanup_pending), 0)
    assert.deepEqual(JSON.parse(String(row2.cleanup_plan)), remoteSourcePlan)
    assert.equal(fs.existsSync(promotedRemoteDir), false, 'Old managed remote source directory must be cleaned asynchronously')
    assert.equal(fs.readFileSync(path.join(secondRemoteDir, 'v2.md'), 'utf8'), 'v2 remote target', 'New promoted remote target must remain untouched')

    pass('R6-MIG-01 (2): recoverInterruptedChannelMigrations completes stage=cleaning jobs with rolledBack=false and preserves source cleanup_plan')
  })

  // ===========================================================================
  // Suite 3: card-migrate.ts clears clineConfigRoot & piConfigRoot while
  //          preserving nativeSessionRefs archive history
  // ===========================================================================
  await asOperator(async () => {
    const cloudHost = mod.createCloudHost({
      name: 'Seat09 Card Migrate Cloud',
      host: 'seat09-card.local',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: remoteCloudRoot,
    })

    // 3a) Cline employee migration clears clineConfigRoot & clineSessionId while archiving nativeSessions
    const clineSrc = path.join(unitWorkspaces, 'cline-emp-src')
    fs.mkdirSync(clineSrc, { recursive: true })
    fs.writeFileSync(path.join(clineSrc, 'README.md'), '# Cline Worker\n')
    const clineEmpId = 'emp_r6_09_cline'
    const staleClineRoot = path.join(unitHome, 'isolated-profiles', clineEmpId, 'cline-data')
    mod.patchSession(clineEmpId, {
      id: clineEmpId,
      title: 'Seat09 Cline Worker',
      engine: 'cline',
      kind: 'worker',
      workspaceMode: 'local',
      directoryMode: 'default',
      cwd: clineSrc,
      createdAt: Date.now(),
      managementRole: 'employee',
      accessMode: 'trusted',
      clineSessionId: 'cline_sess_before_mig',
      clineConfigRoot: staleClineRoot,
      piConfigRoot: '/tmp/stray-pi-config-root',
      nativeConfigRoot: '/tmp/stray-native-config-root',
    })

    const clineMig = await mod.migrateEmployee({
      id: clineEmpId,
      hostId: null,
      folderName: 'cline-emp-migrated',
      wait: true,
    })
    assert.equal(clineMig.job.status, 'completed')
    const afterCline = mod.readStoreReadOnly().sessions.find((c) => c.id === clineEmpId)
    assert.equal(afterCline.clineSessionId, undefined)
    assert.equal(afterCline.clineConfigRoot, undefined, 'clineConfigRoot must be cleared on migration')
    assert.equal(afterCline.piConfigRoot, undefined, 'piConfigRoot must be cleared on migration')
    assert.equal(afterCline.nativeConfigRoot, undefined, 'nativeConfigRoot must be cleared on migration')
    assert.equal(
      afterCline.nativeSessions?.some((s) => s.engine === 'cline' && s.id === 'cline_sess_before_mig' && s.profile === staleClineRoot),
      true,
      'nativeSessionRefs archive history must preserve prior cline session id & clineConfigRoot profile',
    )

    // 3b) Pi employee migration to Cloud Host clears piConfigRoot, piSessionId, piSessionFile while archiving nativeSessions
    const piSrc = path.join(unitWorkspaces, 'pi-emp-src')
    fs.mkdirSync(piSrc, { recursive: true })
    fs.writeFileSync(path.join(piSrc, 'README.md'), '# Pi Worker\n')
    const piEmpId = 'emp_r6_09_pi'
    const stalePiRoot = path.join(unitHome, 'isolated-profiles', piEmpId, 'pi-agent')
    const stalePiFile = path.join(stalePiRoot, 'sessions', 'pi-session-1.jsonl')
    mod.patchSession(piEmpId, {
      id: piEmpId,
      title: 'Seat09 Pi Worker',
      engine: 'pi',
      kind: 'worker',
      workspaceMode: 'local',
      directoryMode: 'default',
      cwd: piSrc,
      createdAt: Date.now(),
      managementRole: 'employee',
      accessMode: 'trusted',
      piSessionId: 'pi_sess_before_cloud',
      piSessionFile: stalePiFile,
      piConfigRoot: stalePiRoot,
      clineConfigRoot: '/tmp/stray-cline-config-root',
    })

    const piMig = await mod.migrateEmployee({
      id: piEmpId,
      hostId: cloudHost.id,
      wait: true,
    })
    assert.equal(piMig.job.status, 'completed')
    const afterPi = mod.readStoreReadOnly().sessions.find((c) => c.id === piEmpId)
    assert.equal(afterPi.workspaceMode, 'cloud')
    assert.equal(afterPi.piSessionId, undefined)
    assert.equal(afterPi.piSessionFile, undefined)
    assert.equal(afterPi.piConfigRoot, undefined, 'piConfigRoot must be cleared when migrating to Cloud Host')
    assert.equal(afterPi.clineConfigRoot, undefined, 'clineConfigRoot must be cleared when migrating to Cloud Host')
    assert.equal(
      afterPi.nativeSessions?.some((s) => s.engine === 'pi' && s.id === 'pi_sess_before_cloud' && s.profile === stalePiRoot),
      true,
      'nativeSessionRefs archive history must preserve prior pi session id & piConfigRoot profile',
    )

    pass('R6-MIG-01 (3): card-migrate.ts clears clineConfigRoot & piConfigRoot while preserving nativeSessionRefs archive history')
  })

  // ===========================================================================
  // Suite 4: asset-naming.ts isolates per-mount errors in remote directory-rollback
  // ===========================================================================
  await asOperator(async () => {
    const namingHost = mod.createCloudHost({
      name: 'Seat09 Asset Naming Cloud',
      host: 'seat09-naming.local',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: path.join(temp, 'naming-remote-root'),
    })

    const localEmpDir = path.join(unitWorkspaces, 'naming-local-worker')
    fs.mkdirSync(path.join(localEmpDir, '本地 资料'), { recursive: true })
    fs.writeFileSync(path.join(localEmpDir, '本地 资料', 'doc.txt'), 'local-content', 'utf8')

    const localNamingEmpId = 'emp_r6_09_naming_local'
    mod.patchSession(localNamingEmpId, {
      id: localNamingEmpId,
      title: 'Naming Local Worker',
      engine: 'codex',
      kind: 'worker',
      workspaceMode: 'local',
      directoryMode: 'bind',
      cwd: localEmpDir,
      createdAt: Date.now(),
      managementRole: 'employee',
      accessMode: 'trusted',
    })

    const remoteEmpSpecs = [
      { id: 'emp_r6_09_rem_1', dir: path.join(temp, 'naming-remote-root', 'rem-worker-1'), sub: '云端 一' },
      { id: 'emp_r6_09_rem_2', dir: path.join(temp, 'naming-remote-root', 'rem-worker-2'), sub: '云端 二' },
      { id: 'emp_r6_09_rem_3', dir: path.join(temp, 'naming-remote-root', 'rem-worker-3'), sub: '云端 三' },
    ]
    for (const spec of remoteEmpSpecs) {
      fs.mkdirSync(path.join(spec.dir, spec.sub), { recursive: true })
      fs.writeFileSync(path.join(spec.dir, spec.sub, 'item.txt'), spec.id, 'utf8')
      mod.patchSession(spec.id, {
        id: spec.id,
        title: `Remote Naming ${spec.id}`,
        engine: 'codex',
        kind: 'worker',
        workspaceMode: 'cloud',
        hostId: namingHost.id,
        remoteRoot: spec.dir,
        directoryMode: 'bind',
        cwd: spec.dir,
        createdAt: Date.now(),
        managementRole: 'employee',
        accessMode: 'trusted',
      })
    }
    mod.invalidateAssetCatalog()

    const appliedMounts = []
    const rolledBackMounts = []
    const closedIds = []

    const fakeRemote = async (mount, operation, opArgs) => {
      const empId = mount.owner?.employee
      if (operation === 'directory-plan') {
        const entries = fs.existsSync(mount.root)
          ? fs
              .readdirSync(mount.root, { withFileTypes: true })
              .filter((e) => e.isDirectory())
              .map((e, idx) => ({
                name: e.name,
                fromPath: path.join(mount.root, e.name),
                parent: mount.root,
                siblings: [e.name],
                inode: idx + 1,
                device: 1,
              }))
          : []
        return { root: mount.root, directories: entries }
      }
      if (operation === 'directory-apply') {
        if (empId === 'emp_r6_09_rem_3') {
          throw new Error('Simulated mount3 directory-apply failure')
        }
        appliedMounts.push(empId)
        for (const r of opArgs.plan.renames ?? []) {
          if (fs.existsSync(r.from)) fs.renameSync(r.from, r.to)
        }
        return { root: mount.root, applied: (opArgs.plan.renames ?? []).length }
      }
      if (operation === 'directory-rollback') {
        rolledBackMounts.push(empId)
        if (empId === 'emp_r6_09_rem_2') {
          throw new Error('Simulated mount2 directory-rollback SSH failure')
        }
        for (const r of [...(opArgs.plan.renames ?? [])].reverse()) {
          if (fs.existsSync(r.to) && !fs.existsSync(r.from)) fs.renameSync(r.to, r.from)
        }
        return { rolledBack: true }
      }
      throw new Error(`Unexpected fakeRemote op: ${operation}`)
    }

    const preview = await mod.assetNaming({}, async (ids) => closedIds.push(...ids), fakeRemote)
    assert.ok(preview.id, 'Preview must return a plan id')
    assert.ok(preview.local.some((r) => r.from === path.join(localEmpDir, '本地 资料')), 'Preview must include local non-ASCII folder')

    await assert.rejects(
      () => mod.assetNaming({ id: preview.id, apply: true }, async (ids) => closedIds.push(...ids), fakeRemote),
      /Simulated mount3 directory-apply failure/,
      'Original apply error must be rethrown rather than masked by a secondary rollback error',
    )

    assert.deepEqual(appliedMounts, ['emp_r6_09_pi', 'emp_r6_09_rem_1', 'emp_r6_09_rem_2'])
    assert.deepEqual(
      rolledBackMounts,
      ['emp_r6_09_rem_2', 'emp_r6_09_rem_1', 'emp_r6_09_pi'],
      'All earlier remote mounts MUST still be rolled back after Mount 2 rollback throws!',
    )

    // Verify Mount 1 remote directory was restored
    assert.equal(
      fs.readFileSync(path.join(remoteEmpSpecs[0].dir, '云端 一', 'item.txt'), 'utf8'),
      'emp_r6_09_rem_1',
      'Mount 1 directory must be restored on disk',
    )

    // Verify local workspace directory was STILL rolled back (not aborted by Mount 2's remote rollback throw!)
    const localRestoredDir = path.join(localEmpDir, '本地 资料')
    const localStat = fs.lstatSync(localRestoredDir)
    assert.equal(localStat.isDirectory() && !localStat.isSymbolicLink(), true, 'Local directory must be restored to a real folder')
    assert.equal(fs.readFileSync(path.join(localRestoredDir, 'doc.txt'), 'utf8'), 'local-content')

    // Verify failure.json was written with original error and rollbackErrors metadata
    const failureJsonPath = path.join(unitHome, 'backups', `directory-migration-${preview.id}`, 'failure.json')
    assert.equal(fs.existsSync(failureJsonPath), true, 'Backup failure.json must still be written')
    const failureReport = JSON.parse(fs.readFileSync(failureJsonPath, 'utf8'))
    assert.match(failureReport.error, /Simulated mount3 directory-apply failure/)
    assert.equal(failureReport.rolledBack, false)
    assert.equal(Array.isArray(failureReport.rollbackErrors) && failureReport.rollbackErrors.length === 1, true)
    assert.match(failureReport.rollbackErrors[0].error, /Simulated mount2 directory-rollback SSH failure/)

    pass('R6-MIG-01 (4): asset-naming.ts isolates per-mount remote directory-rollback errors and completes remaining remote + local rollback')
  })

  console.log(`\nALL ${passed.length} SEAT-09 ROUND 6 REGRESSION SUITES PASSED`)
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
