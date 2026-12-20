// Seat 12 regression suite covering R2-CLD-02, R2-CLD-03, R2-PRF-01, and R2-CLN-12:
// - assertConfinedLocalPath macOS /var <-> /private/var & symlinked-root normalization + escape/dangling guards
// - findIdempotent O(1) idempotencyByCallerKey lookup for multi-kind ['bot-channel', 'group'] runners
// - Empty-dir bind pre-commit rollback safety (local & remote tunnel-chunks)
// - Remote preserveTrash (active origRel collision, trashed directories, zero phantom active parent dirs, scoped rollback)
// - cleanupMigrationSource { path: '.', allowRoot: true } fallback when parentRemote is undefined
// - runMigrationStreamJson & copyViaSshTarStream detached process-group termination + windowsHide: true (zero zombie ssh)
// - Monolith decomposition (< 800 LOC), clone-ir/clone-ir-format parity, and readStoreReadOnly() migration
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const rawTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat12-'))
const temp = fs.realpathSync(rawTemp)
const passed = []
const pass = (label) => {
  passed.push(label)
  console.log('PASS ' + label)
}

const isPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

const waitForPidExit = async (pid, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !isPidAlive(pid)
}

/**
 * Isolated local tunnel directory supporting workspace_files.py (+ workspace_transfer.py if present)
 * and remote.py, with an optional deterministic copy-commit failure trigger for empty-bind rollback tests.
 */
function createSeat12TunnelFixture(fixtureDir) {
  fs.mkdirSync(fixtureDir, { recursive: true })
  const tunnelSrc = path.join(root, 'Modules', 'Tunnel')
  const pyFiles = ['workspace_files.py', 'remote.py']
  const hasTransferModule = fs.existsSync(path.join(tunnelSrc, 'workspace_transfer.py'))
  if (hasTransferModule) pyFiles.splice(1, 0, 'workspace_transfer.py')
  for (const name of pyFiles) {
    fs.copyFileSync(path.join(tunnelSrc, name), path.join(fixtureDir, name))
  }

  const execLines = pyFiles
    .map((name) => `  exec((root / ${JSON.stringify(name)}).read_text(encoding='utf-8'), g)`)
    .join('\n')

  fs.writeFileSync(
    path.join(fixtureDir, 'bridge.py'),
    `import base64, json, os, pathlib, sys
root = pathlib.Path(__file__).resolve().parent
if sys.argv[1] == 'serve':
  CONFIG = json.loads(base64.urlsafe_b64decode(sys.argv[2]))
  g = globals()
  g['CONFIG'] = CONFIG
${execLines.replace('  exec((root / "remote.py").read_text(encoding=\'utf-8\'), g)', `  _orig_wf = g['workspace_files']
  def _wrapped_wf(r, op, args):
    if op == 'copy-commit' and str(args.get('to', '')) == 'fail-commit-empty-bind':
      raise OSError('Simulated copy-commit failure after remove-empty-directory')
    return _orig_wf(r, op, args)
  g['workspace_files'] = _wrapped_wf
  exec((root / "remote.py").read_text(encoding='utf-8'), g)`)}
else:
  data = json.load(sys.stdin)
  target = data['target']
  operation = sys.argv[1]
  if operation in ('check', 'ping'):
    print(json.dumps({'connected': True, 'info': 'Seat12 fixture', 'environment': {'os': target['os'], 'hostname': 'seat12-fixture'}}))
  elif operation == 'prepare':
    cfg = base64.urlsafe_b64encode(json.dumps(target).encode()).decode()
    print(json.dumps({
      'cwd': target['directory'],
      'args': [],
      'server': {'command': sys.executable, 'args': [str(root / 'bridge.py'), 'serve', cfg]},
      'instructions': 'Seat 12 local tunnel fixture',
    }))
  else:
    raise ValueError('Unsupported fixture operation: ' + operation)
`,
  )
  return fixtureDir
}

const prevEnv = {
  AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
  AEXUS_BOT_WORKSPACES: process.env.AEXUS_BOT_WORKSPACES,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES,
  AEXUS_BOT_TUNNEL_DIR: process.env.AEXUS_BOT_TUNNEL_DIR,
  AEXUS_BOT_MIGRATION_TRANSPORT: process.env.AEXUS_BOT_MIGRATION_TRANSPORT,
  PATH: process.env.PATH,
}

