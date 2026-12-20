// Seat 02 security, governance, isolation, concurrency & lifecycle regression suite.
// Uses isolated temporary AEXUS_BOT_HOME, temporary workspaces, and deterministic protocol fixtures (0 paid model calls).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const runFile = promisify(execFile)
const root = path.resolve(import.meta.dirname, '..')
const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

const f = await fixtureCore()

const rpc = async (cmd, args = {}, token = null) => {
  const res = await f.request(token, cmd, args)
  assert.ok(res.ok, `${cmd} failed: ${res.error}`)
  return res.data
}

const deny = async (cmd, args = {}, token = null) => {
  const res = await f.request(token, cmd, args)
  assert.equal(res.ok, false, `${cmd} unexpectedly succeeded`)
  return res.error
}

try {
  const appHome = f.env.AEXUS_BOT_HOME
  const secretary = await f.create('Seat02 Secretary', 'secretary')
  const manager = await f.create('Seat02 Manager', 'manager')
  const empA = await f.create('Seat02 Alice', 'employee')
  const empB = await f.create('Seat02 Bob', 'employee')

  const secTok = await f.token(secretary.id)
  const mgrTok = await f.token(manager.id)
  const tokA = await f.token(empA.id)
  const tokB = await f.token(empB.id)

  // =========================================================================
  // 1. CAT2-01: Secretary ui.* block & fileEndpoint / transfer.* containment
  // =========================================================================
  const secCommands = await rpc('api.list', {}, secTok)
  const secCmdNames = new Set((Array.isArray(secCommands) ? secCommands : secCommands.commands ?? []).map((c) => c.name))
  for (const forbidden of [
    'ui.view',
    'ui.dom',
    'ui.text',
    'ui.click',
    'ui.type',
    'ui.wait',
    'ui.style',
    'ui.screenshot',
    'ui.drag',
    'ui.wheel',
    'auth.agent-token',
    'question.answer',
    'storage.approve',
  ]) {
    assert.equal(secCmdNames.has(forbidden), false, `Secretary api.list must NOT expose ${forbidden}`)
  }

  for (const [uiCmd, uiArgs] of [
    ['ui.screenshot', { path: path.join(f.temp, 'sec-shot.png') }],
    ['ui.click', { selector: 'button' }],
    ['ui.dom', { selector: 'body' }],
    ['ui.text', {}],
    ['ui.type', { selector: 'input', text: 'x' }],
    ['ui.drag', { selector: 'div', dx: 10, dy: 10 }],
    ['ui.wheel', { selector: 'div', dx: 0, dy: 20 }],
  ]) {
    const err = await deny(uiCmd, uiArgs, secTok)
    assert.match(err, /Forbidden|Only the user/i)
  }

  // Secretary blocked from reading APP_HOME secrets via { hostId: 'local' } or { local: true }
  const controlTokenPath = path.join(appHome, 'control.token')
  const sessionsJsonPath = path.join(appHome, 'sessions.json')
  const credKeyDir = path.join(appHome, 'cloud-hosts')
  const credKeyPath = path.join(credKeyDir, 'credential.key')
  fs.mkdirSync(credKeyDir, { recursive: true, mode: 0o700 })
  if (!fs.existsSync(credKeyPath)) fs.writeFileSync(credKeyPath, crypto.randomBytes(32), { mode: 0o600 })

  await deny('transfer.download-info', { from: { hostId: 'local', path: '.aexus-bot/control.token' } }, secTok)
  await deny('transfer.download-info', { from: { asset: 'host:local', path: 'sessions.json' } }, secTok)
  await deny('transfer.download-info', { from: { local: true, path: controlTokenPath } }, secTok)
  await deny('transfer.download-info', { from: { local: true, path: credKeyPath } }, secTok)
  await deny('transfer.download-info', { from: { local: true, path: sessionsJsonPath } }, secTok)
  await deny('transfer.download-info', { from: { local: true, path: path.join(root, 'package.json') } }, secTok)
  await deny('transfer.upload-begin', { to: { local: true, path: appHome }, name: 'pwn.txt', bytes: 4 }, secTok)

  // Symlink inside employee workspace pointing to APP_HOME/control.token must also be blocked via { local: true }
  const sneakLink = path.join(empA.cwd, 'sneak-token-link')
  fs.symlinkSync(controlTokenPath, sneakLink)
  await deny('transfer.download-info', { from: { local: true, path: sneakLink } }, secTok)
  fs.rmSync(sneakLink, { force: true })

  // Secretary download-save blocked when targeting APP_HOME or applicationRoot or dangling symlink
  const safeSharedFile = path.join(f.env.AEXUS_BOT_SHARED_DIR, 'public-report.txt')
  fs.mkdirSync(f.env.AEXUS_BOT_SHARED_DIR, { recursive: true })
  fs.writeFileSync(safeSharedFile, 'Approved shared report')
  await deny(
    'transfer.download-save',
    { from: { shared: true, path: 'public-report.txt' }, path: path.join(appHome, 'overwritten.txt'), overwrite: true },
    secTok,
  )
  await deny(
    'transfer.download-save',
    { from: { shared: true, path: 'public-report.txt' }, path: path.join(root, 'overwritten-pkg.txt'), overwrite: true },
    secTok,
  )
  const danglingDest = path.join(f.temp, 'dangling-dest-link.txt')
  fs.symlinkSync(path.join(appHome, 'injected.txt'), danglingDest)
  await deny(
    'transfer.download-save',
    { from: { shared: true, path: 'public-report.txt' }, path: danglingDest, overwrite: true },
    secTok,
  )
  fs.rmSync(danglingDest, { force: true })

  // Legitimate Secretary explicit app-admin operations continue to succeed!
  const safeExportOut = path.join(f.temp, 'sec-legit-download.txt')
  const savedRes = await rpc(
    'transfer.download-save',
    { from: { shared: true, path: 'public-report.txt' }, path: safeExportOut },
    secTok,
  )
  assert.equal(savedRes.saved, true)
  assert.equal(fs.readFileSync(safeExportOut, 'utf8'), 'Approved shared report')

  const mState = await rpc('messenger.state', {}, secTok)
  assert.ok(mState && typeof mState === 'object')

  const grp = await rpc('chat.create', { name: 'Sec-Admin-Group', members: [empA.id, empB.id], ownerId: empA.id })
  const up = await rpc(
    'conversation.file',
    { conversation: `group:${grp.id}`, operation: 'write', path: 'doc.txt', content: 'group attachment content' },
    secTok,
  )
  assert.ok(up)
  const posted = await rpc(
    'chat.post',
    {
      id: grp.id,
      text: 'Published attachment post',
      files: ['@workspace/doc.txt'],
      clientMessageId: 'sec-cat2-01-post',
    },
    secTok,
  )
  await rpc('chat.acknowledge', { id: grp.id, messageId: posted.id }, secTok)
  const entryInfo = await rpc('conversation.entry', { conversation: `group:${grp.id}`, id: posted.id }, secTok)
  assert.equal(entryInfo.attachments.length, 1)
  const localAttachmentDest = path.join(f.temp, 'sec-conv-download-local.txt')
  await rpc(
    'conversation.download-local',
    {
      conversation: `group:${grp.id}`,
      entryId: posted.id,
      attachmentId: entryInfo.attachments[0].id,
      path: localAttachmentDest,
    },
    secTok,
  )
  assert.equal(fs.readFileSync(localAttachmentDest, 'utf8'), 'group attachment content')
  pass('CAT2-01 Secretary ui.* blocked & fileEndpoint/transfer.* APP_HOME containment enforced while messenger.state, chat.acknowledge & conversation.download-local succeed')

  // =========================================================================
  // 2. CAT2-03: governance.recycle validates and atomically consumes approvalId
  // =========================================================================
  const orphan1Dir = path.join(appHome, 'direct', 'media', 'retired_emp_one')
  const orphan2Dir = path.join(appHome, 'direct', 'media', 'retired_emp_two')
  fs.mkdirSync(orphan1Dir, { recursive: true })
  fs.mkdirSync(orphan2Dir, { recursive: true })
  fs.writeFileSync(path.join(orphan1Dir, 'chat1.txt'), 'Orphan employee 1 private media')
  fs.writeFileSync(path.join(orphan2Dir, 'chat2.txt'), 'Orphan employee 2 private media')

  // Fake approvalId MUST NOT bypass approval!
  const fakeRecycle = await rpc(
    'governance.recycle',
    { scope: 'archived-employees', dryRun: false, approvalId: 'fake-id' },
    secTok,
  )
  assert.equal(fakeRecycle.removedCount, 0)
  assert.equal(fakeRecycle.blockedNeedingApproval.length, 2)
  assert.equal(fs.existsSync(path.join(orphan1Dir, 'chat1.txt')), true)
  assert.equal(fs.existsSync(path.join(orphan2Dir, 'chat2.txt')), true)

  // Request cleanup for orphan1Dir; while still pending, recycle MUST still block!
  const orphanReq = await rpc(
    'storage.request-clean',
    { domain: 'privateChats', targetPath: orphan1Dir, mode: 'empty-dir', recoverable: true },
    secTok,
  )
  const pendingRecycle = await rpc(
    'governance.recycle',
    { scope: 'archived-employees', dryRun: false, approvalId: orphanReq.request.id },
    secTok,
  )
  assert.equal(pendingRecycle.removedCount, 0)
  assert.equal(fs.existsSync(path.join(orphan1Dir, 'chat1.txt')), true)

  // Real user approves orphan1Dir request -> recycle cleans ONLY orphan1Dir and marks request executed!
  await rpc('storage.approve', { requestId: orphanReq.request.id, decision: 'approve', executeNow: false }, null)
  const validRecycle = await rpc(
    'governance.recycle',
    { scope: 'archived-employees', dryRun: false, approvalId: orphanReq.request.id },
    secTok,
  )
  assert.equal(validRecycle.removedCount, 1)
  assert.equal(validRecycle.blockedNeedingApproval.length, 1)
  assert.equal(fs.existsSync(orphan1Dir), false, 'Approved archived-employee folder must be recycled')
  assert.equal(fs.existsSync(path.join(orphan2Dir, 'chat2.txt')), true, 'Unapproved archived-employee folder must stay intact')

  // Reusing the already-executed approvalId on a new folder MUST NOT delete anything!
  fs.mkdirSync(orphan1Dir, { recursive: true })
  fs.writeFileSync(path.join(orphan1Dir, 'new.txt'), 'Must survive replay')
  const replayRecycle = await rpc(
    'governance.recycle',
    { scope: 'archived-employees', dryRun: false, approvalId: orphanReq.request.id },
    secTok,
  )
  assert.equal(replayRecycle.removedCount, 0)
  assert.equal(fs.existsSync(path.join(orphan1Dir, 'new.txt')), true)
  pass('CAT2-03 governance.recycle rejects fake/pending/replayed approvalIds and atomically consumes verified approvals')

  // =========================================================================
  // 3. CAT2-04: Storage approval mode/recoverable/paths binding, concurrency & storageRestore symlink guard
  // =========================================================================
  const sharedCleanDir = path.join(f.env.AEXUS_BOT_SHARED_DIR, 'seat02-clean-box')
  fs.mkdirSync(path.join(sharedCleanDir, 'node_modules', 'dep'), { recursive: true })
  fs.writeFileSync(path.join(sharedCleanDir, 'node_modules', 'dep', 'index.js'), 'cache-bytes')
  fs.writeFileSync(path.join(sharedCleanDir, 'keep-important.md'), 'Critical business doc')
  fs.writeFileSync(path.join(sharedCleanDir, 'target-a.txt'), 'Target A')
  fs.writeFileSync(path.join(sharedCleanDir, 'target-b.txt'), 'Target B')

  // Create & approve a `cache` + `recoverable: true` approval for empA on sharedCleanDir
  const cacheReq = await rpc(
    'storage.request-clean',
    {
      domain: 'shared',
      targetPath: sharedCleanDir,
      mode: 'cache',
      recoverable: true,
      executorEmployeeId: empA.id,
    },
    secTok,
  )
  await rpc('storage.approve', { requestId: cacheReq.request.id, decision: 'approve', grantScope: 'directory' }, null)

  // Attempting `empty-dir` with that `cache` approvalId / directoryGrant MUST NOT clean business files!
  const escalateMode = await rpc(
    'storage.my-clean',
    {
      scope: 'shared',
      relativeDir: 'seat02-clean-box',
      mode: 'empty-dir',
      recoverable: true,
      dryRun: false,
      approvalId: cacheReq.request.id,
    },
    tokA,
  )
  assert.equal(escalateMode.status, 'authorization_required', 'cache approval must not authorize empty-dir')
  assert.equal(fs.existsSync(path.join(sharedCleanDir, 'keep-important.md')), true)

  // Attempting `recoverable: false` with a `recoverable: true` approval MUST NOT clean!
  const escalateUnrecoverable = await rpc(
    'storage.my-clean',
    {
      scope: 'shared',
      relativeDir: 'seat02-clean-box',
      mode: 'cache',
      recoverable: false,
      dryRun: false,
      approvalId: cacheReq.request.id,
    },
    tokA,
  )
  assert.equal(escalateUnrecoverable.status, 'authorization_required', 'recoverable:true approval must not authorize recoverable:false')
  assert.equal(fs.existsSync(path.join(sharedCleanDir, 'node_modules', 'dep', 'index.js')), true)

  // Targets subset enforcement: approval for ['target-a.txt'] must NOT authorize ['target-a.txt', 'target-b.txt']
  const targetsReq = await rpc(
    'storage.request-clean',
    {
      domain: 'shared',
      targetPath: sharedCleanDir,
      mode: 'targets',
      paths: ['target-a.txt'],
      recoverable: true,
      executorEmployeeId: empA.id,
    },
    secTok,
  )
  await rpc('storage.approve', { requestId: targetsReq.request.id, decision: 'approve', grantScope: 'once' }, null)
  const widerTargets = await rpc(
    'storage.my-clean',
    {
      scope: 'shared',
      relativeDir: 'seat02-clean-box',
      mode: 'targets',
      paths: ['target-a.txt', 'target-b.txt'],
      recoverable: true,
      dryRun: false,
      approvalId: targetsReq.request.id,
    },
    tokA,
  )
  assert.equal(widerTargets.status, 'authorization_required')
  assert.equal(fs.existsSync(path.join(sharedCleanDir, 'target-a.txt')), true)
  assert.equal(fs.existsSync(path.join(sharedCleanDir, 'target-b.txt')), true)

  // Concurrent executeStorageClean on the approved `once` request (`targetsReq.request.id`): at most ONE succeeds!
  const [exec1, exec2] = await Promise.all([
    f.request(secTok, 'storage.execute-clean', { requestId: targetsReq.request.id }),
    f.request(secTok, 'storage.execute-clean', { requestId: targetsReq.request.id }),
  ])
  const successes = [exec1, exec2].filter((r) => r.ok)
  const failures = [exec1, exec2].filter((r) => !r.ok)
  assert.equal(successes.length, 1, `Expected exactly 1 concurrent executeStorageClean success, got ${successes.length}`)
  assert.equal(failures.length, 1, `Expected 1 concurrent executeStorageClean rejection, got ${failures.length}`)
  assert.equal(fs.existsSync(path.join(sharedCleanDir, 'target-a.txt')), false)

  // storageRestore symlink traversal guard:
  // Clean a cache file in empA's own workspace to get a real trash batch
  fs.mkdirSync(path.join(empA.cwd, 'sub-restore', 'dist'), { recursive: true })
  fs.writeFileSync(path.join(empA.cwd, 'sub-restore', 'dist', 'app.js'), 'compiled-output')
  const empClean = await rpc('storage.my-clean', { scope: 'workspace', mode: 'cache', dryRun: false, recoverable: true }, tokA)
  assert.equal(empClean.status, 'cleaned')
  assert.ok(empClean.trashId)

  // Plant a symlink at intermediate directory `sub-restore/dist` pointing to empB.cwd!
  const outsideVictim = path.join(empB.cwd, 'victim-dir')
  fs.mkdirSync(outsideVictim, { recursive: true })
  fs.symlinkSync(outsideVictim, path.join(empA.cwd, 'sub-restore', 'dist'))
  await deny('storage.restore', { trashId: empClean.trashId }, tokA)
  assert.equal(fs.existsSync(path.join(outsideVictim, 'app.js')), false, 'storage.restore must never traverse symlink into another workspace')

  // Remove the malicious symlink -> legitimate restore now succeeds!
  fs.rmSync(path.join(empA.cwd, 'sub-restore', 'dist'), { force: true })
  const legitRestore = await rpc('storage.restore', { trashId: empClean.trashId }, tokA)
  assert.equal(legitRestore.restoredCount, 1)
  assert.equal(fs.readFileSync(path.join(empA.cwd, 'sub-restore', 'dist', 'app.js'), 'utf8'), 'compiled-output')
  pass('CAT2-04 Storage approval mode/recoverable/paths binding, atomic single-execution under concurrency & storageRestore symlink guard passed')

  // =========================================================================
  // 4. CAT2-07 & CAT2-10: Bound manager blocked from host credentials + concurrent host.access serialization
  // =========================================================================
  const host = await rpc('host.create', {
    name: 'Seat02 Prod Host',
    host: '10.255.255.1',
    port: 22,
    user: 'deploy',
    os: 'linux',
    auth: 'password',
    password: 'top-secret-ssh-password-seat02',
    defaultDirectory: '/home/deploy/workspaces',
  })

  // Inject hostId binding onto `manager` in sessions.json and restart Core cleanly (or bind via cloud host settings)
  // Wait: let's bind manager via a fresh cloud-bound manager or store check without touching real user state:
  await f.stop()
  const sessionsData = JSON.parse(fs.readFileSync(sessionsJsonPath, 'utf8'))
  const mgrRecord = sessionsData.sessions.find((s) => s.id === manager.id)
  mgrRecord.hostId = host.id
  mgrRecord.workspaceMode = 'cloud'
  mgrRecord.remoteRoot = '/home/deploy/workspaces'
  mgrRecord.cwd = '/home/deploy/workspaces/seat02-manager'
  fs.writeFileSync(sessionsJsonPath, JSON.stringify(sessionsData, null, 2) + '\n')
  await f.start()

  // Bound manager WITHOUT hostRights.write MUST NOT read host credentials!
  await deny('host.credentials', { id: host.id }, mgrTok)
  const mgrHostList = await rpc('host.list', { credentials: true }, mgrTok)
  const mgrHostView = mgrHostList.find((h) => h.id === host.id)
  assert.ok(mgrHostView, 'Bound manager sees summary of bound host')
  assert.equal(mgrHostView.credentials, undefined, 'Bound manager without write grant MUST NOT receive host credentials')
  assert.equal(JSON.stringify(mgrHostList).includes('top-secret-ssh-password-seat02'), false)

  // CAT2-10: Concurrent host.access updates with identical expectedRevision must serialize and reject stale revision!
  const initialAccess = await rpc('host.access', {}, secTok)
  const baseRev = initialAccess.revision
  const [ha1, ha2] = await Promise.all([
    f.request(secTok, 'host.access', {
      updates: [{ employeeId: empA.id, resourceId: `host:${host.id}`, read: true, write: false, create: false }],
      expectedRevision: baseRev,
    }),
    f.request(secTok, 'host.access', {
      updates: [{ employeeId: empB.id, resourceId: `host:${host.id}`, read: true, write: true, create: false }],
      expectedRevision: baseRev,
    }),
  ])
  const haOk = [ha1, ha2].filter((r) => r.ok)
  const haFail = [ha1, ha2].filter((r) => !r.ok)
  assert.equal(haOk.length, 1, 'Exactly one concurrent host.access mutation with same expectedRevision must succeed')
  assert.equal(haFail.length, 1, 'Second concurrent host.access mutation with stale expectedRevision must fail')
  assert.match(haFail[0].error, /Host access changed; reload before saving/)
  const afterAccess = await rpc('host.access', {}, secTok)
  assert.equal(afterAccess.revision, baseRev + 1)
  pass('CAT2-07 Bound manager blocked from cloud host credentials & CAT2-10 concurrent host.access updates serialized cleanly')

  // =========================================================================
  // 5. CAT2-09: macOS Seatbelt sandbox-exec isolation hardening
  // =========================================================================
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    const isoEmp = await rpc('card.create', {
      title: 'Seat02 Isolated',
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
      permissionMode: 'default',
      accessMode: 'isolated',
    })
    await f.ready(isoEmp.id)

    // Start a dummy TCP listener on 127.0.0.1:5151 if port 5151 is free, to test loopback port 5151 block
    let dummy5151 = net.createServer()
    let listening5151 = false
    await new Promise((resolve) => {
      dummy5151.once('error', () => resolve())
      dummy5151.listen(5151, '127.0.0.1', () => {
        listening5151 = true
        resolve()
      })
    })

    try {
      const runnerTs = path.join(f.temp, 'seat02-isolation-runner.ts')
      const runnerCjs = path.join(f.temp, 'seat02-isolation-runner.cjs')
      fs.writeFileSync(
        runnerTs,
        `import { spawnEmployeeProcess } from ${JSON.stringify(path.join(root, 'src/main/agent-process-isolation.ts'))};
const child = spawnEmployeeProcess(${JSON.stringify(isoEmp.id)}, ${JSON.stringify(process.execPath)}, ['-e', process.argv[2]], { env: process.env, cwd: ${JSON.stringify(isoEmp.cwd)} });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on('close', (code) => process.exit(code ?? 1));`,
      )
      await build({
        entryPoints: [runnerTs],
        outfile: runnerCjs,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        logLevel: 'silent',
      })

      const sshDir = path.join(os.homedir(), '.ssh')
      const hasSshDir = fs.existsSync(sshDir)
      const childProbe = `
const fs = require('node:fs');
const net = require('node:net');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

// 1. APP_HOME secrets unreadable
assert.throws(() => fs.readFileSync(${JSON.stringify(controlTokenPath)}));
assert.throws(() => fs.readFileSync(${JSON.stringify(sessionsJsonPath)}));

// 2. User ~/.ssh unreadable when present
if (${JSON.stringify(hasSshDir)}) {
  assert.throws(() => fs.readdirSync(${JSON.stringify(sshDir)}));
}

// 3. permissionMode === 'default' => workspace write blocked by Seatbelt
assert.throws(() => fs.writeFileSync('must-not-write.txt', 'blocked'));

// 4. Authenticated CLI over SOCKET_PATH still works!
const who = JSON.parse(execFileSync(process.execPath, [${JSON.stringify(path.join(root, 'bin/agents'))}, 'auth', 'whoami', '--json'], { encoding: 'utf8' }));
assert.equal(who.data.principal.employeeId, ${JSON.stringify(isoEmp.id)});

// 5. Loopback port 5151 blocked
if (${JSON.stringify(listening5151)}) {
  const s = net.connect(5151, '127.0.0.1');
  s.on('connect', () => { s.destroy(); process.exit(2); });
  s.on('error', (err) => {
    assert.equal(err.code, 'EPERM');
    console.log('SEAT02_SEATBELT_OK');
    process.exit(0);
  });
} else {
  console.log('SEAT02_SEATBELT_OK');
}
`
      const probeOut = await runFile(process.execPath, [runnerCjs, childProbe], { env: f.env, timeout: 15000 })
      assert.match(probeOut.stdout, /SEAT02_SEATBELT_OK/)
      assert.equal(fs.existsSync(path.join(isoEmp.cwd, 'must-not-write.txt')), false)
    } finally {
      if (listening5151) await new Promise((r) => dummy5151.close(() => r()))
    }
    pass('CAT2-09 macOS Seatbelt denies APP_HOME & ~/.ssh reads, blocks read-only workspace writes, blocks localhost:5151, and preserves CLI socket')
  }

  // =========================================================================
  // 6. CAT6-12: removeEmployees rejects shared native-session refs BEFORE setting deleting:true or revoking token
  // =========================================================================
  const sharedEmp1 = await f.create('Seat02 SharedRef1', 'employee')
  const sharedEmp2 = await f.create('Seat02 SharedRef2', 'employee')
  const sharedEmp1Tok = await f.token(sharedEmp1.id)

  // Seed a non-external native session ref on sharedEmp1 that is also referenced by sharedEmp2
  await f.stop()
  const storeBeforeRemove = JSON.parse(fs.readFileSync(sessionsJsonPath, 'utf8'))
  const s1 = storeBeforeRemove.sessions.find((s) => s.id === sharedEmp1.id)
  const s2 = storeBeforeRemove.sessions.find((s) => s.id === sharedEmp2.id)
  const sharedThreadId = s1.threadId || 'thread_shared_seat02_ref'
  s1.threadId = sharedThreadId
  s1.nativeSessions = [{ engine: 'codex', id: sharedThreadId, ownership: 'managed' }]
  s2.nativeSessions = [...(s2.nativeSessions ?? []), { engine: 'codex', id: sharedThreadId, ownership: 'managed' }]
  fs.writeFileSync(sessionsJsonPath, JSON.stringify(storeBeforeRemove, null, 2) + '\n')
  await f.start()

  const removeErr = await deny('card.remove', { ids: [sharedEmp1.id] }, null)
  assert.match(removeErr, /原生会话仍被其他员工引用/)

  // Verify zero side effects: deleting is still false, employee still in session.list, and credential token STILL works!
  const rosterAfterReject = (await rpc('session.list')).sessions
  const s1After = rosterAfterReject.find((s) => s.id === sharedEmp1.id)
  assert.ok(s1After, 'sharedEmp1 must still appear in active session.list')
  assert.equal(Boolean(s1After.deleting), false, 'sharedEmp1 must NOT be left bricked with deleting: true')
  const whoAfterReject = await rpc('auth.whoami', {}, sharedEmp1Tok)
  assert.equal(whoAfterReject.principal.employeeId, sharedEmp1.id, 'sharedEmp1 token must NOT be revoked when removal preflight fails')
  pass('CAT6-12 removeEmployees preflights shared native-session refs with zero side effects (no deleting:true bricking, no credential revocation)')

  console.log(`\nALL ${checks.length} SEAT-02 SECURITY & GOVERNANCE REGRESSION CHECKS PASSED`)
} finally {
  await f.close()
}
