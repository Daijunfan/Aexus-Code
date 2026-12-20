// Round 6 Seat 01 isolated regression suite:
// Reserved Container Subdirectory Containment & pluginWorkspace Pre-Auth Guard (R6-SEC-01, R6-SEC-03).
// Runs in a strictly isolated temporary AEXUS_BOT_HOME and fake HOME with deterministic fixtures (0 paid model calls, 0 visible windows).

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
  console.log(`PASS [${checks.length}] ${label}`)
}

function makeFixturePluginPackage(dir, { id, version = '1.0.0' }) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'aexus-bot.plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: `Plugin ${id}`,
      version,
      description: `Seat 01 Round 6 test plugin ${id}`,
      runtime: 'runtime.cjs',
      renderer: 'index.html',
      cli: 'cli.cjs',
      documentation: 'API.md',
      schema: 'schema.json',
    }),
  )
  fs.writeFileSync(
    path.join(dir, 'schema.json'),
    JSON.stringify({
      schemaVersion: 1,
      pluginId: id,
      version,
      commands: [
        { method: 'note.ping', description: 'Ping plugin workspace', agentAccess: 'workspace', mutates: false },
      ],
    }),
  )
  fs.writeFileSync(
    path.join(dir, 'API.md'),
    `---\nschema: aexus-bot.cli/v1\nplugin: ${id}\n---\n` +
      ['Purpose', 'Workspace', 'Quick start', 'Commands', 'Files', 'Errors', 'Compatibility']
        .map((h) => `## ${h}\n\nSeat 01 R6 fixture.\n`)
        .join('\n'),
  )
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head></head><body>Seat 01 R6</body></html>')
  fs.writeFileSync(path.join(dir, 'cli.cjs'), 'process.exit(0)\n')
  fs.writeFileSync(
    path.join(dir, 'runtime.cjs'),
    `
      exports.createPlugin = ({ workspace, workspaceBase }) => ({
        resources: async () => [{ id: 'doc:1', title: 'Doc 1', kind: 'page', capabilities: ['read', 'write'] }],
        requestScoped: async (req) => ({
          jsonrpc: '2.0',
          id: req.id,
          result: { scoped: true, workspace, workspaceBase },
        }),
        request: async (req) => ({
          jsonrpc: '2.0',
          id: req.id,
          result: { admin: true, workspace, workspaceBase },
        }),
      });
    `,
  )
}

const tempBoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r6-01-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempBoot, 'node_modules'), 'dir')

const isolatedHome = path.join(tempBoot, 'isolated-home')
const customAppHome = path.join(tempBoot, 'app-home')
const appWorkspacesRoot = path.join(customAppHome, 'workspaces')

for (const dir of [
  path.join(isolatedHome, '.ssh'),
  path.join(isolatedHome, 'Downloads', 'legit-external-ws'),
  path.join(isolatedHome, 'Downloads', 'granted-plugin-ws'),
  customAppHome,
  appWorkspacesRoot,
]) {
  fs.mkdirSync(dir, { recursive: true })
}
fs.writeFileSync(path.join(isolatedHome, '.ssh', 'id_ed25519'), 'FAKE_SSH_KEY_R6_S01_NEVER_LEAK\n', { mode: 0o600 })

const legitExternalWs = path.join(isolatedHome, 'Downloads', 'legit-external-ws')
const grantedPluginWs = path.join(isolatedHome, 'Downloads', 'granted-plugin-ws')
const symlinkToLegit = path.join(tempBoot, 'symlink-to-legit')
const symlinkToGranted = path.join(tempBoot, 'symlink-to-granted')
const danglingSymlink = path.join(tempBoot, 'dangling-symlink')
fs.symlinkSync(legitExternalWs, symlinkToLegit, 'dir')
fs.symlinkSync(grantedPluginWs, symlinkToGranted, 'dir')
fs.symlinkSync(path.join(tempBoot, 'missing-symlink-target-999'), danglingSymlink, 'dir')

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

const f = await fixtureCore(
  {
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    AEXUS_BOT_HOME: customAppHome,
    AEXUS_BOT_WORKSPACES: appWorkspacesRoot,
  },
  tempDaemonEntry,
)

