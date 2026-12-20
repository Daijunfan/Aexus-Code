// Round 4 Seat 01 regression suite: Governor Authorization & workspaceContext Boundary Fix (R4-SEC-01).
// Runs in an isolated temporary AEXUS_BOT_HOME and fake HOME with deterministic fixtures (0 paid model calls, 0 visible windows).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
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

const tempBoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r4-01-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempBoot, 'node_modules'), 'dir')

const isolatedHome = path.join(tempBoot, 'isolated-home')
fs.mkdirSync(path.join(isolatedHome, '.ssh'), { recursive: true })
fs.writeFileSync(path.join(isolatedHome, '.ssh', 'id_ed25519'), 'FAKE_SSH_PRIVATE_KEY_DO_NOT_LEAK\n', { mode: 0o600 })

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

const deny = async (cmd, args = {}, token = null, pattern = /Forbidden|Only the user|Host content authorization|Internal field|Use card\.management-role/i) => {
  const res = await f.request(token, cmd, args)
  assert.equal(res.ok, false, `${cmd} unexpectedly succeeded with ${JSON.stringify(args)}`)
  if (pattern) assert.match(String(res.error), pattern, `Unexpected error for ${cmd}: ${res.error}`)
  return String(res.error)
}

try {
  const appHome = f.env.AEXUS_BOT_HOME
  const sharedDir = f.env.AEXUS_BOT_SHARED_DIR
  fs.mkdirSync(path.join(appHome, 'cloud-hosts'), { recursive: true })
  fs.writeFileSync(path.join(appHome, 'cloud-hosts', 'credential.key'), Buffer.alloc(32, 0x5a), { mode: 0o600 })
  fs.mkdirSync(sharedDir, { recursive: true })
  fs.writeFileSync(path.join(sharedDir, 'shared-secret.txt'), 'SHARED_SECRET_DATA')

  const secretary = await f.create('R4S01 Secretary', 'secretary')
  const governor = await f.create('R4S01 Governor', 'governor')
  const peerGov = await f.create('R4S01 PeerGovernor', 'governor')
  const manager = await f.create('R4S01 Manager', 'manager')
  const emp = await f.create('R4S01 Employee', 'employee')

  fs.writeFileSync(path.join(emp.cwd, 'emp-secret.txt'), 'EMPLOYEE_PRIVATE_WORKSPACE_SECRET')
  fs.writeFileSync(path.join(peerGov.cwd, 'peer-secret.txt'), 'PEER_GOVERNOR_WORKSPACE_SECRET')
  fs.writeFileSync(path.join(secretary.cwd, 'sec-secret.txt'), 'SECRETARY_WORKSPACE_SECRET')

  const secTok = await f.token(secretary.id)
  const govTok = await f.token(governor.id)
  const peerGovTok = await f.token(peerGov.id)
  const mgrTok = await f.token(manager.id)
  const empTok = await f.token(emp.id)

  // =========================================================================
  // 1. R4-SEC-01: Governor workspace.* & assets.* isolation (blocks APP_HOME,
  //    credential.key, ~/.ssh/*, --shared, and other employees' workspaces)
  // =========================================================================
  // Cannot read APP_HOME/control.token, cloud-hosts/credential.key, or ~/.ssh/id_ed25519 via workspace.*
  await deny('workspace.read', { workspace: appHome, path: 'control.token' }, govTok, /Forbidden: workspace\.read/)
  await deny('workspace.read', { workspace: appHome, path: 'cloud-hosts/credential.key' }, govTok, /Forbidden: workspace\.read/)
  await deny(
    'workspace.read',
    { workspace: path.join(appHome, 'cloud-hosts'), path: 'credential.key' },
    govTok,
    /Forbidden: workspace\.read/,
  )
  await deny(
    'workspace.read',
    { workspace: path.join(isolatedHome, '.ssh'), path: 'id_ed25519' },
    govTok,
    /Forbidden: workspace\.read/,
  )
  await deny('workspace.list', { workspace: appHome }, govTok, /Forbidden: workspace\.list/)
  await deny(
    'workspace.write',
    { workspace: appHome, path: 'pwned.txt', content: 'evil', create: true },
    govTok,
    /Forbidden: workspace\.write/,
  )
  await deny('workspace.mkdir', { workspace: appHome, path: 'evil-dir' }, govTok, /Forbidden: workspace\.mkdir/)
  await deny('workspace.move', { workspace: appHome, path: 'control.token', to: 'leaked.token' }, govTok, /Forbidden: workspace\.move/)
  await deny('workspace.trash', { workspace: appHome, path: 'control.token' }, govTok, /Forbidden: workspace\.trash/)
  await deny('workspace.restore', { workspace: appHome, id: 'trash-1' }, govTok, /Forbidden: workspace\.restore/)
  await deny('workspace.image', { workspace: appHome, path: 'control.token' }, govTok, /Forbidden: workspace\.image/)
  await deny('workspace.docs', { workspace: appHome }, govTok, /Forbidden: workspace\.docs/)
  assert.equal(fs.existsSync(path.join(appHome, 'pwned.txt')), false)

  // Cannot access --shared workspace
  await deny('workspace.read', { shared: true, path: 'shared-secret.txt' }, govTok, /Forbidden: workspace\.read/)
  await deny('workspace.list', { shared: true }, govTok, /Forbidden: workspace\.list/)
  await deny('workspace.write', { shared: true, path: 'gov-write.txt', content: 'no', create: true }, govTok, /Forbidden: workspace\.write/)
  await deny('workspace.read', { employee: governor.id, shared: true, path: 'shared-secret.txt' }, govTok, /Forbidden: workspace\.read/)

  // Cannot access other employees', peer Governors', or Secretary's workspaces
  for (const [target, secretFile] of [
    [emp, 'emp-secret.txt'],
    [peerGov, 'peer-secret.txt'],
    [secretary, 'sec-secret.txt'],
  ]) {
    await deny('workspace.read', { employee: target.id, path: secretFile }, govTok, /Forbidden: workspace\.read/)
    await deny('workspace.list', { employee: target.id }, govTok, /Forbidden: workspace\.list/)
    await deny(
      'workspace.write',
      { employee: target.id, path: 'tamper.txt', content: 'nope', create: true },
      govTok,
      /Forbidden: workspace\.write/,
    )
    await deny('workspace.docs', { employee: target.id }, govTok, /Forbidden: workspace\.docs/)
  }

  // Cannot access assets.*
  await deny('assets.browse', {}, govTok)
  await deny('assets.search', { query: 'secret' }, govTok)
  await deny('assets.file', { id: `employee:${emp.id}`, path: 'emp-secret.txt', operation: 'read' }, govTok)
  await deny('assets.tree', {}, govTok)

  // CAN still read, write, list, mkdir, trash, restore, and docs in its OWN workspace!
  await rpc('workspace.mkdir', { employee: governor.id, path: 'notes' }, govTok)
  await rpc(
    'workspace.write',
    { employee: governor.id, path: 'notes/own.txt', content: 'governor-own-note', create: true },
    govTok,
  )
  const ownRead = await rpc('workspace.read', { employee: governor.id, path: 'notes/own.txt' }, govTok)
  assert.equal(ownRead.content, 'governor-own-note')
  const ownList = await rpc('workspace.list', { employee: governor.id, path: 'notes' }, govTok)
  assert.ok(ownList.entries.some((e) => e.name === 'own.txt'))
  const trashed = await rpc('workspace.trash', { employee: governor.id, path: 'notes/own.txt' }, govTok)
  await rpc('workspace.restore', { employee: governor.id, id: trashed.trashId ?? trashed.id }, govTok)
  assert.equal(
    (await rpc('workspace.read', { employee: governor.id, path: 'notes/own.txt' }, govTok)).content,
    'governor-own-note',
  )
  await rpc('workspace.docs', { employee: governor.id }, govTok)
  pass('Test 1: Governor blocked from APP_HOME, credential.key, ~/.ssh/*, --shared, other workspaces & assets.*, while retaining own workspace.* access')

  // =========================================================================
  // 2. R4-SEC-01: Schedule boundaries (Governor can schedule self/employee/manager,
  //    CANNOT schedule peer Governor or Secretary)
  // =========================================================================
  const selfJob = await rpc(
    'schedule.create',
    {
      spec: {
        name: 'Gov Self Schedule',
        action: { type: 'agent', employeeId: governor.id, prompt: 'Self check' },
        afterSeconds: 3600,
        enabled: false,
      },
    },
    govTok,
  )
  const empJob = await rpc(
    'schedule.create',
    {
      spec: {
        name: 'Gov Employee Schedule',
        action: { type: 'agent', employeeId: emp.id, prompt: 'Employee check' },
        afterSeconds: 3600,
        enabled: false,
      },
    },
    govTok,
  )
  const mgrJob = await rpc(
    'schedule.create',
    {
      spec: {
        name: 'Gov Manager Schedule',
        action: { type: 'agent', employeeId: manager.id, prompt: 'Manager check' },
        afterSeconds: 3600,
        enabled: false,
      },
    },
    govTok,
  )

  // Peer Governor & Secretary scheduling MUST be denied
  await deny(
    'schedule.create',
    {
      spec: {
        name: 'Illegal Peer Gov Schedule',
        action: { type: 'agent', employeeId: peerGov.id, prompt: 'Not allowed' },
        afterSeconds: 3600,
        enabled: false,
      },
    },
    govTok,
    /Forbidden: schedule\.create/,
  )
  await deny(
    'schedule.create',
    {
      spec: {
        name: 'Illegal Secretary Schedule',
        action: { type: 'agent', employeeId: secretary.id, prompt: 'Not allowed' },
        afterSeconds: 3600,
        enabled: false,
      },
    },
    govTok,
    /Forbidden: schedule\.create/,
  )

  // Operator creates a schedule on peerGov; governor cannot update/run/delete it
  const peerOwnedJob = await rpc('schedule.create', {
    spec: {
      name: 'Operator PeerGov Schedule',
      action: { type: 'agent', employeeId: peerGov.id, prompt: 'Operator scheduled' },
      afterSeconds: 3600,
      enabled: false,
    },
  })
  await deny('schedule.delete', { id: peerOwnedJob.id }, govTok, /Forbidden/)
  await deny('schedule.run', { id: peerOwnedJob.id }, govTok, /Forbidden/)
  await deny(
    'schedule.update',
    {
      id: empJob.id,
      patch: {
        name: 'Retargeted to PeerGov',
        action: { type: 'agent', employeeId: peerGov.id, prompt: 'Retarget' },
        afterSeconds: 3600,
        enabled: false,
      },
    },
    govTok,
    /Forbidden/,
  )

  await rpc('schedule.delete', { ids: [selfJob.id, empJob.id, mgrJob.id] }, govTok)
  await rpc('schedule.delete', { id: peerOwnedJob.id })
  pass('Test 2: Governor can schedule self, employee, and manager, and is denied scheduling or mutating schedules on peer Governor and Secretary')

  // =========================================================================
  // 3. R4-SEC-01: Privileged 'operator' & 'host.read' commands denied to Governor
  // =========================================================================
  const cloudHostDir = path.join(tempBoot, 'cloud-host-root')
  fs.mkdirSync(cloudHostDir, { recursive: true })
  const host = await rpc('host.create', {
    name: 'R4S01 Cloud Host',
    host: '127.0.0.1',
    os: process.platform === 'darwin' ? 'macos' : 'linux',
    defaultDirectory: cloudHostDir,
    password: 'super-secret-ssh-password',
  })

  await deny(
    'transfer.start',
    {
      from: { employee: emp.id, path: 'emp-secret.txt' },
      to: { employee: governor.id, path: 'stolen.txt' },
    },
    govTok,
    /Forbidden: transfer\.start/,
  )
  assert.equal(fs.existsSync(path.join(governor.cwd, 'stolen.txt')), false)

  await deny('terminal.open', { employee: governor.id }, govTok, /Forbidden: terminal\.open/)
  await deny('terminal.open', { employee: emp.id }, govTok, /Forbidden: terminal\.open/)
  await deny('terminal.list', {}, govTok, /Forbidden: terminal\.list/)
  await deny('approval.list', { id: emp.id }, govTok, /Forbidden: approval\.list/)
  await deny('approval.respond', { id: emp.id, requestId: 'req-1', decision: 'allow' }, govTok, /Forbidden: approval\.respond/)
  await deny('config.permission', { id: emp.id, mode: 'bypassPermissions' }, govTok, /Forbidden: config\.permission/)
  await deny('config.remote-admin', { id: emp.id, enabled: true }, govTok, /Forbidden: config\.remote-admin/)
  await deny('session.export', { id: emp.id }, govTok, /Forbidden: session\.export/)
  await deny('direct.clear', { employee: emp.id, scope: 'all' }, govTok, /Forbidden: direct\.clear/)
  await deny('notion.fetch', { pageId: '12345678-aaaa-bbbb-cccc-1234567890ab' }, govTok, /Forbidden: notion\.fetch/)
  await deny('worker.terminal', { id: 'w_none', operation: 'list' }, govTok, /Forbidden: worker\.terminal/)
  await deny('worker.upload-begin', { id: 'w_none', path: 'a.txt', bytes: 1 }, govTok, /Forbidden: worker\.upload-begin/)
  await deny('host.credentials', { id: host.id }, govTok, /Host content authorization required|Forbidden/)

  // Slash command '/permissions' via delegated session.send must also fail closed for Governor
  await deny(
    'session.send',
    { employee: emp.id, text: '/permissions bypassPermissions' },
    govTok,
    /Forbidden: config\.permission/,
  )
  pass('Test 3: Governor denied transfer.start, terminal.*, approval.*, config.permission (and /permissions), config.remote-admin, session.export, direct.clear, notion.fetch, worker.*, and unauthorized host.credentials')

  // =========================================================================
  // 4. Preserved Governor cross-team organizational rights
  // =========================================================================
  const who = await rpc('auth.whoami', {}, govTok)
  assert.equal(who.managementRole, 'governor')
  assert.equal(who.globalManager, true)
  assert.equal(who.appAdministrator, false)

  // Cross-role messaging (peer Governor, Manager, Employee) works; Secretary denied
  for (const target of [peerGov, manager, emp]) {
    await rpc('session.send', { employee: target.id, text: 'Status check from Governor' }, govTok)
    await f.until(async () => !(await f.status(target.id)).busy, 'reply ' + target.id)
    assert.match((await rpc('session.transcript', { employee: target.id }, govTok)).text, /VISIBLE_REPLY/)
  }
  await deny('session.send', { employee: secretary.id, text: 'Upward send' }, govTok)
  await deny('session.send', { employee: governor.id, text: 'Manager upward send' }, mgrTok)
  await deny('session.send', { employee: manager.id, text: 'Employee upward send' }, empTok)

  // Governor can hire manager & employee, promote/demote employee<->manager, update profile, clone (downgraded to employee), bind/unbind, and remove manager/employee
  const hiredMgr = await rpc(
    'card.create',
    { title: 'GovHiredMgr', managementRole: 'manager', engine: 'codex', model: 'gpt-6-luna', effort: 'low' },
    govTok,
  )
  await f.ready(hiredMgr.id)
  assert.equal(hiredMgr.managementRole, 'manager')

  await rpc('card.management-role', { id: emp.id, role: 'manager' }, govTok)
  assert.equal((await rpc('card.profile', { id: emp.id }, govTok)).employee.managementRole, 'manager')
  await rpc('card.management-role', { id: emp.id, role: 'employee' }, govTok)
  assert.equal((await rpc('card.profile', { id: emp.id }, govTok)).employee.managementRole, 'employee')

  await rpc('card.update', { id: emp.id, patch: { profession: 'Updated by Governor' } }, govTok)
  assert.equal((await rpc('card.profile', { id: emp.id }, govTok)).employee.role, 'Updated by Governor')

  // Lifecycle red lines preserved
  await deny('card.create', { title: 'IllegalGov', managementRole: 'governor', engine: 'codex' }, govTok)
  await deny('card.create', { title: 'IllegalSec', managementRole: 'secretary', engine: 'codex' }, govTok)
  await deny('session.new', { title: 'IllegalGov2', managementRole: 'governor', engine: 'codex' }, govTok)
  await deny('card.management-role', { id: emp.id, role: 'governor' }, govTok)
  await deny('card.management-role', { id: peerGov.id, role: 'manager' }, govTok)
  await deny('card.management-role', { id: governor.id, role: 'manager' }, govTok)
  await deny('card.update', { id: secretary.id, patch: { profession: 'No' } }, govTok)
  await deny('card.update', { id: emp.id, patch: { managementRole: 'governor' } }, govTok)
  await deny('card.remove', { id: peerGov.id }, govTok)
  await deny('card.remove', { id: governor.id }, govTok)
  await deny('card.remove', { id: secretary.id }, govTok)
  await deny('card.clone', { id: secretary.id, title: 'CloneSecDenied' }, govTok)

  const clonedFromPeer = await rpc('card.clone', { id: peerGov.id, title: 'GovClonedWorker' }, govTok)
  assert.equal(clonedFromPeer.managementRole, 'employee')
  assert.equal((await rpc('auth.whoami', {}, await f.token(clonedFromPeer.id))).globalManager, false)

  await rpc('management.bind', { manager: governor.id, employee: emp.id }, govTok)
  const topo = await rpc('management.topology', {}, govTok)
  assert.ok(topo.edges.some((e) => e.managerId === governor.id && e.employeeId === emp.id))
  await rpc('management.unbind', { manager: governor.id, employee: emp.id }, govTok)

  await rpc('card.remove', { ids: [hiredMgr.id, clonedFromPeer.id] }, govTok)

  // Demotion revokes delegated schedule & global rights
  const revocableJob = await rpc(
    'schedule.create',
    {
      spec: {
        name: 'Revocable Manager Schedule',
        action: { type: 'agent', employeeId: manager.id, prompt: 'Check manager' },
        rule: { kind: 'interval', everySeconds: 3600 },
      },
    },
    govTok,
  )
  await rpc('card.management-role', { id: governor.id, role: 'manager' }, secTok)
  await deny('session.send', { employee: manager.id, text: 'No stale global rights' }, govTok)
  assert.equal((await rpc('schedule.get', { id: revocableJob.id })).disabledReason, 'authorization_revoked')
  await rpc('card.management-role', { id: governor.id, role: 'governor' }, secTok)
  await rpc('schedule.delete', { id: revocableJob.id })
  assert.equal(peerGovTok.length > 0, true)
  pass('Test 4: All legitimate Governor organizational, cross-role messaging, cloning, binding, and revocation invariants preserved')

  // =========================================================================
  // 5. Direct unit verification of workspaceContext & authorize
  // =========================================================================
  const helperEntryTs = path.join(tempBoot, 'seat-r4-01-unit-entry.ts')
  const helperBundleCjs = path.join(tempBoot, 'seat-r4-01-unit.cjs')
  const legitExternalWs = path.join(tempBoot, 'external-work-dir')
  const grantedPluginWs = path.join(tempBoot, 'granted-plugin-ws')
  fs.mkdirSync(legitExternalWs, { recursive: true })
  fs.mkdirSync(grantedPluginWs, { recursive: true })

  const samplePluginId = 'fixture-plugin'
  fs.writeFileSync(
    helperEntryTs,
    `
export { workspaceContext } from ${JSON.stringify(path.join(root, 'src/main/domains/shared-helpers.ts'))};
export { authorize, withCaller, operatorContext } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))};
export { pluginAccess } from ${JSON.stringify(path.join(root, 'src/main/plugins/access.ts'))};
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

  const unitProbe = `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const mod = require(${JSON.stringify(helperBundleCjs)});

const appHome = ${JSON.stringify(appHome)};
const legitWs = ${JSON.stringify(legitExternalWs)};
const grantedWs = ${JSON.stringify(grantedPluginWs)};
const pluginId = ${JSON.stringify(samplePluginId)};

const govCtx = { principal: { kind: 'agent', employeeId: ${JSON.stringify(governor.id)} }, requestId: 'u-gov' };
const mgrCtx = { principal: { kind: 'agent', employeeId: ${JSON.stringify(manager.id)} }, requestId: 'u-mgr' };
const empCtx = { principal: { kind: 'agent', employeeId: ${JSON.stringify(emp.id)} }, requestId: 'u-emp' };
const secCtx = { principal: { kind: 'agent', employeeId: ${JSON.stringify(secretary.id)} }, requestId: 'u-sec' };

(async () => {
  // Non-administrators (Governor, Manager, Employee) cannot call workspaceContext({ workspace })
  for (const ctx of [govCtx, mgrCtx, empCtx]) {
    mod.withCaller(ctx, () => {
      assert.throws(
        () => mod.workspaceContext({ workspace: appHome }),
        /Forbidden: --workspace requires user or Secretary/,
      );
      assert.throws(
        () => mod.workspaceContext({ workspace: legitWs }),
        /Forbidden: --workspace requires user or Secretary/,
      );
      assert.throws(
        () => mod.workspaceContext({ workspace: legitWs, id: pluginId }),
        /Forbidden: --workspace requires user or Secretary/,
      );
    });
  }

  // Even for Operator and Secretary, non-plugin workspaceContext({ workspace: APP_HOME }) MUST NOT bypass APP_HOME exclusion!
  for (const ctx of [mod.operatorContext(), secCtx]) {
    mod.withCaller(ctx, () => {
      assert.throws(
        () => mod.workspaceContext({ workspace: appHome }),
        /应用数据目录以外/,
      );
      const okCtx = mod.workspaceContext({ workspace: legitWs });
      assert.equal(okCtx.root, fs.realpathSync(legitWs));
    });
  }

  // When an explicit plugin content grant (revision > 0) exists on grantedWs, workspaceContext({ workspace: grantedWs, id: pluginId }) is permitted
  await mod.withCaller(secCtx, () =>
    mod.pluginAccess(
      pluginId,
      grantedWs,
      [{ id: 'page:1', title: 'Page 1', kind: 'page', capabilities: ['read'] }],
      {
        resourceIds: ['page:1'],
        employees: [{ employeeId: ${JSON.stringify(governor.id)}, read: true, write: false, create: false }],
        expectedRevision: 0,
      },
    ),
  );
  mod.withCaller(govCtx, () => {
    const grantedCtx = mod.workspaceContext({ workspace: grantedWs, id: pluginId });
    assert.equal(grantedCtx.root, fs.realpathSync(grantedWs));
    // Still blocked without plugin id or on APP_HOME!
    assert.throws(
      () => mod.workspaceContext({ workspace: grantedWs }),
      /Forbidden: --workspace requires user or Secretary/,
    );
    assert.throws(
      () => mod.workspaceContext({ workspace: appHome, id: pluginId }),
      /Forbidden: --workspace requires user or Secretary/,
    );

    // Direct authorize checks under Governor
    assert.throws(() => mod.authorize('host.get', { id: ${JSON.stringify(host.id)} }), /Host content authorization required|Forbidden/);
    assert.throws(() => mod.authorize('host.credentials', { id: ${JSON.stringify(host.id)} }), /Host content authorization required|Forbidden/);
    assert.throws(() => mod.authorize('workspace.read', { workspace: appHome, path: 'control.token' }), /Forbidden: workspace\\.read/);
    assert.throws(() => mod.authorize('transfer.start', { from: {}, to: {} }), /Forbidden: transfer\\.start/);
    assert.throws(() => mod.authorize('notion.fetch', { pageId: 'x' }), /Forbidden: notion\\.fetch/);
    mod.authorize('workspace.read', { employee: ${JSON.stringify(governor.id)}, path: 'notes/own.txt' });
  });

  console.log('SEAT_R4_01_UNIT_OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`
  const unitOut = await runFile(process.execPath, ['-e', unitProbe], {
    env: { ...f.env, HOME: isolatedHome, USERPROFILE: isolatedHome },
    timeout: 15000,
  })
  assert.match(unitOut.stdout, /SEAT_R4_01_UNIT_OK/)
  pass('Test 5: Direct workspaceContext & authorize unit checks enforce --workspace admin/plugin-grant guard and APP_HOME exclusion')

  console.log(`\nALL ${checks.length} SEAT-01 ROUND-4 GOVERNOR AUTHZ & WORKSPACE_CONTEXT CHECKS PASSED`)
} finally {
  await f.close()
  fs.rmSync(tempBoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
