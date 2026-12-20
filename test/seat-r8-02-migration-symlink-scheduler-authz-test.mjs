// Round 8 Seat 02 regression suite covering R8-MIG-02 & R8-SEC-01:
// 1. R8-MIG-02: pathExistsNoFollow & promoteLocalStageIntoTarget refuse dangling symlinks at
//    targetDirectory (in both 'create' and 'bind' modes), at targetDirectory/<entry>, and at
//    targetDirectory/.aexus-bot/trash without overwriting the symlink or mutating stageDir.
// 2. R8-SEC-01: scheduleRequest('create' idempotent replay & new job, 'update', 'pause')
//    routes every returned ScheduledJob through projectJobForCaller(..., context.principal),
//    stripping restricted channel pendingEvents[].data, authorName, sourceId, and platform
//    for non-operator Managers/Governors lacking source read access identically to schedule.get / schedule.list.
//
// Runs strictly in an isolated temporary AEXUS_BOT_HOME with deterministic fixtures,
// zero paid model calls, zero visible windows, and complete temp-dir cleanup on exit.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r8-02-')))
const passed = []
const pass = (label) => {
  passed.push(label)
  console.log(`PASS [${passed.length}] ${label}`)
}

const prevEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  AEXUS_BOT_HOME: process.env.AEXUS_BOT_HOME,
  AEXUS_BOT_WORKSPACES: process.env.AEXUS_BOT_WORKSPACES,
  AEXUS_BOT_EMPLOYEE_WORKSPACES: process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES,
}

let coreFixture = null

