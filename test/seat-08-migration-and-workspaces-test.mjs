// Seat 08 regression suite covering CAT2-05, CAT2-06, CAT3-03, CAT3-05, CAT3-08,
// CAT3-14, CAT3-15, CAT5-04, and CAT6-10.
// Uses isolated disposable AEXUS_BOT_HOME and local deterministic SSH/tunnel fixtures;
// touches zero real user state and makes zero paid model calls.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'
import { localTunnel } from './fixtures/local-tunnel.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat08-')))
const passed = []
const pass = (label) => {
  passed.push(label)
  console.log('PASS ' + label)
}

try {
  // ---------------------------------------------------------------------------
  // Bundle Seat 08 modules in an isolated temp home for direct unit + RPC checks
  // ---------------------------------------------------------------------------
  const unitHome = path.join(temp, 'unit-home')
  const unitWorkspaces = path.join(temp, 'unit-workspaces')
  const sshBin = path.join(temp, 'ssh-bin')
  const remoteHostA = path.join(temp, 'remote-host-a')
  const remoteHostB = path.join(temp, 'remote-host-b')
  for (const dir of [unitHome, unitWorkspaces, sshBin, remoteHostA, remoteHostB]) {
    fs.mkdirSync(dir, { recursive: true })
  }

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

  const prevEnv = {
    AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
    AEXUS_BOT_WORKSPACES: process.env.AEXUS_BOT_WORKSPACES,
    AEXUS_BOT_TUNNEL_DIR: process.env.AEXUS_BOT_TUNNEL_DIR,
    PATH: process.env.PATH,
  }
  process.env.AEXUS_BOT_HOME = unitHome
  process.env.AEXUS_BOT_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_TUNNEL_DIR = path.join(root, 'Modules', 'Tunnel')
  process.env.PATH = `${sshBin}:${process.env.PATH}`

  const bundleOut = path.join(temp, 'seat08-unit.cjs')
  await build({
    stdin: {
      contents: `
        export * from './src/main/migration-job.ts'
        export * from './src/main/storage-migration.ts'
        export * from './src/main/channel-migration.ts'
        export { collectUsedCloudEmployeePaths } from './src/main/card-migrate.ts'
        export * from './src/main/cloud-hosts.ts'
        export * from './src/main/channels.ts'
        export * from './src/main/channel-store.ts'
        export * from './src/main/channel-storage.ts'
        export * from './src/main/authorization.ts'
        export { closeRemoteFiles } from './src/main/tunnel.ts'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundleOut,
    external: ['electron', 'better-sqlite3'],
    logLevel: 'silent',
  })
  const require = createRequire(import.meta.url)
  const mod = require(bundleOut)

  // ===========================================================================
  // Suite 1: CAT5-04 — Shared migration-job.ts runner & >= 30% LOC reduction
  // ===========================================================================
  {
    const fourFiles = [
      'src/main/storage-migration.ts',
      'src/main/channel-migration.ts',
      'src/main/card-migrate.ts',
      'src/main/chat-migrate.ts',
    ]
    const totalLoc = fourFiles.reduce(
      (sum, rel) => sum + fs.readFileSync(path.join(root, rel), 'utf8').split('\n').length,
      0,
    )
    assert.ok(
      totalLoc <= 3476,
      `Expected >=30% LOC reduction across 4 migration files (<=3476 LOC from 4966 baseline), got ${totalLoc}`,
    )

    const saved = new Map()
    const runner = mod.createMigrationJobRunner(
      {
        save: (job) => saved.set(job.jobId, { ...job }),
        load: (id) => saved.get(id),
        toPublic: ({ owner: _o, fingerprint: _f, clientRequestId: _c, ...pub }) => ({ ...pub }),
      },
      { idPrefix: 'test_', maxRetainedJobs: 3, progressThrottleMs: 120 },
    )

    const mkSummary = (dir) => mod.buildStorageLocationSummary({ kind: 'local', directory: dir })
    const runningCtrl = runner.registerJob({
      entityKey: 'ent:keep-running',
      lockEntity: true,
      buildJob: (jobId, now) => ({
        jobId,
        owner: 'operator',
        entityKind: 'group',
        entityId: 'keep-running',
        entityName: 'Running',
        stage: 'transferring',
        status: 'running',
        from: mkSummary('/a'),
        to: mkSummary('/b'),
        filesDone: 0,
        filesTotal: 1,
        bytesDone: 0,
        bytesTotal: 10,
        startedAt: now,
        updatedAt: now,
        clientRequestId: 'req-1',
        fingerprint: 'fp-1',
      }),
    })

    // Idempotency hit + conflict on mismatched fingerprint
    const hit = runner.findIdempotent({
      owner: 'operator',
      entityKinds: ['group'],
      clientRequestId: 'req-1',
      fingerprint: 'fp-1',
    })
    assert.equal(hit?.job.jobId, runningCtrl.job.jobId)
    assert.throws(
      () =>
        runner.findIdempotent({
          owner: 'operator',
          entityKinds: ['group'],
          clientRequestId: 'req-1',
          fingerprint: 'fp-mismatch',
        }),
      /different migration parameters/,
    )

    // Register 4 terminal jobs and verify MAX_RETAINED_JOBS prunes terminal jobs while keeping runningCtrl
    for (let i = 0; i < 4; i++) {
      const c = runner.registerJob({
        entityKey: `ent:done-${i}`,
        buildJob: (jobId, now) => ({
          jobId,
          owner: 'operator',
          entityKind: 'group',
          entityId: `done-${i}`,
          entityName: `Done ${i}`,
          stage: 'completed',
          status: 'completed',
          from: mkSummary('/a'),
          to: mkSummary('/b'),
          filesDone: 1,
          filesTotal: 1,
          bytesDone: 1,
          bytesTotal: 1,
          startedAt: now,
          updatedAt: now,
          completedAt: now,
        }),
      })
      runner.finishJob(c.job.jobId)
    }
    assert.equal(runner.jobsById.size, 3)
    assert.ok(runner.jobsById.has(runningCtrl.job.jobId), 'Running job must never be evicted during retention pruning')

    // Committing stage rejects cancel
    runner.updateJob(runningCtrl.job.jobId, { stage: 'switching' }, { forceEmit: true })
    assert.throws(() => runner.cancel({ jobId: runningCtrl.job.jobId }), /already committing/)
    runner.finishJob(runningCtrl.job.jobId, true)

    pass(`CAT5-04: Shared migration-job.ts runner verified and 4 migration files slimmed to ${totalLoc} LOC (from 4,966 baseline)`)
  }

  // ===========================================================================
  // Suite 2: CAT3-05 & CAT3-08 — Windows Path Normalization & Host Collisions
  // ===========================================================================
  {
    assert.equal(mod.normalizeHostPath('C:/Work/Bot\\', 'windows'), 'c:\\work\\bot')
    assert.equal(mod.normalizeHostPath('c:\\work\\bot', 'windows'), 'c:\\work\\bot')
    assert.equal(mod.normalizeHostPath('C:/', 'windows'), 'c:\\')
    assert.equal(mod.isSameHostPath('C:\\Work\\Bot', 'c:/work/bot/', 'windows'), true)
    assert.equal(mod.isSameHostPath('/srv/Work/Bot', '/srv/work/bot', 'linux'), false)
    assert.equal(mod.isHostPathOverlap('C:\\Work', 'c:/work/bot/sub', 'windows'), true)
    assert.equal(mod.isHostPathOverlap('C:\\Work\\Bot', 'c:\\work\\bot2', 'windows'), false)

    // Register two duplicate Windows cloud host records sharing host:port
    const winHost1 = mod.createCloudHost({
      name: 'Win Lab Primary',
      host: 'win-lab.internal',
      port: 2222,
      user: 'djf',
      os: 'windows',
      defaultDirectory: 'C:\\Workspaces',
    })
    const winHost2 = mod.createCloudHost({
      name: 'Win Lab Duplicate Record',
      host: 'WIN-LAB.INTERNAL',
      port: 2222,
      user: 'djf',
      os: 'windows',
      defaultDirectory: 'c:/workspaces/',
    })

    // CAT3-05: channel-migration sameStorageLocation, pathsOverlapSameHost, isProtectedPath
    assert.equal(
      mod.sameStorageLocation(
        { kind: 'remote', hostId: winHost1.id, directory: 'C:\\Channels\\DailyNews\\' },
        { kind: 'remote', hostId: winHost2.id, directory: 'c:/channels/dailynews' },
      ),
      true,
    )
    assert.equal(
      mod.pathsOverlapSameHost(
        { kind: 'remote', hostId: winHost1.id, directory: 'C:\\Channels' },
        { kind: 'remote', hostId: winHost2.id, directory: 'c:/channels/dailynews/sub' },
      ),
      true,
    )
    assert.equal(
      mod.pathsOverlapSameHost(
        { kind: 'remote', hostId: winHost1.id, directory: 'C:\\Channels\\Alpha' },
        { kind: 'remote', hostId: winHost2.id, directory: 'c:\\channels\\alpha-2' },
      ),
      false,
    )

    const winTarget2 = mod.cloudHostTarget(winHost2.id)
    const protectedSet = {
      local: new Set(),
      remote: [{ hostId: winHost2.id, remote: winTarget2, os: 'windows', directory: 'c:/workspaces/employees/agent-one' }],
    }
    assert.equal(
      mod.isProtectedPath({ kind: 'remote', hostId: winHost1.id, directory: 'C:\\Workspaces' }, protectedSet),
      true,
      'Windows parent directory must be recognized as protecting active child workspace across duplicate host records',
    )
    assert.equal(
      mod.isProtectedPath({ kind: 'remote', hostId: winHost1.id, directory: 'C:\\OtherRoot' }, protectedSet),
      false,
    )

    // CAT3-08: card-migrate collectUsedCloudEmployeePaths across case/slash & duplicate host records
    const mockStore = {
      access: { secretaryIds: [], governorIds: [] },
      sessions: [
        {
          id: 'emp-1',
          title: 'Win Worker 1',
          engine: 'codex',
          workspaceMode: 'cloud',
          hostId: winHost1.id,
          cwd: 'C:\\Workspaces\\employees\\BotAlpha\\',
          createdAt: 1,
        },
      ],
    }
    const used = mod.collectUsedCloudEmployeePaths(mockStore, winHost2.id, winTarget2)
    assert.equal(used.has(mod.normalizeHostPath('c:/workspaces/employees/botalpha', 'windows')), true)

    mod.removeCloudHost(winHost1.id)
    mod.removeCloudHost(winHost2.id)
    pass('CAT3-05 & CAT3-08: Windows case-insensitive/backslash normalization and duplicate host:port collision checks verified')
  }

  // ===========================================================================
  // Suite 3: CAT2-05 & CAT3-15 — Mixed-Case .Aexus-Bot, Dangling/Escaping Symlinks & Ancestor Cleanup Guard
  // ===========================================================================
  {
    assert.equal(mod.isExcludedMigrationEntry(['.Aexus-Bot', 'config.json'], false), true)
    assert.equal(mod.isExcludedMigrationEntry(['.AEXUS-BOT', 'Employees', 'e1'], true), true)
    assert.equal(mod.isExcludedMigrationEntry(['.Aexus-Bot', 'Trash', 'item.json'], true), false)
    assert.equal(mod.isExcludedMigrationEntry(['sub', '.Margin-Reader', 'index.db'], true), true)
    assert.equal(mod.isExcludedMigrationEntry(['.Aexus-Channel', 'manifest.json'], true), true)

    const srcDir = path.join(temp, 'symlink-src')
    const outsideDir = path.join(temp, 'symlink-outside')
    const dstDir = path.join(temp, 'symlink-dst')
    fs.mkdirSync(path.join(srcDir, '.Aexus-Bot', 'employees'), { recursive: true })
    fs.mkdirSync(path.join(srcDir, 'docs'), { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET')
    fs.writeFileSync(path.join(srcDir, '.Aexus-Bot', 'internal.json'), '{"secret":true}')
    fs.writeFileSync(path.join(srcDir, 'docs', 'readme.md'), '# Hello Seat 08\n')

    // 1) Valid internal relative symlink
    const validLink = path.join(srcDir, 'docs', 'readme-alias.md')
    fs.symlinkSync('readme.md', validLink)
    // 2) Dangling relative symlink
    const danglingLink = path.join(srcDir, 'docs', 'dangling.md')
    fs.symlinkSync('does-not-exist.md', danglingLink)
    // 3) Escaping relative symlink
    const escapingLink = path.join(srcDir, 'docs', 'escape.txt')
    fs.symlinkSync('../../symlink-outside/secret.txt', escapingLink)
    // 4) Intermediate directory symlink escaping outside root
    const dirEscape = path.join(srcDir, 'bridge')
    fs.symlinkSync('../symlink-outside', dirEscape)

    const realSrc = fs.realpathSync(srcDir)
    assert.equal(mod.isSafeInternalSymlink(realSrc, validLink, 'readme.md'), true)
    assert.equal(mod.isSafeInternalSymlink(realSrc, danglingLink, 'does-not-exist.md'), false)
    assert.equal(mod.isSafeInternalSymlink(realSrc, escapingLink, '../../symlink-outside/secret.txt'), false)
    assert.equal(mod.isSafeInternalSymlink(realSrc, dirEscape, '../symlink-outside'), false)

    const scan = await mod.scanMigrationSource(mod.buildLocalMigrationEndpoint(realSrc), {
      preserveTrash: false,
      strictLinks: false,
    })
    assert.equal(scan.files, 1, 'Mixed-case .Aexus-Bot must be excluded from scan')
    assert.equal(scan.symlinks, 1, 'Only safe non-dangling internal symlink may be counted')

    const staged = await mod.transferMigrationDirectory({
      jobId: 'mig_seat08_symlink_check',
      source: mod.buildLocalMigrationEndpoint(realSrc),
      target: mod.buildLocalMigrationEndpoint(dstDir),
      mode: 'create',
      preserveTrash: false,
      strictLinks: false,
    })
    await staged.promote()
    assert.equal(fs.existsSync(path.join(dstDir, '.Aexus-Bot')), false)
    assert.equal(fs.readFileSync(path.join(dstDir, 'docs', 'readme.md'), 'utf8'), '# Hello Seat 08\n')
    assert.equal(fs.lstatSync(path.join(dstDir, 'docs', 'readme-alias.md')).isSymbolicLink(), true)
    assert.equal(fs.existsSync(path.join(dstDir, 'docs', 'dangling.md')), false)
    assert.equal(fs.existsSync(path.join(dstDir, 'docs', 'escape.txt')), false)
    assert.equal(fs.existsSync(path.join(dstDir, 'bridge')), false)

    // CAT3-15: cleanupMigrationSource blocks deleting an ancestor of any protected workspace
    const parentContainer = path.join(temp, 'ancestor-container')
    const activeChild = path.join(parentContainer, 'team', 'active-bot')
    fs.mkdirSync(activeChild, { recursive: true })
    fs.writeFileSync(path.join(activeChild, 'keep.md'), 'active workspace')
    await assert.rejects(
      () => mod.cleanupMigrationSource(mod.buildLocalMigrationEndpoint(parentContainer), [activeChild]),
      /protected by another workspace or system root/,
    )
    assert.equal(fs.existsSync(path.join(activeChild, 'keep.md')), true)

    // Remote Windows ancestor guard
    const fakeWinEndpoint = mod.buildRemoteMigrationEndpoint(
      'win-h1',
      'WinHost',
      { host: 'win.local', os: 'windows', directory: 'C:\\Workspaces' },
      'C:\\Workspaces',
    )
    await assert.rejects(
      () => mod.cleanupMigrationSource(fakeWinEndpoint, ['c:/workspaces/employees/active-agent']),
      /protected by another workspace or system root/,
    )

    pass('CAT2-05 & CAT3-15: Mixed-case .Aexus-Bot exclusion, dangling/escaping symlink rejection, and ancestor cleanup guard verified')
  }

  // ===========================================================================
  // Suite 4 (Part A): CAT3-14 — bind mode partial-entry rollback (local, ssh-tar-stream, tunnel-chunks)
  // ===========================================================================
  {
    for (const transportMode of ['local', 'ssh-tar-stream', 'tunnel-chunks']) {
      const src = path.join(temp, `bind-src-${transportMode}`)
      const boundTarget = path.join(temp, `bind-dst-${transportMode}`)
      fs.mkdirSync(path.join(src, 'new-subdir'), { recursive: true })
      fs.writeFileSync(path.join(src, 'migrated-note.md'), `hello from ${transportMode}`)
      fs.writeFileSync(path.join(src, 'new-subdir', 'nested.txt'), 'nested payload')

      fs.mkdirSync(path.join(boundTarget, 'existing-dir'), { recursive: true })
      fs.writeFileSync(path.join(boundTarget, 'preexisting.txt'), 'DO NOT TOUCH')
      fs.writeFileSync(path.join(boundTarget, 'existing-dir', 'keep.txt'), 'KEEP ME')

      const prevTransport = process.env.AEXUS_BOT_MIGRATION_TRANSPORT
      if (transportMode === 'tunnel-chunks') process.env.AEXUS_BOT_MIGRATION_TRANSPORT = 'chunks'
      else delete process.env.AEXUS_BOT_MIGRATION_TRANSPORT

      try {
        const sourceEp = mod.buildLocalMigrationEndpoint(src)
        const targetEp =
          transportMode === 'local'
            ? mod.buildLocalMigrationEndpoint(boundTarget)
            : mod.buildRemoteMigrationEndpoint(
                'fake-ssh-host',
                'FakeSSH',
                { host: 'fake-ssh.local', os: 'linux', directory: path.dirname(boundTarget) },
                boundTarget,
              )

        const staged = await mod.transferMigrationDirectory({
          jobId: `mig_bind_${transportMode.replaceAll('-', '_')}`,
          source: sourceEp,
          target: targetEp,
          mode: 'bind',
          preserveTrash: false,
          strictLinks: false,
        })
        assert.equal(
          staged.transferMethod,
          transportMode === 'local' ? 'local-copy' : transportMode,
        )
        await staged.promote()
        assert.equal(fs.readFileSync(path.join(boundTarget, 'preexisting.txt'), 'utf8'), 'DO NOT TOUCH')
        assert.equal(fs.readFileSync(path.join(boundTarget, 'migrated-note.md'), 'utf8'), `hello from ${transportMode}`)
        assert.equal(fs.readFileSync(path.join(boundTarget, 'new-subdir', 'nested.txt'), 'utf8'), 'nested payload')

        // Simulate post-promote switch failure -> rollback() must remove ONLY newly promoted entries!
        await staged.rollback()
        assert.equal(fs.readFileSync(path.join(boundTarget, 'preexisting.txt'), 'utf8'), 'DO NOT TOUCH')
        assert.equal(fs.readFileSync(path.join(boundTarget, 'existing-dir', 'keep.txt'), 'utf8'), 'KEEP ME')
        assert.equal(fs.existsSync(path.join(boundTarget, 'migrated-note.md')), false)
        assert.equal(fs.existsSync(path.join(boundTarget, 'new-subdir')), false)
      } finally {
        if (prevTransport === undefined) delete process.env.AEXUS_BOT_MIGRATION_TRANSPORT
        else process.env.AEXUS_BOT_MIGRATION_TRANSPORT = prevTransport
      }
    }
    pass('CAT3-14 (bind rollback): local-copy, ssh-tar-stream, and tunnel-chunks remove only newly promoted entries on rollback')
  }

  // ===========================================================================
  // Suite 5: CAT6-10 — channel.migrate-status --cancel AbortController & rollback draining
  // ===========================================================================
  await mod.withCaller({ principal: { kind: 'operator' }, transport: 'ipc' }, async () => {
    const cancelHost = mod.createCloudHost({
      name: 'Cancel Target Host',
      host: 'cancel-host.local',
      os: 'linux',
      defaultDirectory: remoteHostA,
    })
    const ch = mod.channelRequest('channel.create', {
      name: 'Abortable News Channel',
      engine: { kind: 'external', location: 'local', name: 'Fixture' },
    })
    const { storage: initialStorage } = mod.effectiveChannelStorage(ch.id, ch.name)
    fs.mkdirSync(initialStorage.directory, { recursive: true })
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(initialStorage.directory, `article-${i}.md`), 'content '.repeat(2048))
    }

    let resolveEnteredHook
    const enteredHook = new Promise((r) => { resolveEnteredHook = r })
    let releaseHook
    const waitRelease = new Promise((r) => { releaseHook = r })
    let capturedStageDir = ''

    mod.__setChannelMigrationPreVerifyHook(async ({ stageDir }) => {
      capturedStageDir = stageDir
      resolveEnteredHook(stageDir)
      await waitRelease
    })

    try {
      const started = await mod.migrateChannelStorage({
        id: ch.id,
        hostId: cancelHost.id,
        wait: false,
      })
      await enteredHook
      assert.equal(fs.existsSync(capturedStageDir), true, 'Remote staging directory must exist while migration is active')

      const cancelSnap = mod.getChannelMigrationStatus({ jobId: started.jobId, cancel: true })
      assert.equal(cancelSnap.jobId, started.jobId)
      releaseHook()

      const settled = await mod.cancelChannelMigrationAndWait({ jobId: started.jobId })
      assert.equal(settled.status, 'cancelled')
      assert.equal(settled.stage, 'cancelled')
      assert.equal(settled.rolledBack, true)
      assert.equal(fs.existsSync(capturedStageDir), false, 'Remote staging directory must be cleaned before settling cancelled')
      const { storage: afterCancel } = mod.effectiveChannelStorage(ch.id, ch.name)
      assert.equal(afterCancel.kind, 'local')
      assert.equal(afterCancel.directory, initialStorage.directory)
    } finally {
      mod.__setChannelMigrationPreVerifyHook(undefined)
    }
    pass('CAT6-10: channel.migrate-status --cancel aborts AbortController, drains workers, cleans staging, and preserves source')
  })

  try {
    mod.closeChannels?.()
    mod.closeRemoteFiles?.()
  } catch {}

  // Restore process.env before launching isolated headless-core daemon fixtures
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }

  // ===========================================================================
  // Suite 6 & 7: End-to-End Core Daemon Verification (CAT2-06, CAT3-03, CAT3-14 clone & preserveTrash)
  // ===========================================================================
  const daemonOut = path.join(temp, 'seat08-daemon.cjs')
  await build({
    entryPoints: [path.join(root, 'src/main/daemon.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: daemonOut,
    external: ['electron', 'better-sqlite3', 'node-pty'],
    logLevel: 'silent',
  })
  const f = await fixtureCore({}, daemonOut)
  try {
    const tunnelDir = localTunnel(path.join(f.temp, 'tunnel'), root, 'offline-host')
    f.env.AEXUS_BOT_TUNNEL_DIR = tunnelDir
    await f.stop()
    await f.start()

    const rpc = async (cmd, args = {}, auth = null) => {
      const res = await f.request(auth, cmd, args)
      assert.ok(res.ok, `${cmd} failed: ${res.error}`)
      return res.data
    }
    const denied = async (cmd, args = {}, auth = null) => {
      const res = await f.request(auth, cmd, args)
      assert.equal(res.ok, false, `${cmd} should have been denied`)
      return String(res.error || '')
    }

    const remoteRoot = path.join(f.temp, 'cloud-host-root')
    fs.mkdirSync(remoteRoot, { recursive: true })
    const cloudHost = await rpc('host.create', {
      name: 'Seat08 Cloud Host',
      host: 'seat08-cloud.local',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: remoteRoot,
    })

    // -------------------------------------------------------------------------
    // CAT2-06: Manager/Governor symlink escape outside centralizedWorkspacesRoot & isolated downgrade guard
    // -------------------------------------------------------------------------
    const gov = await f.create('GovernorOne', 'governor')
    const mgr = await f.create('ManagerOne', 'manager')
    const worker = await f.create('SourceWorker')
    await rpc('management.bind', { manager: mgr.id, employee: worker.id })
    const govToken = await f.token(gov.id)
    const mgrToken = await f.token(mgr.id)

    const workspacesRoot = f.env.AEXUS_BOT_WORKSPACES
    const outsideEscape = path.join(f.temp, 'outside-workspaces-secret')
    fs.mkdirSync(outsideEscape, { recursive: true })
    const symlinkInsideRoot = path.join(workspacesRoot, 'employees', 'innocent-link')
    fs.mkdirSync(path.dirname(symlinkInsideRoot), { recursive: true })
    fs.symlinkSync(outsideEscape, symlinkInsideRoot)

    await denied(
      'card.clone',
      { id: worker.id, title: 'ManagerForbiddenClone' },
      mgrToken,
    )
    const cloneSymErr = await denied(
      'card.clone',
      { id: worker.id, title: 'EscapedClone', directoryMode: 'bind', cwd: symlinkInsideRoot },
      govToken,
    )
    assert.match(cloneSymErr, /unified workspaces root|symbolic link|symlink/i)

    const migSymErr = await denied(
      'card.migrate',
      { id: worker.id, hostId: null, directoryMode: 'bind', cwd: symlinkInsideRoot, wait: true },
      govToken,
    )
    assert.match(migSymErr, /unified workspaces root|symbolic link|symlink/i)

    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
      const isoEmp = await rpc('card.create', {
        title: 'IsolatedWorker',
        engine: 'codex',
        accessMode: 'isolated',
      })
      const downgradeCloneErr = await denied(
        'card.clone',
        { id: isoEmp.id, title: 'DowngradedClone', accessMode: 'trusted' },
        govToken,
      )
      assert.match(downgradeCloneErr, /downgrade an isolated employee/i)

      const downgradeMigErr = await denied(
        'card.migrate',
        { id: isoEmp.id, hostId: null, folderName: 'downgraded-iso', accessMode: 'trusted', wait: true },
        govToken,
      )
      assert.match(downgradeMigErr, /downgrade an isolated employee/i)
    }
    pass('CAT2-06: Governor symlink escape outside centralizedWorkspacesRoot and non-admin isolated->trusted downgrade blocked')

    // -------------------------------------------------------------------------
    // CAT3-14 (Remote Clone Cleanup & Chunked Remote preserveTrash):
    // -------------------------------------------------------------------------
    fs.mkdirSync(path.join(worker.cwd, '.Aexus-Bot'), { recursive: true })
    fs.mkdirSync(path.join(worker.cwd, '.Margin-Reader'), { recursive: true })
    fs.writeFileSync(path.join(worker.cwd, '.Aexus-Bot', 'stale.json'), '{"internal":1}')
    fs.writeFileSync(path.join(worker.cwd, '.Margin-Reader', 'notes.db'), 'cache')
    fs.writeFileSync(path.join(worker.cwd, 'deliverable.txt'), 'clean workspace copy')

    const remoteClone = await rpc('card.clone', {
      id: worker.id,
      title: 'CloudClonedWorker',
      hostId: cloudHost.id,
      copyWorkspaceFiles: true,
    })
    assert.equal(fs.readFileSync(path.join(remoteClone.cwd, 'deliverable.txt'), 'utf8'), 'clean workspace copy')
    assert.equal(fs.existsSync(path.join(remoteClone.cwd, '.Aexus-Bot')), false)
    assert.equal(fs.existsSync(path.join(remoteClone.cwd, '.aexus-bot')), false)
    assert.equal(fs.existsSync(path.join(remoteClone.cwd, '.Margin-Reader')), false)

    // Chunked remote preserveTrash (localTunnel has no migration_stream.py -> uses copyViaTunnelChunks!)
    const grp = await rpc('chat.create', { name: 'Trash Preservation Room', members: [worker.id] })
    const grpRef = 'group:' + grp.id
    await rpc('conversation.file', {
      conversation: grpRef,
      operation: 'write',
      path: 'active.md',
      content: 'active content',
      create: true,
    })
    await rpc('conversation.file', {
      conversation: grpRef,
      operation: 'write',
      path: 'trashed-draft.md',
      content: 'recoverable across remote chunk migration',
      create: true,
    })
    const tInfo = await rpc('conversation.file', { conversation: grpRef, operation: 'info', path: 'trashed-draft.md' })
    await rpc('conversation.file-trash', {
      conversation: grpRef,
      files: [{ path: '@workspace/trashed-draft.md', version: tInfo.version }],
    })
    assert.equal((await rpc('conversation.files', { conversation: grpRef, state: 'trash' })).total, 1)

    const migToRemote = await rpc('chat.migrate', { id: grp.id, hostId: cloudHost.id, wait: true })
    assert.equal(migToRemote.job.status, 'completed')
    const remoteTrashList = await rpc('conversation.files', { conversation: grpRef, state: 'trash' })
    assert.equal(remoteTrashList.total, 1, 'Trashed file must survive Local -> Remote tunnel-chunks migration')
    assert.equal(remoteTrashList.files[0].path, '@workspace/trashed-draft.md')

    await rpc('conversation.file-restore', {
      conversation: grpRef,
      files: [{ path: '@workspace/trashed-draft.md', trashId: remoteTrashList.files[0].trashId }],
    })
    const restoredRead = await rpc('conversation.file', {
      conversation: grpRef,
      operation: 'read',
      path: 'trashed-draft.md',
    })
    assert.equal(restoredRead.content, 'recoverable across remote chunk migration')
    pass('CAT3-14 (clone & preserveTrash): Remote clone excludes metadata cleanly and tunnel-chunks preserves recoverable trash on remote host')

    // -------------------------------------------------------------------------
    // CAT3-03: Configured Local & Remote Channel Storage Per-Member Subfolder Authorization
    // -------------------------------------------------------------------------
    const alice = await f.create('Alice Analyst')
    const bob = await f.create('Bob Builder')
    const eve = await f.create('Eve Outsider')
    const tAlice = await f.token(alice.id)
    const tBob = await f.token(bob.id)
    const tEve = await f.token(eve.id)

    const newsChan = await rpc('channel.create', {
      name: 'Configured Storage Research Channel',
      engine: { kind: 'external', location: 'local', name: 'Fixture' },
    })
    const chanRef = 'channel:' + newsChan.id
    await f.stop()
    {
      const chanDb = new DatabaseSync(path.join(f.env.AEXUS_BOT_HOME, 'channels', 'channels.sqlite'))
      chanDb
        .prepare('INSERT OR REPLACE INTO channel_membership(channel_id, owner_id, member_ids) VALUES(?, ?, ?)')
        .run(newsChan.id, null, JSON.stringify([alice.id, bob.id]))
      chanDb.close()
    }
    await f.start()

    // Configure explicit dedicated local storage folder on the channel
    const dedicatedLocalParent = path.join(f.temp, 'dedicated-local-channels')
    fs.mkdirSync(dedicatedLocalParent, { recursive: true })
    const localChanMig = await rpc('channel.migrate', {
      id: newsChan.id,
      hostId: null,
      storageDir: dedicatedLocalParent,
      folderName: 'research-channel-local',
      mode: 'create',
      wait: true,
    })
    assert.equal(localChanMig.status, 'completed')

    // Operator writes a shared root file
    await rpc('conversation.file', {
      conversation: chanRef,
      operation: 'write',
      path: 'shared-brief.md',
      content: 'Read-only brief for channel members',
      create: true,
    })

    const wsAliceLocal = await rpc('conversation.workspace', { conversation: chanRef }, tAlice)
    const wsBobLocal = await rpc('conversation.workspace', { conversation: chanRef }, tBob)
    assert.ok(wsAliceLocal.memberDirectory, 'Configured local channel storage must allocate memberDirectory for Alice')
    assert.ok(wsBobLocal.memberDirectory, 'Configured local channel storage must allocate memberDirectory for Bob')
    assert.notEqual(wsAliceLocal.memberDirectory, wsBobLocal.memberDirectory)
    assert.equal(wsAliceLocal.memberPath, path.join(wsAliceLocal.root, wsAliceLocal.memberDirectory))
    assert.ok(fs.existsSync(wsAliceLocal.memberPath), 'Alice member subfolder must be provisioned on local channel storage')

    // Alice reads shared root file and writes/mkdirs/trashes/restores inside her own memberDirectory
    assert.equal(
      (await rpc('conversation.file', { conversation: chanRef, operation: 'read', path: 'shared-brief.md' }, tAlice)).content,
      'Read-only brief for channel members',
    )
    await rpc(
      'conversation.file',
      { conversation: chanRef, operation: 'mkdir', path: `${wsAliceLocal.memberDirectory}/drafts` },
      tAlice,
    )
    await rpc(
      'conversation.file',
      {
        conversation: chanRef,
        operation: 'write',
        path: `${wsAliceLocal.memberDirectory}/drafts/summary.md`,
        content: 'Alice local channel summary',
        create: true,
      },
      tAlice,
    )
    const aliceTrashLocal = await rpc(
      'conversation.file',
      { conversation: chanRef, operation: 'trash', path: `${wsAliceLocal.memberDirectory}/drafts/summary.md` },
      tAlice,
    )
    await rpc('conversation.file', { conversation: chanRef, operation: 'restore', id: aliceTrashLocal.id }, tAlice)
    assert.equal(
      (
        await rpc(
          'conversation.file',
          { conversation: chanRef, operation: 'read', path: `${wsAliceLocal.memberDirectory}/drafts/summary.md` },
          tBob,
        )
      ).content,
      'Alice local channel summary',
    )

    // Alice is blocked from writing to root or Bob's subfolder; Eve (non-member) is blocked completely
    await denied(
      'conversation.file',
      { conversation: chanRef, operation: 'write', path: 'shared-brief.md', content: 'overwrite root' },
      tAlice,
    )
    await denied(
      'conversation.file',
      { conversation: chanRef, operation: 'write', path: 'unauthorized-root.md', content: 'nope', create: true },
      tAlice,
    )
    await denied(
      'conversation.file',
      {
        conversation: chanRef,
        operation: 'write',
        path: `${wsBobLocal.memberDirectory}/intrude.md`,
        content: 'nope',
        create: true,
      },
      tAlice,
    )
    await denied('conversation.file', { conversation: chanRef, operation: 'read', path: 'shared-brief.md' }, tEve)

    // Now migrate the configured channel to REMOTE cloudHost and verify identical per-member subfolder isolation!
    const remoteChanMig = await rpc('channel.migrate', {
      id: newsChan.id,
      hostId: cloudHost.id,
      folderName: 'research-channel-remote',
      mode: 'create',
      wait: true,
    })
    assert.equal(remoteChanMig.status, 'completed')

    const wsAliceRemote = await rpc('conversation.workspace', { conversation: chanRef }, tAlice)
    const wsBobRemote = await rpc('conversation.workspace', { conversation: chanRef }, tBob)
    assert.equal(wsAliceRemote.memberDirectory, wsAliceLocal.memberDirectory, 'Member subfolder identity stays stable across channel migration')
    assert.equal(wsAliceRemote.memberPath, path.posix.join(wsAliceRemote.root, wsAliceRemote.memberDirectory))

    // Alice reads migrated shared-brief.md and writes/mkdirs/trashes/restores inside her remote subfolder
    assert.equal(
      (await rpc('conversation.file', { conversation: chanRef, operation: 'read', path: 'shared-brief.md' }, tAlice)).content,
      'Read-only brief for channel members',
    )
    await rpc(
      'conversation.file',
      { conversation: chanRef, operation: 'mkdir', path: `${wsAliceRemote.memberDirectory}/remote-notes` },
      tAlice,
    )
    await rpc(
      'conversation.file',
      {
        conversation: chanRef,
        operation: 'write',
        path: `${wsAliceRemote.memberDirectory}/remote-notes/report.md`,
        content: 'Alice remote channel report',
        create: true,
      },
      tAlice,
    )
    const aliceTrashRemote = await rpc(
      'conversation.file',
      { conversation: chanRef, operation: 'trash', path: `${wsAliceRemote.memberDirectory}/remote-notes/report.md` },
      tAlice,
    )
    await rpc('conversation.file', { conversation: chanRef, operation: 'restore', id: aliceTrashRemote.id }, tAlice)
    assert.equal(
      (
        await rpc(
          'conversation.file',
          { conversation: chanRef, operation: 'read', path: `${wsAliceRemote.memberDirectory}/remote-notes/report.md` },
          tBob,
        )
      ).content,
      'Alice remote channel report',
    )

    // Remote channel still blocks Alice from writing root or Bob's subfolder, and blocks restoring root trash
    await denied(
      'conversation.file',
      { conversation: chanRef, operation: 'write', path: 'root-hack.md', content: 'nope', create: true },
      tAlice,
    )
    await denied(
      'conversation.file',
      {
        conversation: chanRef,
        operation: 'write',
        path: `${wsBobRemote.memberDirectory}/bob-hack.md`,
        content: 'nope',
        create: true,
      },
      tAlice,
    )
    const adminRootTrash = await rpc('conversation.file', {
      conversation: chanRef,
      operation: 'trash',
      path: 'shared-brief.md',
    })
    await denied('conversation.file', { conversation: chanRef, operation: 'restore', id: adminRootTrash.id }, tAlice)
    await rpc('conversation.file', { conversation: chanRef, operation: 'restore', id: adminRootTrash.id })
    assert.equal(
      (await rpc('conversation.file', { conversation: chanRef, operation: 'read', path: 'shared-brief.md' }, tAlice)).content,
      'Read-only brief for channel members',
    )

    pass('CAT3-03: Configured local & remote channel storage provisions per-member subfolders and enforces member write boundaries')
  } finally {
    await f.close()
  }

  console.log(`\nALL ${passed.length} SEAT-08 REGRESSION SUITES PASSED`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
