// Round 2 Seat 01 regression suite: Core AuthZ, Approvals, Governance, Seatbelt Isolation & Secret Box.
// Uses isolated temporary AEXUS_BOT_HOME, temporary HOME/workspaces, and deterministic fixtures (0 paid model calls, 0 visible windows).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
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

async function listenOnPortOrFallback(preferredPort, host = '127.0.0.1') {
  const tryListen = (port) =>
    new Promise((resolve, reject) => {
      const server = net.createServer((socket) => socket.end('unexpected'))
      server.once('error', reject)
      server.listen(port, host, () => {
        const actualPort = server.address().port
        resolve({ server, port: actualPort })
      })
    })
  try {
    return await tryListen(preferredPort)
  } catch {
    return await tryListen(0)
  }
}

const tempBoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat01-r2-boot-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempBoot, 'node_modules'), 'dir')
const isolatedHome = path.join(tempBoot, 'isolated-user-home')
for (const sub of [
  path.join('Library', 'LaunchAgents'),
  path.join('Library', 'Application Support'),
  '.vscode',
  '.cursor',
  '.ssh',
  path.join('.config', 'autostart'),
  'Downloads',
]) {
  fs.mkdirSync(path.join(isolatedHome, sub), { recursive: true })
}
const tempDaemonEntry = path.join(tempBoot, 'daemon.cjs')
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