try {
  const isolatedHome = path.join(temp, 'isolated-home')
  const unitAppHome = path.join(temp, 'unit-app-home')
  const unitWorkspaces = path.join(temp, 'unit-workspaces')
  for (const dir of [isolatedHome, unitAppHome, unitWorkspaces]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  process.env.HOME = isolatedHome
  process.env.USERPROFILE = isolatedHome
  process.env.AEXUS_BOT_HOME = unitAppHome
  process.env.AEXUS_BOT_WORKSPACES = unitWorkspaces
  process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = unitWorkspaces

  // ===========================================================================
  // Suite 1: R8-MIG-02 — Local Migration Dangling Symlink Guard
  // ===========================================================================
  const migBundle = path.join(temp, 'storage-migration-local-bundle.cjs')
  await build({
    stdin: {
      contents: `export * from './src/main/storage-migration-local.ts'`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: migBundle,
    external: ['electron', 'better-sqlite3', 'node-pty'],
    logLevel: 'silent',
  })

  const require = createRequire(import.meta.url)
  const mig = require(migBundle)

  // 1a) pathExistsNoFollow helper checks
  const migBase = path.join(temp, 'mig-sandbox')
  fs.mkdirSync(migBase, { recursive: true })
  const regularFile = path.join(migBase, 'regular.txt')
  fs.writeFileSync(regularFile, 'hello', 'utf8')
  const danglingProbe = path.join(migBase, 'dangling-probe')
  fs.symlinkSync(path.join(migBase, 'nonexistent-destination-1'), danglingProbe)

  assert.equal(fs.existsSync(danglingProbe), false, 'fs.existsSync returns false on dangling symlink')
  assert.equal(mig.pathExistsNoFollow(danglingProbe), true, 'pathExistsNoFollow must return true on dangling symlink')
  assert.equal(mig.pathExistsNoFollow(regularFile), true)
  assert.equal(mig.pathExistsNoFollow(path.join(migBase, 'truly-missing')), false)
  assert.equal(mig.pathExistsNoFollow(path.join(regularFile, 'under-file')), false, 'ENOTDIR must return false')
  pass('R8-MIG-02a: pathExistsNoFollow detects dangling symlinks while returning false on ENOENT/ENOTDIR')

  // 1b) mode === 'create' when targetDirectory is a dangling symlink
  {
    const stageCreate = path.join(migBase, 'stage-create')
    fs.mkdirSync(stageCreate, { recursive: true })
    fs.writeFileSync(path.join(stageCreate, 'payload.txt'), 'STAGED_CREATE_DATA', 'utf8')

    const missingTargetDest = path.join(migBase, 'nowhere-create-dest')
    const danglingTargetCreate = path.join(migBase, 'dangling-target-create')
    fs.symlinkSync(missingTargetDest, danglingTargetCreate)

    const stateCreate = mig.createInitialLocalPromotionState()
    assert.throws(
      () => mig.promoteLocalStageIntoTarget(stageCreate, danglingTargetCreate, 'create', stateCreate),
      /Target folder already exists/,
      'mode=create must reject dangling symlink at targetDirectory',
    )
    assert.equal(stateCreate.promoted, false)
    assert.equal(fs.lstatSync(danglingTargetCreate).isSymbolicLink(), true, 'Dangling symlink must not be overwritten')
    assert.equal(fs.readlinkSync(danglingTargetCreate), missingTargetDest)
    assert.equal(fs.existsSync(missingTargetDest), false)
    assert.equal(fs.readFileSync(path.join(stageCreate, 'payload.txt'), 'utf8'), 'STAGED_CREATE_DATA')
  }
  pass('R8-MIG-02b: promoteLocalStageIntoTarget(mode="create") rejects dangling symlink targetDirectory intact')

  // 1c) mode === 'bind' when targetDirectory itself is a dangling symlink
  {
    const stageBindRoot = path.join(migBase, 'stage-bind-root')
    fs.mkdirSync(stageBindRoot, { recursive: true })
    fs.writeFileSync(path.join(stageBindRoot, 'payload.txt'), 'STAGED_BIND_ROOT_DATA', 'utf8')

    const missingBindDest = path.join(migBase, 'nowhere-bind-dest')
    const danglingTargetBind = path.join(migBase, 'dangling-target-bind')
    fs.symlinkSync(missingBindDest, danglingTargetBind)

    const stateBindRoot = mig.createInitialLocalPromotionState()
    assert.throws(
      () => mig.promoteLocalStageIntoTarget(stageBindRoot, danglingTargetBind, 'bind', stateBindRoot),
      /Target path must be a physical folder/,
      'mode=bind must reject dangling symlink at targetDirectory as non-physical folder',
    )
    assert.equal(stateBindRoot.promoted, false)
    assert.equal(fs.lstatSync(danglingTargetBind).isSymbolicLink(), true)
    assert.equal(fs.readlinkSync(danglingTargetBind), missingBindDest)
    assert.equal(fs.existsSync(missingBindDest), false)
    assert.equal(fs.readFileSync(path.join(stageBindRoot, 'payload.txt'), 'utf8'), 'STAGED_BIND_ROOT_DATA')
  }
  pass('R8-MIG-02c: promoteLocalStageIntoTarget(mode="bind") rejects dangling symlink targetDirectory intact')

  // 1d) mode === 'bind' when targetDirectory/<entry> is a dangling symlink (plus copyLocalToLocal E2E)
  {
    const srcFolder = path.join(migBase, 'copy-src')
    fs.mkdirSync(srcFolder, { recursive: true })
    fs.writeFileSync(path.join(srcFolder, 'a-first.txt'), 'FIRST_STAGED', 'utf8')
    fs.writeFileSync(path.join(srcFolder, 'z-dangling-conflict.txt'), 'CONFLICT_STAGED', 'utf8')

    const targetParent = path.join(migBase, 'bind-entry-parent')
    const targetFolder = path.join(targetParent, 'bound-folder')
    fs.mkdirSync(targetFolder, { recursive: true })
    fs.writeFileSync(path.join(targetFolder, 'existing-keep.txt'), 'KEEP_EXISTING', 'utf8')
    const danglingEntryTarget = path.join(migBase, 'uncreated-secret-target.txt')
    const danglingChildLink = path.join(targetFolder, 'z-dangling-conflict.txt')
    fs.symlinkSync(danglingEntryTarget, danglingChildLink)

    const stagedTransfer = await mig.copyLocalToLocal({
      jobId: 'r802-bind-dangling-entry',
      source: {
        kind: 'local',
        directory: srcFolder,
        parentDirectory: migBase,
        folderName: 'copy-src',
      },
      target: {
        kind: 'local',
        directory: targetFolder,
        parentDirectory: targetParent,
        folderName: 'bound-folder',
      },
      mode: 'bind',
      preserveTrash: false,
      strictLinks: false,
    })

    await assert.rejects(
      () => stagedTransfer.promote(),
      /Target folder already contains conflicting entry: z-dangling-conflict\.txt/,
      'mode=bind must detect dangling symlink entry conflict during preflight before renaming any sibling',
    )
    // Verify preflight rejected BEFORE moving 'a-first.txt', preserving both stage and dangling symlink
    assert.equal(fs.lstatSync(danglingChildLink).isSymbolicLink(), true, 'Child dangling symlink must remain intact')
    assert.equal(fs.readlinkSync(danglingChildLink), danglingEntryTarget)
    assert.equal(fs.existsSync(path.join(targetFolder, 'a-first.txt')), false, 'No partial promotion on conflict')
    assert.equal(fs.readFileSync(path.join(targetFolder, 'existing-keep.txt'), 'utf8'), 'KEEP_EXISTING')
    assert.equal(fs.readFileSync(path.join(stagedTransfer.stagePath, 'a-first.txt'), 'utf8'), 'FIRST_STAGED')
    assert.equal(
      fs.readFileSync(path.join(stagedTransfer.stagePath, 'z-dangling-conflict.txt'), 'utf8'),
      'CONFLICT_STAGED',
    )

    // Also verify dangling symlink at targetFolder/.aexus-bot/trash is rejected cleanly
    fs.unlinkSync(danglingChildLink)
    fs.mkdirSync(path.join(stagedTransfer.stagePath, '.aexus-bot', 'trash'), { recursive: true })
    fs.writeFileSync(path.join(stagedTransfer.stagePath, '.aexus-bot', 'trash', 'item.json'), '{}', 'utf8')
    fs.mkdirSync(path.join(targetFolder, '.aexus-bot'), { recursive: true })
    fs.symlinkSync(path.join(migBase, 'dangling-trash-dest'), path.join(targetFolder, '.aexus-bot', 'trash'))

    await assert.rejects(
      () => stagedTransfer.promote(),
      /Target folder already contains conflicting entry: \.aexus-bot/,
    )
    assert.equal(fs.lstatSync(path.join(targetFolder, '.aexus-bot', 'trash')).isSymbolicLink(), true)

    // Remove the dangling trash symlink -> promotion now succeeds cleanly
    fs.unlinkSync(path.join(targetFolder, '.aexus-bot', 'trash'))
    const resolvedPromoted = await stagedTransfer.promote()
    assert.equal(resolvedPromoted, fs.realpathSync(targetFolder))
    assert.equal(fs.existsSync(stagedTransfer.stagePath), false)
    assert.equal(fs.readFileSync(path.join(targetFolder, 'a-first.txt'), 'utf8'), 'FIRST_STAGED')
    assert.equal(fs.readFileSync(path.join(targetFolder, 'z-dangling-conflict.txt'), 'utf8'), 'CONFLICT_STAGED')
    assert.equal(fs.readFileSync(path.join(targetFolder, 'existing-keep.txt'), 'utf8'), 'KEEP_EXISTING')
  }
  pass('R8-MIG-02d: promoteLocalStageIntoTarget(mode="bind") rejects dangling child & .aexus-bot/trash symlinks atomically')

  // ===========================================================================
  // Suite 2: R8-SEC-01 — Scheduler pendingEvents Authorization Projection
  // ===========================================================================
  const daemonBootDir = path.join(temp, 'daemon-boot')
  fs.mkdirSync(daemonBootDir, { recursive: true })
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(daemonBootDir, 'node_modules'), 'dir')
  const tempDaemonEntry = path.join(daemonBootDir, 'daemon.cjs')

  await build({
    entryPoints: [path.join(root, 'src/main/daemon.ts')],
    outfile: tempDaemonEntry,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  coreFixture = await fixtureCore({ HOME: isolatedHome, USERPROFILE: isolatedHome }, tempDaemonEntry)

  const rpc = async (cmd, args = {}, token = null) => {
    const res = await coreFixture.request(token, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }

  const governor = await coreFixture.create('R8S02 Governor', 'governor')
  const manager = await coreFixture.create('R8S02 Manager', 'manager')
  const worker = await coreFixture.create('R8S02 Worker', 'employee')

  const govTok = await coreFixture.token(governor.id)
  const mgrTok = await coreFixture.token(manager.id)

  const channel = await rpc('channel.create', {
    name: 'R8S02 Market Feed',
    engine: { kind: 'external', location: 'local', name: 'R8S02 Collector' },
  })
  const srcRestricted = await rpc('channel.source-add', {
    channelId: channel.id,
    plugin: 'x',
    locator: '@r8s02_alpha',
    name: 'Restricted Alpha Feed',
  })
  const srcPublic = await rpc('channel.source-add', {
    channelId: channel.id,
    plugin: 'telegram',
    locator: 't.me/r8s02_pub',
    name: 'Public News Feed',
  })

  // Grant initial channel read access to governor, manager, and worker
  let chAccess = await rpc('channel.access', { id: channel.id })
  chAccess = await rpc('channel.access', {
    id: channel.id,
    expectedRevision: chAccess.revision,
    grants: [
      { employeeId: governor.id, level: 'read' },
      { employeeId: manager.id, level: 'read' },
      { employeeId: worker.id, level: 'read' },
    ],
  })

  // Manager creates an event schedule with clientRequestId and minCount=4 so arriving posts stay buffered in pendingEvents
  const createSpec = {
    name: 'R8S02 News Batch Monitor',
    action: {
      type: 'agent',
      employeeId: worker.id,
      prompt: 'Summarize buffered channel updates.',
    },
    rule: {
      kind: 'event',
      event: 'news.arrived',
      channelIds: [channel.id],
      minCount: 4,
      cooldownSeconds: 60,
    },
    timeoutSeconds: 600,
  }
  const clientRequestId = 'r8-02-manager-idempotent-create-1'
  const createdJob = await rpc('schedule.create', { spec: createSpec, clientRequestId }, mgrTok)
  assert.equal(createdJob.name, 'R8S02 News Batch Monitor')

  // Publish 1 restricted post and 1 public post -> both buffer into pendingEvents (2 < minCount 4)
  await rpc('channel.publish', {
    sourceId: srcRestricted.id,
    externalId: 'restricted-post-1',
    publishedAt: Date.now() - 2000,
    authorName: 'ClassifiedInsider',
    title: 'RESTRICTED_DEAL_CODENAME_ORION',
    body: 'Confidential restricted body',
    url: 'https://restricted.invalid/orion',
  })
  await rpc('channel.publish', {
    sourceId: srcPublic.id,
    externalId: 'public-post-1',
    publishedAt: Date.now() - 1000,
    authorName: 'PublicReporter',
    title: 'PUBLIC_CHANGELOG_V2',
    body: 'Public announcement body',
    url: 'https://public.invalid/v2',
  })

  // Confirm Operator sees full unredacted pendingEvents for both posts
  const operatorViewBefore = await rpc('schedule.get', { id: createdJob.id })
  assert.equal(operatorViewBefore.pendingEvents?.length, 2)
  const opRestrictedEv = operatorViewBefore.pendingEvents.find((ev) => ev.sourceId === srcRestricted.id)
  assert.ok(opRestrictedEv, 'Operator must see restricted event sourceId')
  assert.equal(opRestrictedEv.authorName, 'ClassifiedInsider')
  assert.equal(opRestrictedEv.platform, 'x')
  assert.equal(opRestrictedEv.data?.title, 'RESTRICTED_DEAL_CODENAME_ORION')

  // Now revoke srcRestricted read access ('none') from BOTH Manager and Governor while keeping root channel 'read'
  await rpc('channel.access', {
    id: channel.id,
    expectedRevision: chAccess.revision,
    grants: [
      { employeeId: governor.id, level: 'read' },
      { employeeId: governor.id, sourceId: srcRestricted.id, level: 'none' },
      { employeeId: manager.id, level: 'read' },
      { employeeId: manager.id, sourceId: srcRestricted.id, level: 'none' },
      { employeeId: worker.id, level: 'read' },
    ],
  })

  const assertProjectedPendingEvents = (jobPayload, callerLabel) => {
    assert.equal(jobPayload.pendingEvents?.length, 2, `${callerLabel}: expected 2 pendingEvents`)
    const redactedEv = jobPayload.pendingEvents.find((ev) => ev.id === opRestrictedEv.id)
    const readableEv = jobPayload.pendingEvents.find((ev) => ev.id !== opRestrictedEv.id)
    assert.ok(redactedEv, `${callerLabel}: restricted event entry must exist in sanitized form`)
    assert.ok(readableEv, `${callerLabel}: public event entry must exist`)

    // Restricted source fields must be completely stripped!
    assert.equal('data' in redactedEv, false, `${callerLabel}: restricted pendingEvents[].data must be stripped`)
    assert.equal('authorName' in redactedEv, false, `${callerLabel}: restricted authorName must be stripped`)
    assert.equal('sourceId' in redactedEv, false, `${callerLabel}: restricted sourceId must be stripped`)
    assert.equal('platform' in redactedEv, false, `${callerLabel}: restricted platform must be stripped`)
    assert.equal(JSON.stringify(redactedEv).includes('RESTRICTED_DEAL_CODENAME_ORION'), false)
    assert.equal(JSON.stringify(redactedEv).includes('ClassifiedInsider'), false)

    // Public readable source fields must remain intact!
    assert.equal(readableEv.sourceId, srcPublic.id)
    assert.equal(readableEv.authorName, 'PublicReporter')
    assert.equal(readableEv.platform, 'telegram')
    assert.equal(readableEv.data?.title, 'PUBLIC_CHANGELOG_V2')
  }

  // Baseline reference: schedule.get & schedule.list for Manager and Governor
  const mgrGet = await rpc('schedule.get', { id: createdJob.id }, mgrTok)
  const mgrList = await rpc('schedule.list', {}, mgrTok)
  assertProjectedPendingEvents(mgrGet, 'Manager schedule.get')
  assertProjectedPendingEvents(mgrList.find((j) => j.id === createdJob.id), 'Manager schedule.list')

  // 2a) schedule.create idempotent replay with clientRequestId by Manager
  const replayJob = await rpc('schedule.create', { spec: createSpec, clientRequestId }, mgrTok)
  assert.equal(replayJob.id, createdJob.id, 'Idempotent replay must return existing job ID')
  assertProjectedPendingEvents(replayJob, 'Manager schedule.create idempotent replay')
  assert.deepEqual(replayJob.pendingEvents, mgrGet.pendingEvents, 'create replay must match schedule.get projection')
  pass('R8-SEC-01a: schedule.create (idempotent clientRequestId replay) strips restricted pendingEvents fields')

  // 2b) schedule.update by Manager and by Governor (metadata/timeout patch preserving pendingEvents)
  const mgrUpdated = await rpc(
    'schedule.update',
    {
      id: createdJob.id,
      patch: { name: 'R8S02 News Batch Monitor v2', timeoutSeconds: 900 },
    },
    mgrTok,
  )
  assert.equal(mgrUpdated.name, 'R8S02 News Batch Monitor v2')
  assertProjectedPendingEvents(mgrUpdated, 'Manager schedule.update')

  const govUpdated = await rpc(
    'schedule.update',
    {
      id: createdJob.id,
      patch: { name: 'R8S02 News Batch Monitor v3' },
    },
    govTok,
  )
  assert.equal(govUpdated.name, 'R8S02 News Batch Monitor v3')
  assertProjectedPendingEvents(govUpdated, 'Governor schedule.update')

  // Verify underlying persisted job in Core still retains unredacted pendingEvents for Operator!
  const operatorViewAfterUpdate = await rpc('schedule.get', { id: createdJob.id })
  const opAfterRestricted = operatorViewAfterUpdate.pendingEvents.find((ev) => ev.id === opRestrictedEv.id)
  assert.equal(opAfterRestricted?.data?.title, 'RESTRICTED_DEAL_CODENAME_ORION')
  assert.equal(opAfterRestricted?.authorName, 'ClassifiedInsider')
  assert.equal(opAfterRestricted?.sourceId, srcRestricted.id)
  pass('R8-SEC-01b: schedule.update projects pendingEvents for Manager & Governor without mutating Core state')

  // 2c) schedule.pause by Governor & Manager
  const govPaused = await rpc('schedule.pause', { id: createdJob.id }, govTok)
  assert.equal(govPaused.enabled, false)
  assertProjectedPendingEvents(govPaused, 'Governor schedule.pause')

  const mgrPausedAgain = await rpc('schedule.pause', { id: createdJob.id }, mgrTok)
  assert.equal(mgrPausedAgain.enabled, false)
  assertProjectedPendingEvents(mgrPausedAgain, 'Manager schedule.pause')
  assert.deepEqual(mgrPausedAgain.pendingEvents, mgrGet.pendingEvents, 'pause must match schedule.get projection')
  pass('R8-SEC-01c: schedule.pause projects pendingEvents for Governor & Manager identically to schedule.get/list')
} finally {
  if (coreFixture) {
    await coreFixture.close()
  }
  for (const [key, val] of Object.entries(prevEnv)) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

assert.equal(fs.existsSync(temp), false, 'Temporary test directory must be completely removed')
console.log(`ALL ${passed.length} SEAT R8-02 CHECKS PASSED`)