let mod
try {
  const unitHome = path.join(temp, 'unit-home')
  const unitWorkspaces = path.join(temp, 'unit-workspaces')
  const tunnelFixtureDir = createSeat12TunnelFixture(path.join(temp, 'tunnel-fixture'))
  const sshBin = path.join(temp, 'ssh-bin')
  for (const d of [unitHome, unitWorkspaces, sshBin]) fs.mkdirSync(d, { recursive: true })

  process.env.AEXUS_BOT_HOME = unitHome
  process.env.AEXUS_BOT_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_TUNNEL_DIR = tunnelFixtureDir

  const bundleOut = path.join(temp, 'seat12-bundle.cjs')
  await build({
    stdin: {
      contents: `
        export * from './src/main/migration-job.ts'
        export * from './src/main/storage-migration.ts'
        export * from './src/main/card-migrate.ts'
        export * from './src/main/chat-migrate.ts'
        export * from './src/main/employees.ts'
        export * from './src/main/clone-ir.ts'
        export * as cloneIrFormat from './src/main/clone-ir-format.ts'
        export { createCloudHost } from './src/main/cloud-hosts.ts'
        export { withCaller } from './src/main/authorization.ts'
        export { patchSession, transactStore } from './src/main/store.ts'
        export { createChatGroup } from './src/main/chat-groups.ts'
        export { listConversationFiles, trashConversationFiles } from './src/main/conversation-files.ts'
        export { workspaceFiles } from './src/main/files.ts'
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
  mod = require(bundleOut)

  // ===========================================================================
  // Suite 1: assertConfinedLocalPath (/var <-> /private/var & symlinked root alias)
  // ===========================================================================
  {
    const realRoot = path.join(temp, 'confined-real-root')
    const aliasRoot = path.join(temp, 'confined-alias-root')
    const outsideDir = path.join(temp, 'confined-outside')
    fs.mkdirSync(path.join(realRoot, 'employees', 'existing-worker'), { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.symlinkSync(realRoot, aliasRoot, 'dir')

    // 1. Symlinked alias candidate against canonical realRoot (existing & non-existing child)
    const resolvedExisting = mod.assertConfinedLocalPath(
      realRoot,
      path.join(aliasRoot, 'employees', 'existing-worker'),
      'escaped-1',
    )
    assert.equal(resolvedExisting, path.join(realRoot, 'employees', 'existing-worker'))

    const resolvedProspective = mod.assertConfinedLocalPath(
      realRoot,
      path.join(aliasRoot, 'employees', 'future-worker'),
      'escaped-2',
    )
    assert.equal(resolvedProspective, path.join(realRoot, 'employees', 'future-worker'))

    // 2. Canonical candidate against symlinked aliasRoot
    const resolvedReverse = mod.assertConfinedLocalPath(
      aliasRoot,
      path.join(realRoot, 'employees', 'existing-worker'),
      'escaped-3',
    )
    assert.equal(resolvedReverse, path.join(realRoot, 'employees', 'existing-worker'))

    // 3. Real macOS /var/... vs /private/var/... check when rawTemp differs from realpath(rawTemp)
    if (rawTemp !== temp) {
      const rawAliasChild = path.join(rawTemp, 'confined-real-root', 'employees', 'var-alias-child')
      const resolvedMacVar = mod.assertConfinedLocalPath(realRoot, rawAliasChild, 'mac-var-rejected')
      assert.equal(resolvedMacVar, path.join(realRoot, 'employees', 'var-alias-child'))
    }

    // 4. Reject root equal to candidate, parent traversal, escaping internal symlink, and dangling internal symlink
    assert.throws(() => mod.assertConfinedLocalPath(realRoot, aliasRoot, 'equal-root-blocked'), /equal-root-blocked/)
    assert.throws(() => mod.assertConfinedLocalPath(realRoot, '../confined-outside', 'traversal-blocked'), /traversal-blocked/)

    const escapeLink = path.join(realRoot, 'employees', 'escape-link')
    fs.symlinkSync(outsideDir, escapeLink)
    assert.throws(() => mod.assertConfinedLocalPath(realRoot, escapeLink, 'escape-symlink-blocked'), /escape-symlink-blocked/)
    assert.throws(
      () => mod.assertConfinedLocalPath(realRoot, path.join(aliasRoot, 'employees', 'escape-link'), 'alias-escape-blocked'),
      /alias-escape-blocked/,
    )

    const danglingInternal = path.join(realRoot, 'employees', 'dangling-internal')
    fs.symlinkSync('./does-not-exist-inside', danglingInternal)
    assert.throws(
      () => mod.assertConfinedLocalPath(realRoot, path.join(aliasRoot, 'employees', 'dangling-internal'), 'dangling-blocked'),
      /dangling-blocked/,
    )

    pass('Suite 1: assertConfinedLocalPath handles /var <-> /private/var & symlinked roots while blocking escaping/dangling symlinks')
  }

  // ===========================================================================
  // Suite 2: findIdempotent O(1) idempotencyByCallerKey hit for multi-kind runners
  // ===========================================================================
  {
    const saved = new Map()
    const runner = mod.createMigrationJobRunner(
      {
        save: (job) => saved.set(job.jobId, { ...job }),
        load: (id) => saved.get(id),
        toPublic: ({ owner: _o, fingerprint: _f, clientRequestId: _c, ...pub }) => ({ ...pub }),
      },
      { idPrefix: 'mig_' },
    )
    const mkLoc = (dir) => mod.buildStorageLocationSummary({ kind: 'local', directory: dir })
    const ctrl = runner.registerJob({
      entityKey: 'group:g-multi',
      buildJob: (jobId, now) => ({
        jobId,
        owner: 'operator',
        entityKind: 'group',
        entityId: 'g-multi',
        entityName: 'Multi-Kind Group',
        stage: 'transferring',
        status: 'running',
        from: mkLoc('/src'),
        to: mkLoc('/dst'),
        filesDone: 0,
        filesTotal: 1,
        bytesDone: 0,
        bytesTotal: 10,
        startedAt: now,
        updatedAt: now,
        clientRequestId: 'req-multi-kind-1',
        fingerprint: 'fp-multi-1',
      }),
    })

    // Trap jobsById.values() to prove findIdempotent hits idempotencyByCallerKey in O(1)
    const origValues = runner.jobsById.values.bind(runner.jobsById)
    runner.jobsById.values = () => {
      throw new Error('findIdempotent fell back to O(N) jobsById.values() scan instead of O(1) map lookup')
    }
    try {
      const hit = runner.findIdempotent({
        owner: 'operator',
        entityKinds: ['bot-channel', 'group'],
        clientRequestId: 'req-multi-kind-1',
        fingerprint: 'fp-multi-1',
      })
      assert.equal(hit?.job.jobId, ctrl.job.jobId)

      assert.throws(
        () =>
          runner.findIdempotent({
            owner: 'operator',
            entityKinds: ['bot-channel', 'group'],
            clientRequestId: 'req-multi-kind-1',
            fingerprint: 'fp-different',
          }),
        /different migration parameters/,
      )
    } finally {
      runner.jobsById.values = origValues
      runner.finishJob(ctrl.job.jobId, true)
    }

    pass('Suite 2: findIdempotent hits O(1) idempotencyByCallerKey for multi-kind ["bot-channel", "group"] queries')
  }

  // ===========================================================================
  // Suite 3: Empty-dir bind pre-commit rollback safety (Local & Remote)
  // ===========================================================================
  {
    // 3a. Local promoteLocalStageIntoTarget rename failure after rmdirSync recreates empty target
    const localEmptyTarget = path.join(temp, 'local-empty-bind-target')
    fs.mkdirSync(localEmptyTarget, { recursive: true, mode: 0o755 })
    const missingStage = path.join(temp, 'nonexistent-stage-dir')
    const state = mod.createInitialLocalPromotionState()
    assert.throws(() => mod.promoteLocalStageIntoTarget(missingStage, localEmptyTarget, 'bind', state))
    assert.equal(fs.existsSync(localEmptyTarget), true, 'Empty local bind target must be recreated immediately on renameSync failure')
    assert.equal(fs.lstatSync(localEmptyTarget).isDirectory(), true)
    assert.deepEqual(fs.readdirSync(localEmptyTarget), [])

    // Also test post-promote rollback on local empty-dir bind
    const localSrc = path.join(temp, 'local-empty-bind-src')
    fs.mkdirSync(localSrc, { recursive: true })
    fs.writeFileSync(path.join(localSrc, 'doc.md'), 'hello empty bind')
    const stagedLocal = await mod.transferMigrationDirectory({
      jobId: 'mig_seat12_local_empty_bind',
      source: mod.buildLocalMigrationEndpoint(localSrc),
      target: mod.buildLocalMigrationEndpoint(localEmptyTarget),
      mode: 'bind',
    })
    await stagedLocal.promote()
    assert.equal(fs.readFileSync(path.join(localEmptyTarget, 'doc.md'), 'utf8'), 'hello empty bind')
    await stagedLocal.rollback()
    assert.equal(fs.existsSync(localEmptyTarget), true)
    assert.deepEqual(fs.readdirSync(localEmptyTarget), [], 'Post-promote rollback must leave pre-existing empty target empty')

    // 3b. Remote tunnel-chunks empty-dir bind failure on copy-commit after remove-empty-directory
    process.env.AEXUS_BOT_MIGRATION_TRANSPORT = 'chunks'
    const remoteParent = path.join(temp, 'remote-empty-bind-parent')
    const remoteFailTarget = path.join(remoteParent, 'fail-commit-empty-bind')
    fs.mkdirSync(remoteFailTarget, { recursive: true })

    const stagedRemoteFail = await mod.transferMigrationDirectory({
      jobId: 'mig_seat12_remote_empty_fail',
      source: mod.buildLocalMigrationEndpoint(localSrc),
      target: mod.buildRemoteMigrationEndpoint(
        'h-seat12',
        'Seat12Host',
        { host: 'seat12.local', os: process.platform === 'darwin' ? 'macos' : 'linux', directory: remoteParent },
        remoteFailTarget,
      ),
      mode: 'bind',
    })
    await assert.rejects(() => stagedRemoteFail.promote(), /Simulated copy-commit failure/)
    await stagedRemoteFail.rollback()
    assert.equal(fs.existsSync(remoteFailTarget), true, 'Remote pre-existing empty target must survive failed copy-commit')
    assert.equal(fs.lstatSync(remoteFailTarget).isDirectory(), true)
    assert.deepEqual(
      fs.readdirSync(remoteFailTarget).filter((n) => !n.startsWith('.aexus-bot-tmp-')),
      [],
    )
    assert.deepEqual(
      fs.readdirSync(remoteParent).filter((n) => n.startsWith('.agents-transfer-')),
      [],
      'Remote staging folder must be cleaned up after rollback',
    )

    pass('Suite 3: Empty-dir bind pre-commit deletion recreates empty target on renameSync / copy-commit failure (local & remote)')
  }

  // ===========================================================================
  // Suite 4: Remote preserveTrash integrity (active collisions, trashed dirs, zero phantom dirs, scoped rollback)
  // ===========================================================================
  {
    process.env.AEXUS_BOT_MIGRATION_TRANSPORT = 'chunks'
    const trashSrc = path.join(temp, 'trash-src')
    const trashSrcDir = path.join(trashSrc, '.aexus-bot', 'trash')
    fs.mkdirSync(trashSrcDir, { recursive: true })

    // Active file sharing origRel with a trashed file
    fs.writeFileSync(path.join(trashSrc, 'report.md'), 'active v2 content')

    // 1) Trashed file colliding with active report.md
    const idCollide = randomUUID()
    fs.writeFileSync(path.join(trashSrcDir, idCollide), 'trashed v1 content')
    fs.writeFileSync(
      path.join(trashSrcDir, `${idCollide}.json`),
      JSON.stringify({
        path: 'report.md',
        deletedAt: 1700000001000,
        bytes: Buffer.byteLength('trashed v1 content'),
        directory: false,
        by: { kind: 'operator' },
      }),
    )

    // 2) Trashed file whose parent folder no longer exists in active workspace (must create ZERO phantom dirs)
    const idDeep = randomUUID()
    fs.writeFileSync(path.join(trashSrcDir, idDeep), 'deep trashed note')
    fs.writeFileSync(
      path.join(trashSrcDir, `${idDeep}.json`),
      JSON.stringify({
        path: 'deleted-parent/deep/notes.md',
        deletedAt: 1700000002000,
        bytes: Buffer.byteLength('deep trashed note'),
        directory: false,
      }),
    )

    // 3) Trashed directory containing nested subdirectories and files
    const idDir = randomUUID()
    fs.mkdirSync(path.join(trashSrcDir, idDir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(trashSrcDir, idDir, 'sub', 'module.ts'), 'export const preserved = true\n')
    fs.writeFileSync(
      path.join(trashSrcDir, `${idDir}.json`),
      JSON.stringify({
        path: 'archived-folder',
        deletedAt: 1700000003000,
        bytes: 30,
        directory: true,
      }),
    )

    // Bound non-empty remote target with pre-existing .aexus-bot metadata and pre-existing trash
    const remoteBoundParent = path.join(temp, 'remote-trash-parent')
    const remoteBoundDir = path.join(remoteBoundParent, 'bound-room')
    const remoteBoundTrash = path.join(remoteBoundDir, '.aexus-bot', 'trash')
    fs.mkdirSync(remoteBoundTrash, { recursive: true })
    fs.writeFileSync(path.join(remoteBoundDir, 'keep-existing.txt'), 'KEEP_ACTIVE')
    fs.writeFileSync(
      path.join(remoteBoundDir, '.aexus-bot', 'directory-renames.json'),
      JSON.stringify({ version: 1, aliases: [{ from: 'old', to: 'new' }] }),
    )
    const preTrashId = randomUUID()
    fs.writeFileSync(path.join(remoteBoundTrash, preTrashId), 'PRE_EXISTING_TRASH_CONTENT')
    fs.writeFileSync(
      path.join(remoteBoundTrash, `${preTrashId}.json`),
      JSON.stringify({
        path: 'pre-existing-trashed.txt',
        deletedAt: 1699999999000,
        bytes: Buffer.byteLength('PRE_EXISTING_TRASH_CONTENT'),
        directory: false,
      }),
    )

    const stagedTrash = await mod.transferMigrationDirectory({
      jobId: 'mig_seat12_remote_preserve_trash',
      source: mod.buildLocalMigrationEndpoint(trashSrc),
      target: mod.buildRemoteMigrationEndpoint(
        'h-seat12',
        'Seat12Host',
        { host: 'seat12.local', os: process.platform === 'darwin' ? 'macos' : 'linux', directory: remoteBoundParent },
        remoteBoundDir,
      ),
      mode: 'bind',
      preserveTrash: true,
      strictLinks: true,
    })
    assert.equal(stagedTrash.transferMethod, 'tunnel-chunks')
    await stagedTrash.promote()

    // Active report.md preserved without clobber; zero phantom active dirs created
    assert.equal(fs.readFileSync(path.join(remoteBoundDir, 'report.md'), 'utf8'), 'active v2 content')
    assert.equal(fs.existsSync(path.join(remoteBoundDir, 'deleted-parent')), false, 'Must not create phantom parent dirs in active workspace')
    assert.equal(fs.existsSync(path.join(remoteBoundDir, 'archived-folder')), false, 'Must not materialize trashed dir in active workspace')

    // Verify all 4 trash entries exist in target .aexus-bot/trash with intact blobs & manifests
    const trashManifestFiles = fs.readdirSync(remoteBoundTrash).filter((n) => n.endsWith('.json'))
    assert.equal(trashManifestFiles.length, 4, `Expected 4 trash manifests (1 pre-existing + 3 migrated), got ${trashManifestFiles.length}`)

    const byOrigPath = new Map()
    for (const mf of trashManifestFiles) {
      const stem = mf.slice(0, -5)
      const parsed = JSON.parse(fs.readFileSync(path.join(remoteBoundTrash, mf), 'utf8'))
      byOrigPath.set(parsed.path, { stem, parsed, blobPath: path.join(remoteBoundTrash, stem) })
    }

    assert.equal(fs.readFileSync(byOrigPath.get('pre-existing-trashed.txt').blobPath, 'utf8'), 'PRE_EXISTING_TRASH_CONTENT')
    assert.equal(fs.readFileSync(byOrigPath.get('report.md').blobPath, 'utf8'), 'trashed v1 content')
    assert.deepEqual(byOrigPath.get('report.md').parsed.by, { kind: 'operator' })
    assert.equal(fs.readFileSync(byOrigPath.get('deleted-parent/deep/notes.md').blobPath, 'utf8'), 'deep trashed note')
    assert.equal(byOrigPath.get('archived-folder').parsed.directory, true)
    assert.equal(
      fs.readFileSync(path.join(byOrigPath.get('archived-folder').blobPath, 'sub', 'module.ts'), 'utf8'),
      'export const preserved = true\n',
    )

    // Roll back merged bind: must remove ONLY newly promoted active & trash entries, preserving pre-existing .aexus-bot & preTrashId!
    await stagedTrash.rollback()

    assert.equal(fs.existsSync(path.join(remoteBoundDir, 'report.md')), false)
    assert.equal(fs.readFileSync(path.join(remoteBoundDir, 'keep-existing.txt'), 'utf8'), 'KEEP_ACTIVE')
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(remoteBoundDir, '.aexus-bot', 'directory-renames.json'), 'utf8')).aliases[0].from,
      'old',
    )
    const remainingManifests = fs.readdirSync(remoteBoundTrash).filter((n) => n.endsWith('.json'))
    assert.deepEqual(remainingManifests, [`${preTrashId}.json`], 'Scoped rollback must keep pre-existing trash untouched')
    assert.equal(fs.readFileSync(path.join(remoteBoundTrash, preTrashId), 'utf8'), 'PRE_EXISTING_TRASH_CONTENT')

    pass('Suite 4: Remote preserveTrash preserves colliding files & trashed directories with zero phantom dirs and scoped rollback')
  }

  // ===========================================================================
  // Suite 5: cleanupMigrationSource { path: '.', allowRoot: true } fallback when parentRemote is undefined
  // ===========================================================================
  {
    process.env.AEXUS_BOT_MIGRATION_TRANSPORT = 'chunks'
    const rootOnlyRemoteDir = path.join(temp, 'remote-root-only-cleanup')
    fs.mkdirSync(rootOnlyRemoteDir, { recursive: true })
    fs.writeFileSync(path.join(rootOnlyRemoteDir, 'stale.txt'), 'cleanup me')

    const rootOnlyEndpoint = {
      kind: 'remote',
      directory: rootOnlyRemoteDir,
      parentDirectory: path.dirname(rootOnlyRemoteDir),
      folderName: path.basename(rootOnlyRemoteDir),
      hostId: 'h-root-only',
      hostName: 'RootOnlyHost',
      remote: {
        host: 'seat12.local',
        os: process.platform === 'darwin' ? 'macos' : 'linux',
        directory: rootOnlyRemoteDir,
      },
      parentRemote: undefined,
    }

    // Must still block if protected
    await assert.rejects(
      () => mod.cleanupMigrationSource(rootOnlyEndpoint, [path.join(rootOnlyRemoteDir, 'active-sub')]),
      /protected by another workspace or system root/,
    )
    assert.equal(fs.existsSync(rootOnlyRemoteDir), true)

    // Must succeed via { path: '.', allowRoot: true } when unprotected
    const cleaned = await mod.cleanupMigrationSource(rootOnlyEndpoint, [])
    assert.equal(cleaned.removed, true)
    assert.equal(fs.existsSync(rootOnlyRemoteDir), false)

    pass('Suite 5: cleanupMigrationSource removes remote root cleanly via allowRoot: true when parentRemote is undefined')
  }

  // ===========================================================================
  // Suite 6: R2-CLD-02 — detached process-group reaping & windowsHide: true on migration_stream.py
  // ===========================================================================
  if (process.platform !== 'win32') {
    delete process.env.AEXUS_BOT_MIGRATION_TRANSPORT
    process.env.AEXUS_BOT_TUNNEL_DIR = path.join(root, 'Modules', 'Tunnel')

    const pidRecordFile = path.join(temp, 'ssh-pids.jsonl')
    const fakeSshPath = path.join(sshBin, 'ssh')
    fs.writeFileSync(
      fakeSshPath,
      `#!/usr/bin/env python3
import json, os, subprocess, sys, time
sleeper = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
rec = {'sshPid': os.getpid(), 'sleeperPid': sleeper.pid, 'pgid': os.getpgrp()}
with open(${JSON.stringify(pidRecordFile)}, 'a', encoding='utf-8') as f:
    f.write(json.dumps(rec) + '\\n')
    f.flush()
time.sleep(60)
`,
      { mode: 0o755 },
    )
    process.env.PATH = `${sshBin}:${prevEnv.PATH}`

    const waitForPidRecords = async (expectedCount) => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if (fs.existsSync(pidRecordFile)) {
          const lines = fs
            .readFileSync(pidRecordFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
          if (lines.length >= expectedCount) return lines
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      throw new Error(`Timed out waiting for ${expectedCount} ssh PID records`)
    }

    const remoteEp = mod.buildRemoteMigrationEndpoint(
      'h-hang',
      'HangingHost',
      { host: 'hang.local', os: 'linux', directory: '/tmp/hang-parent' },
      '/tmp/hang-parent/ws',
    )

    // 6a. Abort runMigrationStreamJson (scanMigrationSource) -> kills python + ssh + sleeper process group
    const scanAbort = new AbortController()
    const scanPromise = mod.scanMigrationSource(remoteEp, { signal: scanAbort.signal })
    const [scanRec] = await waitForPidRecords(1)
    assert.notEqual(
      scanRec.pgid,
      process.pid,
      'runMigrationStreamJson must spawn Python in a detached process group (pgid !== test runner pid)',
    )
    assert.equal(isPidAlive(scanRec.sshPid), true)
    assert.equal(isPidAlive(scanRec.sleeperPid), true)

    scanAbort.abort(new Error('Abort scan test'))
    await assert.rejects(() => scanPromise, /Abort scan test/)
    assert.equal(await waitForPidExit(scanRec.sshPid), true, 'Child ssh process must be reaped on abort')
    assert.equal(await waitForPidExit(scanRec.sleeperPid), true, 'Grandchild process inside ssh group must be reaped on abort')

    // 6b. Abort copyViaSshTarStream (transferMigrationDirectory) -> kills packer/unpacker + ssh + sleeper process group
    const streamSrc = path.join(temp, 'stream-abort-src')
    fs.mkdirSync(streamSrc, { recursive: true })
    fs.writeFileSync(path.join(streamSrc, 'payload.txt'), 'hello stream')

    const streamAbort = new AbortController()
    const streamPromise = mod.transferMigrationDirectory({
      jobId: 'mig_seat12_stream_abort',
      source: mod.buildLocalMigrationEndpoint(streamSrc),
      target: remoteEp,
      mode: 'create',
      signal: streamAbort.signal,
    })
    const recs = await waitForPidRecords(2)
    const unpackRec = recs[1]
    assert.notEqual(
      unpackRec.pgid,
      process.pid,
      'copyViaSshTarStream must spawn Python in a detached process group',
    )
    streamAbort.abort(new Error('Abort tar stream test'))
    await assert.rejects(() => streamPromise, /Abort tar stream test/)
    assert.equal(await waitForPidExit(unpackRec.sshPid), true, 'Unpacker child ssh process must be reaped on abort')
    assert.equal(await waitForPidExit(unpackRec.sleeperPid), true, 'Unpacker grandchild process must be reaped on abort')

    // Verify source code carries windowsHide: true and detached: process.platform !== 'win32'
    const streamSrcCode = fs.readFileSync(path.join(root, 'src/main/storage-migration-stream.ts'), 'utf8')
    assert.match(streamSrcCode, /detached:\s*process\.platform\s*!==\s*'win32'/)
    assert.match(streamSrcCode, /windowsHide:\s*true/)

    pass('Suite 6: R2-CLD-02 detached process-group reaping & windowsHide: true verified (zero zombie ssh processes)')
  }

  // ===========================================================================
  // Suite 7: Monolith < 800 LOC, readStoreReadOnly() migration, and clone-ir / clone-ir-format parity
  // ===========================================================================
  {
    const seat12CodeFiles = [
      'src/main/migration-job.ts',
      'src/main/storage-migration.ts',
      'src/main/storage-migration-local.ts',
      'src/main/storage-migration-stream.ts',
      'src/main/storage-migration-chunks.ts',
      'src/main/card-migrate.ts',
      'src/main/chat-migrate.ts',
      'src/main/employees.ts',
      'src/main/employees-clone-plan.ts',
      'src/main/clone-ir.ts',
      'src/main/clone-ir-format.ts',
      'src/main/clone-context.ts',
      'src/main/clone-remote.ts',
      'src/main/clone-seeders.ts',
    ]
    for (const rel of seat12CodeFiles) {
      const text = fs.readFileSync(path.join(root, rel), 'utf8')
      const loc = text.split('\n').length
      assert.ok(loc < 800, `Expected ${rel} to be decomposed under 800 LOC, got ${loc} LOC`)
      assert.equal(
        /\breadStore\s*\(/.test(text),
        false,
        `Expected zero mutable readStore() calls in ${rel} (must use readStoreReadOnly())`,
      )
    }

    // Verify clone-ir.ts & clone-ir-format.ts secret redaction, path rewriting, and continuity rendering parity
    assert.equal(typeof mod.cloneIrFormat.redactSecrets, 'function')
    assert.equal(mod.redactSecrets, mod.cloneIrFormat.redactSecrets)
    assert.equal(mod.rewriteWorkspacePaths, mod.cloneIrFormat.rewriteWorkspacePaths)
    assert.equal(mod.renderSeamlessContinuityPrompt, mod.cloneIrFormat.renderSeamlessContinuityPrompt)

    const sampleSecret = 'OPENAI_API_KEY="sk-proj-1234567890abcdefghij" Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'
    const redacted = mod.redactSecrets(sampleSecret)
    assert.equal(redacted.includes('1234567890abcdefghij'), false)
    assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), false)

    const ir = mod.buildCanonicalCloneContext({
      clonedAt: 1700000000000,
      sourceCwd: '/Users/alice/workspaces/bot-alpha',
      targetTitle: 'Bot Beta',
      targetCwd: '/Users/alice/workspaces/bot-beta',
      workspaceFilesAvailable: true,
      workspaceMemory: [{ relativePath: 'AGENTS.md', content: 'Inspect /Users/alice/workspaces/bot-alpha/src/index.ts with sk-1234567890abcdefghij' }],
      items: [
        { role: 'user', id: 'u1', text: 'Check /Users/alice/workspaces/bot-alpha/README.md' },
        {
          role: 'assistant',
          id: 'a1',
          blocks: [
            { kind: 'tool', id: 't1', name: 'mcp__tunnel__read_file', input: { path: '/Users/alice/workspaces/bot-alpha/README.md' }, result: '# Title' },
            { kind: 'text', text: 'Updated workspace in /Users/alice/workspaces/bot-alpha' },
          ],
        },
      ],
    })
    assert.equal(ir.hasContent, true)
    assert.equal(ir.messageCount, 2)
    assert.equal(ir.turns[0].text, 'Check README.md')
    assert.equal(ir.turns[1].actions[0].kind, 'file_read')
    assert.equal(ir.turns[1].actions[0].summary, 'Read README.md')
    assert.equal(ir.turns[1].text, 'Updated workspace in /Users/alice/workspaces/bot-beta')
    assert.equal(ir.workspaceMemory[0].content.includes('sk-1234567890abcdefghij'), false)

    const seedTurns = mod.renderNativeSeedTurns(ir)
    assert.equal(seedTurns.length, 4)
    const prompt = mod.renderSeamlessContinuityPrompt(ir, '.aexus-cloned-context')
    assert.match(prompt, /\[Prior Conversation Memory\]/)
    assert.match(prompt, /\.aexus-cloned-context\/context\.md/)

    pass('Suite 7: All 14 Seat 12 modules < 800 LOC, 0 mutable readStore() calls, and clone-ir/clone-ir-format parity verified')
  }

  // ===========================================================================
  // Suite 8: End-to-End Domain Integration (previewEmployeeClone, cloneEmployee, migrateEmployee, migrateChatStorage)
  // ===========================================================================
  {
    process.env.AEXUS_BOT_TUNNEL_DIR = tunnelFixtureDir
    process.env.AEXUS_BOT_MIGRATION_TRANSPORT = 'chunks'

    const remoteRoot = path.join(temp, 'e2e-cloud-root')
    const empCwd = path.join(unitWorkspaces, 'seat12-worker')
    const govCwd = path.join(unitWorkspaces, 'seat12-governor')
    for (const d of [remoteRoot, empCwd, govCwd]) fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(empCwd, 'task.md'), '# Seat 12 E2E\n')

    const empId = 'emp_seat12_e2e'
    const govId = 'gov_seat12_e2e'
    mod.patchSession(empId, {
      id: empId,
      title: 'Seat12 Worker',
      engine: 'codex',
      kind: 'worker',
      workspaceMode: 'local',
      directoryMode: 'default',
      cwd: empCwd,
      createdAt: Date.now(),
      managementRole: 'employee',
      accessMode: 'trusted',
    })
    mod.patchSession(govId, {
      id: govId,
      title: 'Seat12 Governor',
      engine: 'codex',
      kind: 'worker',
      workspaceMode: 'local',
      directoryMode: 'default',
      cwd: govCwd,
      createdAt: Date.now(),
      managementRole: 'governor',
      accessMode: 'trusted',
    })
    mod.transactStore((draft) => {
      draft.access = {
        secretaryIds: [...(draft.access?.secretaryIds ?? [])],
        globalManagerIds: [...new Set([...(draft.access?.globalManagerIds ?? []), govId])],
        directoryGrants: [...(draft.access?.directoryGrants ?? [])],
        globalGrants: [...(draft.access?.globalGrants ?? [])],
      }
    })

    await mod.withCaller({ principal: { kind: 'operator' }, transport: 'ipc' }, async () => {
      const host = mod.createCloudHost({
        name: 'Seat12 E2E Cloud',
        host: 'seat12-e2e.local',
        os: process.platform === 'darwin' ? 'macos' : 'linux',
        defaultDirectory: remoteRoot,
      })

      // 1) previewEmployeeClone + cloneEmployee onto Cloud Host with copyWorkspaceFiles: true
      const preview = await mod.previewEmployeeClone(empId, {
        hostId: host.id,
        title: 'Seat12 Cloud Clone',
      })
      assert.equal(preview.targetHostReachable, true)

      const cloned = await mod.cloneEmployee(empId, {
        title: 'Seat12 Cloud Clone',
        hostId: host.id,
        copyWorkspaceFiles: true,
      })
      assert.equal(fs.readFileSync(path.join(cloned.cwd, 'task.md'), 'utf8'), '# Seat 12 E2E\n')

      // 2) Governor local bind migration using symlinked workspaces alias path (/var <-> /private/var parity)
      const wsAlias = path.join(temp, 'workspaces-symlink-alias')
      fs.symlinkSync(unitWorkspaces, wsAlias, 'dir')
      const govBindTarget = path.join(wsAlias, 'governor-bound-worker')
      fs.mkdirSync(govBindTarget, { recursive: true })

      await mod.withCaller({ principal: { kind: 'agent', employeeId: govId }, transport: 'cli' }, async () => {
        const govMig = await mod.migrateEmployee({
          id: empId,
          hostId: null,
          directoryMode: 'bind',
          cwd: govBindTarget,
          clientRequestId: 'seat12-card-mig-1',
          wait: true,
        })
        assert.equal(govMig.job.status, 'completed')
        assert.equal(govMig.employee.cwd, fs.realpathSync(govBindTarget))
        assert.equal(fs.readFileSync(path.join(govMig.employee.cwd, 'task.md'), 'utf8'), '# Seat 12 E2E\n')
      })

      // 3) migrateChatStorage with colliding active & trashed file + multi-kind clientRequestId idempotency replay
      const groupStorageInitial = path.join(unitWorkspaces, 'groups', 'seat12-group-initial')
      fs.mkdirSync(groupStorageInitial, { recursive: true })
      const grp = await mod.createChatGroup({
        name: 'Seat12 Group Storage',
        members: [empId],
        storage: { mode: 'bind', directory: groupStorageInitial },
      })
      const grpRef = 'group:' + grp.id

      // Write v1, trash it, then write v2 at exact same path 'spec.md'
      mod.workspaceFiles(groupStorageInitial, 'write', { path: 'spec.md', content: 'v1 trashed spec', create: true })
      const v1Info = mod.workspaceFiles(groupStorageInitial, 'copy-info', { path: 'spec.md' })
      await mod.trashConversationFiles({
        conversation: grpRef,
        files: [{ path: '@workspace/spec.md', version: v1Info.version }],
      })
      mod.workspaceFiles(groupStorageInitial, 'write', { path: 'spec.md', content: 'v2 active spec', create: true })

      const chatMig1 = await mod.migrateChatStorage({
        id: grp.id,
        hostId: host.id,
        clientRequestId: 'seat12-chat-mig-idemp-1',
        wait: true,
      })
      assert.equal(chatMig1.job.status, 'completed')

      // Idempotent replay with same clientRequestId hits O(1) multi-kind map and returns same jobId
      const chatMig2 = await mod.migrateChatStorage({
        id: grp.id,
        hostId: host.id,
        clientRequestId: 'seat12-chat-mig-idemp-1',
        wait: true,
      })
      assert.equal(chatMig2.job.jobId, chatMig1.job.jobId)

      assert.equal(fs.readFileSync(path.join(chatMig1.group.storage.directory, 'spec.md'), 'utf8'), 'v2 active spec')
      const trashedAfterMig = await mod.listConversationFiles({ conversation: grpRef, state: 'trash' })
      assert.equal(trashedAfterMig.total, 1, 'Colliding trashed spec.md must survive tunnel-chunks chat.migrate')
      assert.equal(trashedAfterMig.files[0].path, '@workspace/spec.md')
    })

    pass('Suite 8: End-to-end previewEmployeeClone, cloneEmployee, Governor symlink-alias migrateEmployee, and migrateChatStorage trash-collision + idempotency verified')
  }

  console.log(`\nSeat 12 verification complete: ${passed.length} suites passed.`)
} finally {
  try {
    mod?.closeRemoteFiles?.()
  } catch {}
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(temp, { recursive: true, force: true })
}