const rpc = async (cmd, args = {}, token = null) => {
  const res = await f.request(token, cmd, args)
  assert.ok(res.ok, `${cmd} failed: ${res.error}`)
  return res.data
}

const deny = async (cmd, args = {}, token = null, pattern = /Forbidden/i) => {
  const res = await f.request(token, cmd, args)
  assert.equal(res.ok, false, `${cmd} unexpectedly succeeded with ${JSON.stringify(args)}`)
  if (pattern) assert.match(String(res.error), pattern, `Unexpected error for ${cmd}: ${res.error}`)
  return String(res.error)
}

try {
  const appHome = f.env.AEXUS_BOT_HOME
  const wsRoot = fs.realpathSync(
    (() => {
      fs.mkdirSync(f.env.AEXUS_BOT_EMPLOYEE_WORKSPACES, { recursive: true })
      return f.env.AEXUS_BOT_EMPLOYEE_WORKSPACES
    })(),
  )

  const secretary = await f.create('R6S01 Secretary', 'secretary')
  const governor = await f.create('R6S01 Governor', 'governor')
  const manager = await f.create('R6S01 Manager', 'manager')
  const emp = await f.create('R6S01 Employee', 'employee')

  const secTok = await f.token(secretary.id)
  const govTok = await f.token(governor.id)
  const mgrTok = await f.token(manager.id)
  const empTok = await f.token(emp.id)

  // =========================================================================
  // 1. R6-SEC-01 (Part A): Manager & Governor (and Admin) blocked from binding
  //    or creating employee cwd inside any RESERVED_WORKSPACE_CONTAINERS
  //    (`groups`, `bot-channels`, `channels`, `employees`, `shared`, `backups`, `tmp`)
  // =========================================================================
  const reservedContainers = ['groups', 'bot-channels', 'channels', 'employees', 'shared', 'backups', 'tmp']

  // Seed one existing directory in each container and also test non-existent subpaths
  for (const bucket of reservedContainers) {
    const existingSub = path.join(wsRoot, bucket, 'seeded-existing')
    fs.mkdirSync(existingSub, { recursive: true })
    fs.writeFileSync(path.join(existingSub, 'protected.txt'), `PROTECTED_${bucket}`)
  }

  // Symlink inside wsRoot pointing into groups/seeded-existing must ALSO be rejected!
  const symlinkIntoGroups = path.join(wsRoot, 'alias-into-groups')
  fs.symlinkSync(path.join(wsRoot, 'groups', 'seeded-existing'), symlinkIntoGroups, 'dir')

  const sessionsBeforeReserved = (await rpc('session.list')).sessions.length

  for (const [callerLabel, tok] of [
    ['Manager', mgrTok],
    ['Governor', govTok],
  ]) {
    for (const bucket of reservedContainers) {
      const relExisting = `${bucket}/seeded-existing`
      const absExisting = path.join(wsRoot, bucket, 'seeded-existing')
      const relNew = `${bucket}/uncreated-${callerLabel.toLowerCase()}-sub`
      const absNew = path.join(wsRoot, relNew)
      const absContainerRoot = path.join(wsRoot, bucket)

      // 1a. card.create bind to existing reserved subdir (relative & absolute)
      await deny(
        'card.create',
        { title: `EvilBindRel-${callerLabel}-${bucket}`, engine: 'codex', directoryMode: 'bind', cwd: relExisting },
        tok,
        /Forbidden/i,
      )
      await deny(
        'card.create',
        { title: `EvilBindAbs-${callerLabel}-${bucket}`, engine: 'codex', directoryMode: 'bind', cwd: absExisting },
        tok,
        /Forbidden/i,
      )

      // 1b. card.create targeting uncreated subdir inside reserved container (must NOT mkdir on disk!)
      await deny(
        'card.create',
        { title: `EvilNew-${callerLabel}-${bucket}`, engine: 'codex', cwd: relNew },
        tok,
        /Forbidden/i,
      )
      assert.equal(fs.existsSync(absNew), false, `Must not create directory ${absNew} on disk`)

      // 1c. card.create targeting exact container root (via cwd or folderName)
      await deny(
        'card.create',
        { title: `EvilRoot-${callerLabel}-${bucket}`, engine: 'codex', directoryMode: 'bind', cwd: absContainerRoot },
        tok,
        /Forbidden/i,
      )
      await deny(
        'card.create',
        { title: `EvilFolder-${callerLabel}-${bucket}`, engine: 'codex', folderName: bucket },
        tok,
        /Forbidden/i,
      )

      // 1d. session.new (without cardId) targeting existing or new reserved subdir
      await deny(
        'session.new',
        { title: `EvilSessRel-${callerLabel}-${bucket}`, engine: 'codex', cwd: relExisting },
        tok,
        /Forbidden/i,
      )
      await deny(
        'session.new',
        { title: `EvilSessNew-${callerLabel}-${bucket}`, engine: 'codex', cwd: absNew },
        tok,
        /Forbidden/i,
      )
      assert.equal(fs.existsSync(absNew), false, `session.new must not create directory ${absNew} on disk`)
    }

    // Symlink inside wsRoot pointing into groups/seeded-existing
    await deny(
      'card.create',
      { title: `EvilSymlinkIntoGroups-${callerLabel}`, engine: 'codex', directoryMode: 'bind', cwd: symlinkIntoGroups },
      tok,
      /Forbidden/i,
    )
    await deny(
      'session.new',
      { title: `EvilSessSymlinkIntoGroups-${callerLabel}`, engine: 'codex', cwd: symlinkIntoGroups },
      tok,
      /Forbidden/i,
    )
  }

  // Even Secretary / Operator cannot bind an employee inside reserved containers
  for (const bucket of ['groups', 'bot-channels', 'channels', 'shared']) {
    await deny(
      'card.create',
      {
        title: `SecReserved-${bucket}`,
        engine: 'codex',
        directoryMode: 'bind',
        cwd: path.join(wsRoot, bucket, 'seeded-existing'),
      },
      secTok,
      /Forbidden/i,
    )
  }

  fs.rmSync(symlinkIntoGroups, { force: true })

  const sessionsAfterReserved = (await rpc('session.list')).sessions.length
  assert.equal(sessionsAfterReserved, sessionsBeforeReserved, 'Zero cards may be created by rejected reserved-container attempts')
  pass('Test 1 (R6-SEC-01): Manager, Governor & Admin card.create / session.new reject all RESERVED_WORKSPACE_CONTAINERS roots, subdirectories, and symlinks without modifying disk or creating cards')

  // =========================================================================
  // 2. R6-SEC-01 (Part B): Collision & nesting checks against Group, Bot-Channel,
  //    and News-Channel local `storage.directory` (equal, child, and parent)
  // =========================================================================
  // Create custom storage roots both inside wsRoot (outside reserved buckets!) and outside wsRoot
  const inRootGroupParent = path.join(wsRoot, 'custom-collab-parent')
  const inRootGroupDir = path.join(inRootGroupParent, 'alpha-group-room')
  const inRootGroupChild = path.join(inRootGroupDir, 'nested-child')

  const extBotParent = path.join(tempBoot, 'ext-bot-parent')
  const extBotChannelDir = path.join(extBotParent, 'ops-bot-channel')
  const extBotChild = path.join(extBotChannelDir, 'nested-bot-sub')

  const inRootNewsParent = path.join(wsRoot, 'custom-news-parent')
  const inRootNewsDir = path.join(inRootNewsParent, 'daily-news-vault')
  const inRootNewsChild = path.join(inRootNewsDir, 'nested-news-sub')

  for (const d of [inRootGroupChild, extBotChild, inRootNewsChild]) {
    fs.mkdirSync(d, { recursive: true })
  }

  const createdGroup = await rpc(
    'chat.create',
    {
      name: 'R6 Alpha Group',
      members: [emp.id],
      storage: { mode: 'bind', directory: inRootGroupDir },
    },
    secTok,
  )
  assert.equal(fs.realpathSync(createdGroup.storage.directory), fs.realpathSync(inRootGroupDir))

  const createdBotChan = await rpc(
    'chat.create',
    {
      name: 'R6 Ops Bot Channel',
      kind: 'channel',
      members: [emp.id],
      storage: { mode: 'bind', directory: extBotChannelDir },
    },
    secTok,
  )
  assert.equal(fs.realpathSync(createdBotChan.storage.directory), fs.realpathSync(extBotChannelDir))

  const createdNewsChan = await rpc(
    'channel.create',
    {
      name: 'R6 Daily News Channel',
      engine: { kind: 'external', location: 'local', name: 'R6 News Collector' },
      storage: { mode: 'bind', directory: inRootNewsDir },
    },
    secTok,
  )
  assert.ok(createdNewsChan.id.startsWith('nc_'))

  // Manager/Governor blocked on in-wsRoot Group & News-Channel storage (equal, child, and parent!)
  for (const [label, targetDir] of [
    ['Group exact storage.directory', inRootGroupDir],
    ['Group child subdirectory', inRootGroupChild],
    ['Group parent directory', inRootGroupParent],
    ['News-Channel exact storage.directory', inRootNewsDir],
    ['News-Channel child subdirectory', inRootNewsChild],
    ['News-Channel parent directory', inRootNewsParent],
  ]) {
    await deny(
      'card.create',
      { title: `GovOverlap-${label}`, engine: 'codex', directoryMode: 'bind', cwd: targetDir },
      govTok,
      /Forbidden/i,
    )
    await deny(
      'session.new',
      { title: `MgrSessOverlap-${label}`, engine: 'codex', cwd: targetDir },
      mgrTok,
      /Forbidden/i,
    )
  }

  // Secretary / Operator ALSO blocked on Group, Bot-Channel, and News-Channel storage (equal, child, and parent!)
  for (const [label, targetDir] of [
    ['Group exact', inRootGroupDir],
    ['Group child', inRootGroupChild],
    ['Group parent', inRootGroupParent],
    ['Bot-Channel exact', extBotChannelDir],
    ['Bot-Channel child', extBotChild],
    ['Bot-Channel parent', extBotParent],
    ['News-Channel exact', inRootNewsDir],
    ['News-Channel child', inRootNewsChild],
    ['News-Channel parent', inRootNewsParent],
  ]) {
    await deny(
      'card.create',
      { title: `SecOverlap-${label}`, engine: 'codex', directoryMode: 'bind', cwd: targetDir },
      secTok,
      /Forbidden/i,
    )
  }

  // Verify default auto-generated employee workspaces STILL work cleanly:
  // - Employee named "Groups" auto-generates `<wsRoot>/employee-groups` (outside reserved `groups/`)
  const legitNamedGroups = await rpc(
    'card.create',
    { title: 'Groups', engine: 'codex', model: 'gpt-6-luna', effort: 'low' },
    govTok,
  )
  assert.equal(path.basename(legitNamedGroups.cwd), 'employee-groups')
  assert.equal(path.dirname(fs.realpathSync(legitNamedGroups.cwd)), wsRoot)

  // - Legitimate bound subfolder inside wsRoot (disjoint from reserved containers & entity storage) succeeds
  const legitGovSub = path.join(wsRoot, 'gov-clean-worker-dir')
  fs.mkdirSync(legitGovSub, { recursive: true })
  const legitBoundEmp = await rpc(
    'card.create',
    { title: 'GovCleanBound', engine: 'codex', model: 'gpt-6-luna', effort: 'low', directoryMode: 'bind', cwd: legitGovSub },
    govTok,
  )
  assert.equal(fs.realpathSync(legitBoundEmp.cwd), fs.realpathSync(legitGovSub))
  pass('Test 2 (R6-SEC-01): Group, Bot-Channel & News-Channel storage.directory overlaps (equal, child, parent) are rejected while default & non-overlapping workspaces succeed')

  // =========================================================================
  // 3. R6-SEC-03: plugin.resources & plugin.call pre-auth guard eliminates
  //    filesystem existence & symlink oracle for unauthorized employees
  // =========================================================================
  const pluginId = 'r6-oracle-probe'
  const pluginPkgDir = path.join(tempBoot, 'r6-oracle-probe-pkg')
  makeFixturePluginPackage(pluginPkgDir, { id: pluginId })
  await rpc('plugin.install', { path: pluginPkgDir }, secTok)

  // Grant ONLY Governor access to `grantedPluginWs`; Manager and Employee remain ungranted!
  await rpc(
    'plugin.access',
    {
      id: pluginId,
      workspace: grantedPluginWs,
      resourceIds: ['doc:1'],
      employees: [{ employeeId: governor.id, read: true, write: false, create: false }],
      expectedRevision: 0,
    },
    secTok,
  )

  const nonexistentWs = path.join(tempBoot, 'definitely-does-not-exist-r6-sec03')
  const probeTargets = [
    { label: 'non-existent path', ws: nonexistentWs },
    { label: 'existing external dir', ws: legitExternalWs },
    { label: 'valid symlink to dir', ws: symlinkToLegit },
    { label: 'valid symlink to granted dir', ws: symlinkToGranted },
    { label: 'dangling symlink', ws: danglingSymlink },
    { label: 'protected ~/.ssh', ws: path.join(isolatedHome, '.ssh') },
    { label: 'protected APP_HOME', ws: appHome },
    { label: 'other employee granted dir', ws: grantedPluginWs },
  ]

  const expectedAuthErr = 'Forbidden: --workspace requires user or Secretary'

  for (const [callerLabel, tok] of [
    ['ungranted Employee', empTok],
    ['ungranted Manager', mgrTok],
  ]) {
    for (const probe of probeTargets) {
      const resErr = await deny(
        'plugin.resources',
        { id: pluginId, workspace: probe.ws },
        tok,
        /Forbidden: --workspace requires user or Secretary/,
      )
      assert.equal(
        resErr,
        expectedAuthErr,
        `plugin.resources oracle leak for ${callerLabel} on ${probe.label}: got "${resErr}"`,
      )

      const callErr = await deny(
        'plugin.call',
        { id: pluginId, workspace: probe.ws, method: 'note.ping' },
        tok,
        /Forbidden: --workspace requires user or Secretary/,
      )
      assert.equal(
        callErr,
        expectedAuthErr,
        `plugin.call oracle leak for ${callerLabel} on ${probe.label}: got "${callErr}"`,
      )
    }
  }

  // Even for Governor (who holds a grant ONLY on `grantedPluginWs`), any ungranted path gets the exact same error!
  for (const probe of probeTargets.filter((p) => p.ws !== grantedPluginWs && p.ws !== symlinkToGranted)) {
    const govResErr = await deny(
      'plugin.resources',
      { id: pluginId, workspace: probe.ws },
      govTok,
      /Forbidden: --workspace requires user or Secretary/,
    )
    assert.equal(govResErr, expectedAuthErr, `Governor ungranted plugin.resources oracle leak on ${probe.label}: got "${govResErr}"`)
  }

  // Authorized Governor on `grantedPluginWs` succeeds on both `plugin.resources` and `plugin.call`,
  // while leaf symlink `symlinkToGranted` is rejected post-auth by symlink validation!
  const govResources = await rpc('plugin.resources', { id: pluginId, workspace: grantedPluginWs }, govTok)
  assert.equal(govResources.resources.length, 1)
  assert.equal(govResources.resources[0].id, 'doc:1')

  const govCall = await rpc('plugin.call', { id: pluginId, workspace: grantedPluginWs, method: 'note.ping' }, govTok)
  assert.equal(govCall.scoped, true)

  await deny('plugin.resources', { id: pluginId, workspace: symlinkToGranted }, govTok, /Symlinks are not permitted/i)

  // Default workspace (omitted `workspace`) continues to work cleanly for ungranted employee (empty resources) & Secretary
  const empDefaultRes = await rpc('plugin.resources', { id: pluginId }, empTok)
  assert.deepEqual(empDefaultRes.resources, [])
  const secDefaultRes = await rpc('plugin.resources', { id: pluginId }, secTok)
  assert.equal(secDefaultRes.resources.length, 1)
  pass('Test 3 (R6-SEC-03): Unauthorized plugin.resources & plugin.call reject nonexistent, existing, symlink, dangling, protected, and other-employee workspaces with identical Forbidden error')

  // =========================================================================
  // 4. Direct In-Process Unit Verification:
  //    - `employeeWorkspace()` & `workspaceStatuses()` reserved containers + entity storage overlap
  //    - `fs` syscall spy proving 0 filesystem probes on `args.workspace` in `pluginWorkspace()` for ungranted employee
  // =========================================================================
  const unitEntryTs = path.join(tempBoot, 'seat-r6-01-unit-entry.ts')
  const unitBundleCjs = path.join(tempBoot, 'seat-r6-01-unit.cjs')
  fs.writeFileSync(
    unitEntryTs,
    `
export { pluginWorkspace, workspaceContext } from ${JSON.stringify(path.join(root, 'src/main/domains/shared-helpers.ts'))};
export {
  employeeWorkspace,
  workspaceStatuses,
  isReservedWorkspaceContainerPath,
  localEntityStorageDirectories,
} from ${JSON.stringify(path.join(root, 'src/main/workspaces.ts'))};
export { withCaller } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))};
export { readStoreReadOnly } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))};
`,
  )
  await build({
    entryPoints: [unitEntryTs],
    outfile: unitBundleCjs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const unitScript = `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mod = require(${JSON.stringify(unitBundleCjs)});

(async () => {
  const store = mod.readStoreReadOnly();
  const wsRoot = fs.realpathSync(process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES);

  // 4a. Direct employeeWorkspace() checks for reserved containers & Group/Bot-Channel/News-Channel storage overlaps
  const entityDirs = mod.localEntityStorageDirectories();
  assert.ok(entityDirs.includes(fs.realpathSync(${JSON.stringify(inRootGroupDir)})), 'Group storage must be tracked');
  assert.ok(entityDirs.includes(fs.realpathSync(${JSON.stringify(extBotChannelDir)})), 'Bot-Channel storage must be tracked');
  assert.ok(entityDirs.includes(fs.realpathSync(${JSON.stringify(inRootNewsDir)})), 'News-Channel storage must be tracked');

  const uncreatedReservedLeaf = path.join(wsRoot, 'shared', 'unit-never-created');
  for (const badPath of [
    path.join(wsRoot, 'groups'),
    path.join(wsRoot, 'groups', 'seeded-existing'),
    path.join(wsRoot, 'bot-channels', 'seeded-existing'),
    path.join(wsRoot, 'channels', 'seeded-existing'),
    path.join(wsRoot, 'employees', 'seeded-existing'),
    path.join(wsRoot, 'shared', 'seeded-existing'),
    path.join(wsRoot, 'backups', 'seeded-existing'),
    path.join(wsRoot, 'tmp', 'seeded-existing'),
    uncreatedReservedLeaf,
    ${JSON.stringify(inRootGroupDir)},
    ${JSON.stringify(inRootGroupChild)},
    ${JSON.stringify(inRootGroupParent)},
    ${JSON.stringify(extBotChannelDir)},
    ${JSON.stringify(extBotChild)},
    ${JSON.stringify(extBotParent)},
    ${JSON.stringify(inRootNewsDir)},
    ${JSON.stringify(inRootNewsChild)},
    ${JSON.stringify(inRootNewsParent)},
  ]) {
    assert.throws(
      () => mod.employeeWorkspace(store, badPath, undefined, 'preview'),
      /Forbidden/i,
      'employeeWorkspace(preview) must reject ' + badPath,
    );
    assert.throws(
      () => mod.employeeWorkspace(store, badPath, undefined, true),
      /Forbidden/i,
      'employeeWorkspace(create=true) must reject ' + badPath,
    );
  }
  assert.equal(fs.existsSync(uncreatedReservedLeaf), false, 'employeeWorkspace must reject before mkdirSync');

  // workspaceStatuses() flags tampered card.cwd inside reserved container or overlapping channel storage
  const syntheticStore = {
    ...store,
    sessions: [
      ...store.sessions,
      {
        id: 'tampered_reserved',
        title: 'Tampered Reserved',
        engine: 'codex',
        cwd: path.join(wsRoot, 'groups', 'seeded-existing'),
        createdAt: Date.now(),
      },
      {
        id: 'tampered_news_overlap',
        title: 'Tampered News Overlap',
        engine: 'codex',
        cwd: ${JSON.stringify(inRootNewsChild)},
        createdAt: Date.now(),
      },
    ],
  };
  const statuses = mod.workspaceStatuses(syntheticStore);
  assert.match(String(statuses.find((s) => s.id === 'tampered_reserved')?.workspaceError), /Forbidden/);
  assert.match(String(statuses.find((s) => s.id === 'tampered_news_overlap')?.workspaceError), /Forbidden/);

  // 4b. FS syscall spy: ungranted employee calling pluginWorkspace({ id, workspace }) triggers ZERO fs probes on target path!
  const empCtx = { principal: { kind: 'agent', employeeId: ${JSON.stringify(emp.id)} }, requestId: 'unit-emp-spy' };
  const spyPaths = [
    ${JSON.stringify(nonexistentWs)},
    ${JSON.stringify(symlinkToLegit)},
    ${JSON.stringify(danglingSymlink)},
    ${JSON.stringify(grantedPluginWs)},
  ];
  const touched = [];
  const origExists = fs.existsSync;
  const origLstat = fs.lstatSync;
  const origStat = fs.statSync;
  const origRealpath = fs.realpathSync;
  const matchesSpy = (arg) => {
    const s = String(arg ?? '');
    return spyPaths.some((p) => s === p || s.startsWith(p + path.sep));
  };
  fs.existsSync = (p) => { if (matchesSpy(p)) touched.push(['existsSync', String(p)]); return origExists(p); };
  fs.lstatSync = (p, opts) => { if (matchesSpy(p)) touched.push(['lstatSync', String(p)]); return origLstat(p, opts); };
  fs.statSync = (p, opts) => { if (matchesSpy(p)) touched.push(['statSync', String(p)]); return origStat(p, opts); };
  fs.realpathSync = Object.assign((p, opts) => { if (matchesSpy(p)) touched.push(['realpathSync', String(p)]); return origRealpath(p, opts); }, origRealpath);

  try {
    mod.withCaller(empCtx, () => {
      for (const p of spyPaths) {
        assert.throws(
          () => mod.pluginWorkspace({ id: ${JSON.stringify(pluginId)}, workspace: p }),
          /^Error: Forbidden: --workspace requires user or Secretary$/,
        );
        assert.throws(
          () => mod.workspaceContext({ id: ${JSON.stringify(pluginId)}, workspace: p }),
          /^Error: Forbidden: --workspace requires user or Secretary$/,
        );
      }
    });
  } finally {
    fs.existsSync = origExists;
    fs.lstatSync = origLstat;
    fs.statSync = origStat;
    fs.realpathSync = origRealpath;
  }
  assert.deepEqual(touched, [], 'Ungranted caller must trigger ZERO fs probes on explicit workspace paths, got: ' + JSON.stringify(touched));

  console.log('SEAT_R6_01_UNIT_OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`
  const unitOut = await runFile(process.execPath, ['-e', unitScript], {
    env: { ...f.env, HOME: isolatedHome, USERPROFILE: isolatedHome },
    timeout: 20000,
  })
  assert.match(unitOut.stdout, /SEAT_R6_01_UNIT_OK/)
  pass('Test 4 (R6-SEC-01 & R6-SEC-03): Direct unit checks & fs syscall spy confirm employeeWorkspace/workspaceStatuses containment and ZERO pre-auth filesystem probes in pluginWorkspace')

  console.log(`\nALL ${checks.length} SEAT-01 ROUND-6 CONTAINMENT & PRE-AUTH CHECKS PASSED`)
} finally {
  await f.close()
  fs.rmSync(tempBoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