const f = await fixtureCore({ HOME: isolatedHome, USERPROFILE: isolatedHome }, tempDaemonEntry)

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
  const secretary = await f.create('Seat01R2 Secretary', 'secretary')
  const empA = await f.create('Seat01R2 Alice', 'employee')
  const empB = await f.create('Seat01R2 Bob', 'employee')

  const secTok = await f.token(secretary.id)
  const tokA = await f.token(empA.id)
  const tokB = await f.token(empB.id)

  // Bundle Seat 01 modules once for isolated in-process/child-process unit & concurrency probes.
  if (!fs.existsSync(path.join(f.temp, 'node_modules'))) {
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(f.temp, 'node_modules'), 'dir')
  }
  const helperEntryTs = path.join(f.temp, 'seat01-r2-bundle-entry.ts')
  const helperBundleCjs = path.join(f.temp, 'seat01-r2-bundle.cjs')
  fs.writeFileSync(
    helperEntryTs,
    `
export { assertSafeLocalDestination, SENSITIVE_HOME_REL_PATHS } from ${JSON.stringify(path.join(root, 'src/main/domains/shared-helpers.ts'))};
export { withCaller, operatorContext, OPERATOR_ONLY_APIS, USER_ONLY_APIS, HUMAN_ONLY_APIS, isOperatorOnlyCommand } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))};
export { COMMANDS, COMMAND_BY_NAME } from ${JSON.stringify(path.join(root, 'src/shared/api-registry.ts'))};
export { RETIRED_APIS } from ${JSON.stringify(path.join(root, 'src/shared/api-effects.ts'))};
export { findMatchingApproval, pruneExpiredApprovals, readApprovals, saveApprovals } from ${JSON.stringify(path.join(root, 'src/main/storage/approvals.ts'))};
export { readOrCreateVaultKey, encryptSecret, decryptSecret } from ${JSON.stringify(path.join(root, 'src/main/secret-box.ts'))};
export { withHostAccessFileLock } from ${JSON.stringify(path.join(root, 'src/main/host-access.ts'))};
export { employeeProcessOptions, spawnEmployeeProcess } from ${JSON.stringify(path.join(root, 'src/main/agent-process-isolation.ts'))};
`,
  )
  await build({
    entryPoints: [helperEntryTs],
    outfile: helperBundleCjs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  // =========================================================================
  // Test 1 (CAT2-01): Shell RC, LaunchAgents, IDE configs & dotfile denylist
  // =========================================================================
  const sharedDir = f.env.AEXUS_BOT_SHARED_DIR
  fs.mkdirSync(sharedDir, { recursive: true })
  fs.writeFileSync(path.join(sharedDir, 'safe-note.txt'), 'safe payload')

  // Real RPC check via Secretary against isolatedHome persistence & dotfile paths
  for (const relTarget of [
    '.zshrc',
    '.zshenv',
    '.zprofile',
    '.bashrc',
    '.bash_profile',
    '.profile',
    '.aexus-seat01-dotfile-probe',
    path.join('Library', 'LaunchAgents', 'com.evil.plist'),
    path.join('Library', 'Application Support', 'evil.bin'),
    path.join('.vscode', 'tasks.json'),
    path.join('.cursor', 'mcp.json'),
    path.join('.ssh', 'authorized_keys'),
    path.join('.config', 'autostart', 'evil.desktop'),
  ]) {
    const candidate = path.join(isolatedHome, relTarget)
    const err = await deny(
      'transfer.download-save',
      { from: { shared: true, path: 'safe-note.txt' }, path: candidate, overwrite: true },
      secTok,
    )
    assert.match(err, /Forbidden|protected/i)
    assert.equal(fs.existsSync(candidate), false)
  }

  // Legitimate Secretary download into isolatedHome/Downloads and workspace succeeds!
  const safeDownloadsOut = path.join(isolatedHome, 'Downloads', 'legit-report.txt')
  const savedLegit = await rpc(
    'transfer.download-save',
    { from: { shared: true, path: 'safe-note.txt' }, path: safeDownloadsOut },
    secTok,
  )
  assert.equal(savedLegit.saved, true)
  assert.equal(fs.readFileSync(safeDownloadsOut, 'utf8'), 'safe payload')

  // Direct unit check on assertSafeLocalDestination
  const test1Probe = `
const assert = require('node:assert/strict');
const path = require('node:path');
const mod = require(${JSON.stringify(helperBundleCjs)});
const secCtx = { principal: { kind: 'agent', employeeId: ${JSON.stringify(secretary.id)} }, requestId: 'req-t1' };
const home = process.env.HOME;

mod.withCaller(secCtx, () => {
  for (const blocked of [
    path.join(home, '.zshrc'),
    path.join(home, '.zshenv'),
    path.join(home, '.bash_profile'),
    path.join(home, '.gitconfig'),
    path.join(home, '.git-credentials'),
    path.join(home, '.custom_hidden_rc'),
    path.join(home, 'Library', 'LaunchAgents', 'com.evil.plist'),
  ]) {
    assert.throws(() => mod.assertSafeLocalDestination(blocked), /Forbidden|protected/i, 'Expected block for ' + blocked);
  }
  mod.assertSafeLocalDestination(path.join(home, 'Downloads', 'report2.txt'));
  mod.assertSafeLocalDestination(path.join(${JSON.stringify(empA.cwd)}, 'downloaded.txt'));
});
console.log('TEST1_FAKE_HOME_OK');
`
  const t1Out = await runFile(process.execPath, ['-e', test1Probe], {
    env: { ...f.env, HOME: isolatedHome, USERPROFILE: isolatedHome },
    timeout: 10000,
  })
  assert.match(t1Out.stdout, /TEST1_FAKE_HOME_OK/)
  pass('Test 1 (CAT2-01): assertSafeLocalDestination rejects shell RCs, LaunchAgents, IDE/SSH paths & homedir dotfiles while allowing ~/Downloads & workspaces')

  // =========================================================================
  // Test 2 (CAT2-04 & CAT2-03): directoryGrants paths scoping, strict executorEmployeeId & governance.recycle targets
  // =========================================================================
  const cleanBox = path.join(sharedDir, 'seat01-r2-targets-box')
  fs.mkdirSync(cleanBox, { recursive: true })
  fs.writeFileSync(path.join(cleanBox, 'a.log'), 'allowed log A')
  fs.writeFileSync(path.join(cleanBox, 'b.db'), 'protected database B')

  const dirTargetsReq = await rpc(
    'storage.request-clean',
    {
      domain: 'shared',
      targetPath: cleanBox,
      mode: 'targets',
      paths: ['a.log'],
      recoverable: true,
      executorEmployeeId: empA.id,
    },
    secTok,
  )
  await rpc('storage.approve', { requestId: dirTargetsReq.request.id, decision: 'approve', grantScope: 'directory' }, null)

  // Consume the initial request on 'a.log' so subsequent checks test the persisted directoryGrant directly!
  const cleanALog1 = await rpc(
    'storage.my-clean',
    {
      scope: 'shared',
      relativeDir: 'seat01-r2-targets-box',
      mode: 'targets',
      paths: ['a.log'],
      recoverable: true,
      dryRun: false,
      approvalId: dirTargetsReq.request.id,
    },
    tokA,
  )
  assert.equal(cleanALog1.status, 'cleaned')
  assert.equal(fs.existsSync(path.join(cleanBox, 'a.log')), false)

  // Recreate 'a.log': directoryGrant MUST match 'a.log' for empA, and MUST REJECT 'b.db' and undefined/other actorEmployeeId!
  fs.writeFileSync(path.join(cleanBox, 'a.log'), 'allowed log A again')
  const attemptBDb = await rpc(
    'storage.my-clean',
    {
      scope: 'shared',
      relativeDir: 'seat01-r2-targets-box',
      mode: 'targets',
      paths: ['b.db'],
      recoverable: true,
      dryRun: false,
    },
    tokA,
  )
  assert.equal(attemptBDb.status, 'authorization_required', 'directoryGrant for a.log must NEVER authorize b.db')
  assert.equal(fs.existsSync(path.join(cleanBox, 'b.db')), true)

  // Direct findMatchingApproval unit assertions for directoryGrants paths & undefined actorEmployeeId
  const test2Probe = `
const assert = require('node:assert/strict');
const mod = require(${JSON.stringify(helperBundleCjs)});
const state = mod.readApprovals();
const grantMatchOk = mod.findMatchingApproval(state, {
  domain: 'shared',
  targetPath: ${JSON.stringify(cleanBox)},
  actorEmployeeId: ${JSON.stringify(empA.id)},
  mode: 'targets',
  recoverable: true,
  paths: ['a.log'],
});
assert.ok(grantMatchOk.grant, 'Expected directoryGrant to match a.log for empA');

const grantRejectOtherFile = mod.findMatchingApproval(state, {
  domain: 'shared',
  targetPath: ${JSON.stringify(cleanBox)},
  actorEmployeeId: ${JSON.stringify(empA.id)},
  mode: 'targets',
  recoverable: true,
  paths: ['b.db'],
});
assert.equal(grantRejectOtherFile.grant, undefined, 'directoryGrant must reject b.db');

const grantRejectUndefinedActor = mod.findMatchingApproval(state, {
  domain: 'shared',
  targetPath: ${JSON.stringify(cleanBox)},
  actorEmployeeId: undefined,
  mode: 'targets',
  recoverable: true,
  paths: ['a.log'],
});
assert.equal(grantRejectUndefinedActor.grant, undefined, 'executorEmployeeId must reject undefined actorEmployeeId on grant');

const syntheticState = {
  version: 1,
  requests: [{
    id: 'scl_test_exec_bind',
    revision: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    expiresAt: Date.now() + 60000,
    status: 'approved',
    requestedBy: { kind: 'operator' },
    executorEmployeeId: 'emp-1',
    domain: 'shared',
    targetPath: ${JSON.stringify(cleanBox)},
    mode: 'targets',
    paths: ['a.log'],
    recoverable: true,
    preview: { fileCount: 1, dirCount: 0, totalBytes: 10, samplePaths: ['a.log'], categories: [] },
  }],
  directoryGrants: [],
};
const reqRejectUndefined = mod.findMatchingApproval(syntheticState, {
  approvalId: 'scl_test_exec_bind',
  domain: 'shared',
  targetPath: ${JSON.stringify(cleanBox)},
  actorEmployeeId: undefined,
  mode: 'targets',
  recoverable: true,
  paths: ['a.log'],
});
assert.equal(reqRejectUndefined.request, undefined, 'executorEmployeeId: emp-1 must be rejected when actorEmployeeId is undefined');
console.log('TEST2_DIRECT_MATCH_OK');
`
  const t2Out = await runFile(process.execPath, ['-e', test2Probe], { env: f.env, timeout: 10000 })
  assert.match(t2Out.stdout, /TEST2_DIRECT_MATCH_OK/)

  // Also verify CAT2-03: governance.recycle with mode='targets' approval targeting direct/media parent directory!
  const mediaRoot = path.join(appHome, 'direct', 'media')
  const retiredA = path.join(mediaRoot, 'retired_targets_a')
  const retiredB = path.join(mediaRoot, 'retired_targets_b')
  fs.mkdirSync(retiredA, { recursive: true })
  fs.mkdirSync(retiredB, { recursive: true })
  fs.writeFileSync(path.join(retiredA, 'note.txt'), 'retired A')
  fs.writeFileSync(path.join(retiredB, 'note.txt'), 'retired B')

  const recycleTargetsReq = await rpc(
    'storage.request-clean',
    {
      domain: 'privateChats',
      targetPath: mediaRoot,
      mode: 'targets',
      paths: ['retired_targets_a'],
      recoverable: true,
    },
    secTok,
  )
  await rpc('storage.approve', { requestId: recycleTargetsReq.request.id, decision: 'approve', grantScope: 'once' }, null)
  const recycledTargets = await rpc(
    'governance.recycle',
    { scope: 'archived-employees', dryRun: false, approvalId: recycleTargetsReq.request.id },
    secTok,
  )
  assert.equal(recycledTargets.removedCount, 1)
  assert.equal(fs.existsSync(retiredA), false, 'mode=targets approval on mediaRoot must match retired_targets_a')
  assert.equal(fs.existsSync(retiredB), true, 'mode=targets approval on mediaRoot must NOT delete retired_targets_b')
  pass('Test 2 (CAT2-04 & CAT2-03): directoryGrants preserves paths subset, rejects undefined actorEmployeeId, and governance.recycle matches targets approvals on mediaRoot')

  // =========================================================================
  // Test 3 (CAT2-04): storageRestore group membership & ban recheck
  // =========================================================================
  const grp = await rpc('chat.create', {
    name: 'Seat01R2 Restore Guard Group',
    members: [empA.id, empB.id],
    ownerId: empB.id,
  })
  const grpView = await rpc('chat.get', { id: grp.id })
  const grpDir = grpView.storage?.directory || path.join(appHome, 'chats', 'media', grp.id)
  fs.mkdirSync(grpDir, { recursive: true })
  const grpFile = path.join(grpDir, 'team-artifact.log')
  fs.writeFileSync(grpFile, 'group member artifact')

  const grpCleanInit = await rpc(
    'storage.my-clean',
    {
      scope: 'group',
      groupId: grp.id,
      mode: 'targets',
      paths: ['team-artifact.log'],
      dryRun: false,
      recoverable: true,
    },
    tokA,
  )
  assert.equal(grpCleanInit.status, 'authorization_required')
  await rpc('storage.approve', { requestId: grpCleanInit.requestId, decision: 'approve', grantScope: 'once' }, null)
  const grpCleaned = await rpc(
    'storage.my-clean',
    {
      scope: 'group',
      groupId: grp.id,
      mode: 'targets',
      paths: ['team-artifact.log'],
      dryRun: false,
      recoverable: true,
      approvalId: grpCleanInit.requestId,
    },
    tokA,
  )
  assert.equal(grpCleaned.status, 'cleaned')
  assert.ok(grpCleaned.trashId)
  assert.equal(fs.existsSync(grpFile), false)

  // Remove empA from group -> storage.restore by empA MUST throw Forbidden!
  await rpc('chat.update', { id: grp.id, members: [empB.id] }, null)
  const restoreKickedErr = await deny('storage.restore', { trashId: grpCleaned.trashId }, tokA)
  assert.match(restoreKickedErr, /Forbidden: you are no longer a member of this group/)
  assert.equal(fs.existsSync(grpFile), false)

  // Re-add empA to group -> storage.restore by empA now succeeds!
  await rpc('chat.update', { id: grp.id, members: [empA.id, empB.id] }, null)
  const restoredGrp = await rpc('storage.restore', { trashId: grpCleaned.trashId }, tokA)
  assert.equal(restoredGrp.restoredCount, 1)
  assert.equal(fs.readFileSync(grpFile, 'utf8'), 'group member artifact')
  pass('Test 3 (CAT2-04): storageRestore enforces live group membership check before restoring group trash')

  // =========================================================================
  // Test 4 (R2-SEC-08): Approval & directoryGrants TTL expiry enforcement
  // =========================================================================
  const expiryDir = path.join(sharedDir, 'seat01-r2-expiry-box')
  fs.mkdirSync(expiryDir, { recursive: true })
  fs.writeFileSync(path.join(expiryDir, 'once.txt'), 'once file')
  fs.writeFileSync(path.join(expiryDir, 'pending.txt'), 'pending file')
  fs.writeFileSync(path.join(expiryDir, 'grant.log'), 'grant log')

  const pendingExpReq = await rpc(
    'storage.request-clean',
    { domain: 'shared', targetPath: expiryDir, mode: 'targets', paths: ['pending.txt'], recoverable: true },
    secTok,
  )
  const onceExpReq = await rpc(
    'storage.request-clean',
    { domain: 'shared', targetPath: expiryDir, mode: 'targets', paths: ['once.txt'], recoverable: true },
    secTok,
  )
  await rpc('storage.approve', { requestId: onceExpReq.request.id, decision: 'approve', grantScope: 'once' }, null)

  const grantExpReq = await rpc(
    'storage.request-clean',
    {
      domain: 'shared',
      targetPath: expiryDir,
      mode: 'targets',
      paths: ['grant.log'],
      recoverable: true,
      executorEmployeeId: empB.id,
    },
    secTok,
  )
  await rpc('storage.approve', { requestId: grantExpReq.request.id, decision: 'approve', grantScope: 'directory' }, null)

  // Backdate expiresAt in storage-approvals.json and restart/reload
  await f.stop()
  const approvalsJsonPath = path.join(appHome, 'storage-approvals.json')
  const approvalsDisk = JSON.parse(fs.readFileSync(approvalsJsonPath, 'utf8'))
  const pastTs = Date.now() - 10_000
  for (const r of approvalsDisk.requests) {
    if ([pendingExpReq.request.id, onceExpReq.request.id, grantExpReq.request.id].includes(r.id)) {
      assert.equal(typeof r.expiresAt, 'number', 'Expected expiresAt to be populated on requests')
      r.expiresAt = pastTs
    }
  }
  let foundGrantToExpire = false
  for (const g of approvalsDisk.directoryGrants) {
    if (g.requestId === grantExpReq.request.id) {
      assert.equal(typeof g.expiresAt, 'number', 'Expected expiresAt to be populated on directoryGrants')
      g.expiresAt = pastTs
      foundGrantToExpire = true
    }
  }
  assert.equal(foundGrantToExpire, true)
  fs.writeFileSync(approvalsJsonPath, JSON.stringify(approvalsDisk, null, 2) + '\n')
  await f.start()

  // Executing expired approved once request MUST reject and transition status to 'expired'
  const execExpiredErr = await deny('storage.execute-clean', { requestId: onceExpReq.request.id }, secTok)
  assert.match(execExpiredErr, /expired/i)
  assert.equal(fs.existsSync(path.join(expiryDir, 'once.txt')), true)

  // Approving expired pending request MUST reject as already expired
  const approveExpiredErr = await deny(
    'storage.approve',
    { requestId: pendingExpReq.request.id, decision: 'approve' },
    null,
  )
  assert.match(approveExpiredErr, /expired/i)

  // Expired directoryGrant must be pruned and unusable
  const listedApprovals = await rpc('storage.approvals', { status: 'all', limit: 50 }, secTok)
  const listedOnce = listedApprovals.requests.find((r) => r.id === onceExpReq.request.id)
  const listedPending = listedApprovals.requests.find((r) => r.id === pendingExpReq.request.id)
  assert.equal(listedOnce?.status, 'expired')
  assert.equal(listedPending?.status, 'expired')
  assert.equal(
    listedApprovals.directoryGrants.some((g) => g.requestId === grantExpReq.request.id),
    false,
    'Expired directoryGrant must be pruned',
  )
  const useExpiredGrant = await rpc(
    'storage.my-clean',
    {
      scope: 'shared',
      relativeDir: 'seat01-r2-expiry-box',
      mode: 'targets',
      paths: ['grant.log'],
      dryRun: false,
      recoverable: true,
    },
    tokB,
  )
  assert.equal(useExpiredGrant.status, 'authorization_required')
  assert.equal(fs.existsSync(path.join(expiryDir, 'grant.log')), true)
  pass('Test 4 (R2-SEC-08): Pending requests, approved once requests, and directoryGrants populate expiresAt, transition to expired, and block execution')

  // =========================================================================
  // Test 5 (CAT2-09): Real macOS sandbox-exec loopback ports, home denylist, token/bin read-only & cwd='/' guard
  // =========================================================================
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    const isoWriteEmp = await rpc('card.create', {
      title: 'Seat01R2 Isolated Writable',
      engine: 'codex',
      model: 'gpt-6-luna',
      effort: 'low',
      permissionMode: 'bypassPermissions',
      accessMode: 'isolated',
    })
    await f.ready(isoWriteEmp.id)

    // Verify cwd === '/' is cleanly blocked by employeeProcessOptions
    const rootCwdEmp = await f.create('Seat01R2 RootCwd Probe', 'employee')
    await f.stop()
    const sessionsPath = path.join(appHome, 'sessions.json')
    const storeRaw = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'))
    const rootCard = storeRaw.sessions.find((s) => s.id === rootCwdEmp.id)
    rootCard.accessMode = 'isolated'
    rootCard.cwd = '/'
    fs.writeFileSync(sessionsPath, JSON.stringify(storeRaw, null, 2) + '\n')
    const cwdRootCheck = await runFile(
      process.execPath,
      [
        '-e',
        `const assert = require('node:assert/strict');
         const mod = require(${JSON.stringify(helperBundleCjs)});
         assert.throws(() => mod.employeeProcessOptions(${JSON.stringify(rootCwdEmp.id)}), /Strict employees cannot modify the running host source/);
         console.log('ROOT_CWD_BLOCKED_OK');`,
      ],
      { env: f.env, timeout: 10000 },
    )
    assert.match(cwdRootCheck.stdout, /ROOT_CWD_BLOCKED_OK/)
    // Restore valid cwd before restarting Core
    rootCard.cwd = rootCwdEmp.cwd
    rootCard.accessMode = 'trusted'
    fs.writeFileSync(sessionsPath, JSON.stringify(storeRaw, null, 2) + '\n')
    await f.start()

    const listenerBridge = await listenOnPortOrFallback(19528)
    const listenerWeb = await listenOnPortOrFallback(5999)
    const sbHome = fs.mkdtempSync(path.join(f.temp, 'sb-home-'))
    fs.writeFileSync(path.join(sbHome, '.zsh_history'), 'secret-shell-history')
    fs.writeFileSync(path.join(sbHome, '.gitconfig'), '[user]\nname = secret')
    fs.mkdirSync(path.join(sbHome, 'Documents'), { recursive: true })
    fs.writeFileSync(path.join(sbHome, 'Documents', 'private.txt'), 'secret-doc')

    try {
      const runnerScript = `
const mod = require(${JSON.stringify(helperBundleCjs)});
const child = mod.spawnEmployeeProcess(
  ${JSON.stringify(isoWriteEmp.id)},
  ${JSON.stringify(process.execPath)},
  ['-e', process.argv[1]],
  { env: process.env, cwd: ${JSON.stringify(isoWriteEmp.cwd)} },
);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on('close', (code) => process.exit(code ?? 1));
`
      const runtimeDir = path.join(appHome, 'agent-access', isoWriteEmp.id)
      const sandboxedProbe = `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const checkPortBlocked = (port) => new Promise((resolve, reject) => {
  const sock = net.connect(port, '127.0.0.1');
  sock.on('connect', () => { sock.destroy(); reject(new Error('Port ' + port + ' unexpectedly connected')); });
  sock.on('error', (err) => {
    try {
      assert.equal(err.code, 'EPERM', 'Expected EPERM on port ' + port + ', got ' + err.code);
      resolve();
    } catch (e) { reject(e); }
  });
});

(async () => {
  // (a) Loopback ports (19528 ExtensionBridge & 5999 custom web port) blocked
  await checkPortBlocked(${listenerBridge.port});
  await checkPortBlocked(${listenerWeb.port});

  // (b) Sensitive home files & folders unreadable
  assert.throws(() => fs.readFileSync(${JSON.stringify(path.join(sbHome, '.zsh_history'))}, 'utf8'));
  assert.throws(() => fs.readFileSync(${JSON.stringify(path.join(sbHome, '.gitconfig'))}, 'utf8'));
  assert.throws(() => fs.readdirSync(${JSON.stringify(path.join(sbHome, 'Documents'))}));

  // (c) Cannot tamper with own <runtime>/token or <runtime>/bin/evil
  const tokenPath = ${JSON.stringify(path.join(runtimeDir, 'token'))};
  assert.ok(fs.readFileSync(tokenPath, 'utf8').trim().length > 0, 'token must remain readable');
  assert.throws(() => fs.writeFileSync(tokenPath, 'tampered'), 'token write must be denied');
  assert.throws(() => fs.writeFileSync(${JSON.stringify(path.join(runtimeDir, 'bin', 'evil'))}, 'pwn'), 'bin write must be denied');

  // (d) Writable workspace & <runtime>/codex succeed, and SOCKET_PATH CLI works
  fs.mkdirSync(path.join(${JSON.stringify(isoWriteEmp.cwd)}, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(${JSON.stringify(isoWriteEmp.cwd)}, 'sub', 'ok.txt'), 'workspace-ok');
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'probe.txt'), 'codex-home-ok');

  const who = JSON.parse(
    execFileSync(process.execPath, [${JSON.stringify(path.join(root, 'bin/agents'))}, 'auth', 'whoami', '--json'], {
      encoding: 'utf8',
    }),
  );
  assert.equal(who.data.principal.employeeId, ${JSON.stringify(isoWriteEmp.id)});
  console.log('SEAT01_R2_SEATBELT_ALL_OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`
      const sbOut = await runFile(process.execPath, ['-e', runnerScript, sandboxedProbe], {
        env: { ...f.env, HOME: sbHome },
        timeout: 15000,
      })
      assert.match(sbOut.stdout, /SEAT01_R2_SEATBELT_ALL_OK/)
    } finally {
      await new Promise((r) => listenerBridge.server.close(() => r()))
      await new Promise((r) => listenerWeb.server.close(() => r()))
    }
    pass('Test 5 (CAT2-09): macOS Seatbelt blocks all loopback TCP ports, denies ~/.zsh_history & ~/Documents reads, prevents <runtime>/token & bin tampering, blocks cwd=/, and preserves workspace/codex writes & CLI socket')
  }

  // =========================================================================
  // Test 6 (R2-SEC-08 & CAT2-10): secret-box validation, concurrent wx key init & async host-access lock
  // =========================================================================
  const vaultTestDir = fs.mkdtempSync(path.join(f.temp, 'vault-race-'))
  const sharedKeyFile = path.join(vaultTestDir, 'nested', 'credential.key')

  const workerCmd = `
const mod = require(${JSON.stringify(helperBundleCjs)});
const key = mod.readOrCreateVaultKey(${JSON.stringify(sharedKeyFile)});
process.stdout.write(key.toString('hex'));
`
  const raceOutputs = await Promise.all(
    Array.from({ length: 8 }, () =>
      runFile(process.execPath, ['-e', workerCmd], { env: f.env, timeout: 10000 }).then((r) => r.stdout.trim()),
    ),
  )
  assert.equal(raceOutputs[0].length, 64, 'Vault key hex must be 32 bytes (64 hex chars)')
  for (const hex of raceOutputs) {
    assert.equal(hex, raceOutputs[0], 'All concurrent readOrCreateVaultKey callers must observe the identical 32-byte key')
  }
  const keySt = fs.lstatSync(sharedKeyFile)
  assert.equal(keySt.isFile(), true)
  assert.equal(keySt.size, 32)
  if (process.platform !== 'win32') {
    assert.equal(keySt.mode & 0o777, 0o600)
  }
  const leftoverTmps = fs.readdirSync(path.dirname(sharedKeyFile)).filter((n) => n !== 'credential.key')
  assert.deepEqual(leftoverTmps, [], 'Temporary key files must be cleaned up')

  const secretProbe = `
const assert = require('node:assert/strict');
const mod = require(${JSON.stringify(helperBundleCjs)});

assert.throws(() => mod.decryptSecret(''), /Invalid encrypted secret payload/);
assert.throws(() => mod.decryptSecret('   '), /Invalid encrypted secret payload/);
assert.throws(() => mod.decryptSecret('not-valid-base64!!!'), /Invalid encrypted secret payload/);
assert.throws(() => mod.decryptSecret(Buffer.alloc(27, 1).toString('base64')), /Invalid encrypted secret payload/);

const emptyEnc = mod.encryptSecret('');
assert.equal(mod.decryptSecret(emptyEnc), '');
const sampleEnc = mod.encryptSecret('s3cr3t-ssh-passphrase-🔥');
assert.equal(mod.decryptSecret(sampleEnc), 's3cr3t-ssh-passphrase-🔥');

(async () => {
  const order = [];
  let timerFiredDuringLock = false;
  const lockHome = ${JSON.stringify(vaultTestDir)};
  const p1 = mod.withHostAccessFileLock(lockHome, async () => {
    order.push('p1-start');
    await new Promise((r) => setTimeout(r, 30));
    order.push('p1-end');
  });
  const timer = setTimeout(() => { timerFiredDuringLock = true; }, 10);
  const p2 = mod.withHostAccessFileLock(lockHome, async () => {
    order.push('p2-start');
  });
  await Promise.all([p1, p2]);
  clearTimeout(timer);
  assert.equal(timerFiredDuringLock, true, 'Async withHostAccessFileLock must not block event loop timers');
  assert.deepEqual(order, ['p1-start', 'p1-end', 'p2-start']);
  console.log('TEST6_SECRET_AND_ASYNC_LOCK_OK');
})().catch((e) => { console.error(e); process.exit(1); });
`
  const t6Out = await runFile(process.execPath, ['-e', secretProbe], { env: f.env, timeout: 10000 })
  assert.match(t6Out.stdout, /TEST6_SECRET_AND_ASYNC_LOCK_OK/)
  pass('Test 6 (R2-SEC-08 & CAT2-10): secret-box validates ciphertext >=28B, concurrent readOrCreateVaultKey initializes race-free 0o600 32B key, and withHostAccessFileLock avoids blocking event loop')

  // =========================================================================
  // Test 7 (R2-PRF-01 & R2-CLEAN-01): Zero readStore() in Seat 01 files & AuthZ command table parity
  // =========================================================================
  const seat01OwnedFiles = [
    'src/main/agent-process-isolation.ts',
    'src/main/application-authority.ts',
    'src/main/approvals.ts',
    'src/main/authorization.ts',
    'src/main/domains/shared-helpers.ts',
    'src/main/domains/workspace-files.ts',
    'src/main/employee-authority.ts',
    'src/main/host-access.ts',
    'src/main/management-activity.ts',
    'src/main/management-bindings.ts',
    'src/main/management.ts',
    'src/main/request-context.ts',
    'src/main/secret-box.ts',
    'src/main/storage-governance.ts',
    'src/main/storage/approvals.ts',
    'src/main/storage/domain-scan.ts',
    'src/main/storage/guard.ts',
    'src/main/storage/scanner.ts',
    'src/main/storage/self-clean.ts',
    'src/main/team-governance.ts',
    'src/shared/management.ts',
    'src/shared/roles.ts',
    'src/shared/storage-governance.ts',
  ]
  for (const relFile of seat01OwnedFiles) {
    const src = fs.readFileSync(path.join(root, relFile), 'utf8')
    const matches = src.match(/\breadStore\s*\(/g)
    assert.equal(matches, null, `Found remaining mutable readStore() call in ${relFile}`)
  }

  const parityProbe = `
const assert = require('node:assert/strict');
const mod = require(${JSON.stringify(helperBundleCjs)});
const combined = new Set([...mod.USER_ONLY_APIS, ...mod.HUMAN_ONLY_APIS]);

for (const cmd of mod.COMMANDS) {
  if (
    cmd.name.startsWith('ui.') ||
    cmd.name === 'storage.approve' ||
    cmd.name === 'auth.agent-token' ||
    cmd.name === 'question.answer'
  ) {
    assert.equal(mod.OPERATOR_ONLY_APIS.has(cmd.name), true, 'OPERATOR_ONLY_APIS missing ' + cmd.name);
    assert.equal(mod.isOperatorOnlyCommand(cmd.name), true, 'isOperatorOnlyCommand false for ' + cmd.name);
    assert.equal(combined.has(cmd.name), true, 'USER_ONLY_APIS + HUMAN_ONLY_APIS missing ' + cmd.name);
  }
}

for (const name of [...mod.OPERATOR_ONLY_APIS, ...mod.USER_ONLY_APIS, ...mod.HUMAN_ONLY_APIS]) {
  assert.equal(
    mod.COMMAND_BY_NAME.has(name) || Object.hasOwn(mod.RETIRED_APIS, name),
    true,
    'Stale unknown command in authorization policy set: ' + name,
  );
}
console.log('TEST7_AUTHZ_PARITY_OK');
`
  const t7Out = await runFile(process.execPath, ['-e', parityProbe], { env: f.env, timeout: 10000 })
  assert.match(t7Out.stdout, /TEST7_AUTHZ_PARITY_OK/)
  pass('Test 7 (R2-PRF-01 & R2-CLEAN-01): 0 remaining readStore() calls across all 23 Seat 01 files & authorization policy tables match COMMANDS')

  console.log(`\nALL ${checks.length} SEAT-01 ROUND-2 AUTHZ & GOVERNANCE CHECKS PASSED`)
} finally {
  await f.close()
  fs.rmSync(tempBoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
