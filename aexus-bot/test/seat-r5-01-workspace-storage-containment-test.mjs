// Round 5 Seat 01 isolated regression suite:
// Workspace, Group, Channel & Plugin Storage Containment (R5-SEC-01, R5-SEC-02, R5-SEC-03 path guard, R5-SEC-05).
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
      description: `Seat 01 Round 5 containment test plugin ${id}`,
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
        .map((h) => `## ${h}\n\nSeat 01 R5 fixture.\n`)
        .join('\n'),
  )
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head></head><body>Seat 01 R5</body></html>')
  fs.writeFileSync(path.join(dir, 'cli.cjs'), 'process.exit(0)\n')
  fs.writeFileSync(
    path.join(dir, 'runtime.cjs'),
    `
      const fs = require('node:fs');
      const path = require('node:path');
      exports.createPlugin = ({ workspace, workspaceBase }) => ({
        resources: async () => [{ id: 'doc:1', title: 'Doc 1', kind: 'page', capabilities: ['read', 'write'] }],
        requestScoped: async (req) => ({
          jsonrpc: '2.0',
          id: req.id,
          result: { scoped: true, workspace, workspaceBase, hasSeed: fs.existsSync(path.join(workspace, 'plugin-seed.txt')) },
        }),
        request: async (req) => ({
          jsonrpc: '2.0',
          id: req.id,
          result: { admin: true, workspace, workspaceBase, hasSeed: fs.existsSync(path.join(workspace, 'plugin-seed.txt')) },
        }),
      });
    `,
  )
}

const tempBoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r5-01-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempBoot, 'node_modules'), 'dir')

const isolatedHome = path.join(tempBoot, 'isolated-home')
const customAppHome = path.join(tempBoot, 'app-home')
const appWorkspacesRoot = path.join(customAppHome, 'workspaces')

for (const dir of [
  path.join(isolatedHome, '.ssh'),
  path.join(isolatedHome, '.aws'),
  path.join(isolatedHome, '.custom_dotdir'),
  path.join(isolatedHome, 'Library', 'LaunchAgents'),
  path.join(isolatedHome, 'Downloads', 'legit-external-ws'),
  customAppHome,
  appWorkspacesRoot,
]) {
  fs.mkdirSync(dir, { recursive: true })
}
fs.writeFileSync(path.join(isolatedHome, '.ssh', 'id_ed25519'), 'FAKE_SSH_KEY_R5_S01_NEVER_LEAK\n', { mode: 0o600 })
fs.writeFileSync(path.join(isolatedHome, '.aws', 'credentials'), 'FAKE_AWS_SECRET_R5_S01\n', { mode: 0o600 })
fs.writeFileSync(path.join(isolatedHome, '.zshrc'), 'export SAFE_ZSHRC=1\n', { mode: 0o600 })
fs.writeFileSync(path.join(isolatedHome, '.custom_dotdir', 'secret.txt'), 'DOTDIR_SECRET\n', { mode: 0o600 })

const legitExternalWs = path.join(isolatedHome, 'Downloads', 'legit-external-ws')
const symlinkToLegit = path.join(tempBoot, 'symlink-to-legit')
const symlinkToAppHome = path.join(tempBoot, 'symlink-to-apphome')
const symlinkToSshParent = path.join(tempBoot, 'symlink-to-ssh-parent')
fs.symlinkSync(legitExternalWs, symlinkToLegit, 'dir')
fs.symlinkSync(customAppHome, symlinkToAppHome, 'dir')
fs.symlinkSync(path.join(isolatedHome, '.ssh'), symlinkToSshParent, 'dir')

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
  assert.equal(fs.realpathSync(appHome), fs.realpathSync(customAppHome))
  const realControlToken = fs.readFileSync(path.join(appHome, 'control.token'), 'utf8').trim()
  assert.ok(realControlToken.length > 10)

  for (const sub of ['direct', 'chats', 'channels', 'integrations', 'message-receipts', 'cloud-hosts', 'engines']) {
    fs.mkdirSync(path.join(appHome, sub), { recursive: true })
  }

  const secretary = await f.create('R5S01 Secretary', 'secretary')
  const governor = await f.create('R5S01 Governor', 'governor')
  const emp = await f.create('R5S01 Employee', 'employee')

  const secTok = await f.token(secretary.id)
  const govTok = await f.token(governor.id)
  const empTok = await f.token(emp.id)

  // Install a deterministic plugin so verified plugin workspaces inside APP_HOME/workspaces/<plugin> are tested live
  const pluginId = 'r5-notes-fixture'
  const pluginPkgDir = path.join(tempBoot, 'r5-notes-fixture-pkg')
  makeFixturePluginPackage(pluginPkgDir, { id: pluginId })
  await rpc('plugin.install', { path: pluginPkgDir }, secTok)

  const verifiedPluginBase = path.join(appHome, 'workspaces', `${pluginId}-workspace`)
  const verifiedPluginDefaultWs = path.join(verifiedPluginBase, 'default')
  fs.mkdirSync(verifiedPluginDefaultWs, { recursive: true })
  fs.writeFileSync(path.join(verifiedPluginDefaultWs, 'plugin-seed.txt'), 'VERIFIED_PLUGIN_SEED')

  // =========================================================================
  // 1. R5-SEC-01: Secretary workspace.* containment (blocks APP_HOME even with
  //    bogus or valid plugin id, ~/.ssh, home dotfiles, applicationRoot(),
  //    filesystem root, homedir(), and symlinks; preserves verified plugin ws & external ws)
  // =========================================================================
  const blockedSecretaryWorkspaces = [
    { workspace: appHome, id: 'bogus', path: 'control.token', label: 'APP_HOME + bogus plugin id' },
    { workspace: appHome, id: pluginId, path: 'control.token', label: 'APP_HOME + real installed plugin id' },
    { workspace: appHome, path: 'control.token', label: 'APP_HOME without id' },
    { workspace: path.join(appHome, 'agent-access'), id: pluginId, path: 'tokens.json', label: 'APP_HOME/agent-access + real plugin id' },
    { workspace: path.join(appHome, 'direct'), id: pluginId, path: 'x.txt', label: 'APP_HOME/direct + real plugin id' },
    { workspace: path.join(appHome, 'workspaces'), id: pluginId, path: 'x.txt', label: 'APP_HOME/workspaces root + real plugin id' },
    { workspace: path.join(isolatedHome, '.ssh'), path: 'id_ed25519', label: '~/.ssh without id' },
    { workspace: path.join(isolatedHome, '.ssh'), id: pluginId, path: 'id_ed25519', label: '~/.ssh + real plugin id' },
    { workspace: path.join(isolatedHome, '.aws'), path: 'credentials', label: '~/.aws' },
    { workspace: path.join(isolatedHome, '.zshrc'), path: '.', label: '~/.zshrc top-level dotfile' },
    { workspace: path.join(isolatedHome, '.custom_dotdir'), path: 'secret.txt', label: '~/.custom_dotdir top-level dotdir' },
    { workspace: path.join(isolatedHome, 'Library', 'LaunchAgents'), path: 'a.plist', label: '~/Library/LaunchAgents' },
    { workspace: root, path: 'package.json', label: 'applicationRoot()' },
    { workspace: path.join(root, 'src'), id: pluginId, path: 'main/index.ts', label: 'applicationRoot()/src + real plugin id' },
    { workspace: path.parse(appHome).root, path: 'etc', label: 'filesystem root' },
    { workspace: isolatedHome, path: '.zshrc', label: 'exact homedir() root' },
    { workspace: symlinkToLegit, path: 'a.txt', label: 'leaf symlink workspace' },
    { workspace: symlinkToAppHome, id: pluginId, path: 'control.token', label: 'symlink to APP_HOME + real plugin id' },
  ]

  for (const item of blockedSecretaryWorkspaces) {
    const readErr = await deny(
      'workspace.read',
      { workspace: item.workspace, ...(item.id ? { id: item.id } : {}), path: item.path },
      secTok,
      /Forbidden/i,
    )
    assert.equal(readErr.includes(realControlToken), false, `control.token leaked in error for ${item.label}`)
    assert.equal(readErr.includes('FAKE_SSH_KEY_R5_S01_NEVER_LEAK'), false, `SSH key leaked in error for ${item.label}`)

    await deny(
      'workspace.write',
      { workspace: item.workspace, ...(item.id ? { id: item.id } : {}), path: 'r5-sec01-pwn.txt', content: 'evil', create: true },
      secTok,
      /Forbidden/i,
    )
  }
  assert.equal(fs.existsSync(path.join(appHome, 'r5-sec01-pwn.txt')), false)
  assert.equal(fs.existsSync(path.join(isolatedHome, '.ssh', 'r5-sec01-pwn.txt')), false)
  assert.equal(fs.existsSync(path.join(root, 'r5-sec01-pwn.txt')), false)

  // Verified plugin workspace inside APP_HOME/workspaces/<plugin> WITH valid installed plugin id works!
  await rpc(
    'workspace.write',
    { workspace: verifiedPluginDefaultWs, id: pluginId, path: 'sec-note.md', content: 'hello-plugin-ws', create: true },
    secTok,
  )
  const verifiedRead = await rpc(
    'workspace.read',
    { workspace: verifiedPluginDefaultWs, id: pluginId, path: 'sec-note.md' },
    secTok,
  )
  assert.equal(verifiedRead.content, 'hello-plugin-ws')

  // Without `id` (or with bogus `id`), even APP_HOME/workspaces/<plugin> is rejected for raw workspace.*
  await deny('workspace.read', { workspace: verifiedPluginDefaultWs, path: 'sec-note.md' }, secTok, /Forbidden/i)
  await deny('workspace.read', { workspace: verifiedPluginDefaultWs, id: 'bogus', path: 'sec-note.md' }, secTok, /Forbidden/i)

  // Grant content access on verifiedPluginDefaultWs to Governor -> plugin.call succeeds, while protected workspaces fail
  await rpc(
    'plugin.access',
    {
      id: pluginId,
      workspace: verifiedPluginDefaultWs,
      resourceIds: ['doc:1'],
      employees: [{ employeeId: governor.id, read: true, write: true, create: false }],
      expectedRevision: 0,
    },
    secTok,
  )
  const govPluginCall = await rpc(
    'plugin.call',
    { id: pluginId, workspace: verifiedPluginDefaultWs, method: 'note.ping' },
    govTok,
  )
  assert.equal(govPluginCall.scoped, true)
  assert.equal(govPluginCall.hasSeed, true)

  for (const badPluginWs of [appHome, path.join(appHome, 'direct'), path.join(isolatedHome, '.ssh'), root]) {
    await deny('plugin.call', { id: pluginId, workspace: badPluginWs, method: 'note.ping' }, secTok, /Forbidden/i)
  }

  // Legitimate external non-APP_HOME workspace remains accessible to Secretary
  await rpc(
    'workspace.write',
    { workspace: legitExternalWs, path: 'ext-ok.txt', content: 'external-ok', create: true },
    secTok,
  )
  assert.equal(
    (await rpc('workspace.read', { workspace: legitExternalWs, path: 'ext-ok.txt' }, secTok)).content,
    'external-ok',
  )
  pass('R5-SEC-01: Secretary workspace.* & plugin.* block APP_HOME bypasses, ~/.ssh, dotfiles, applicationRoot(), root, and symlinks while preserving verified APP_HOME/workspaces/<plugin> and legitimate external workspaces')

  // =========================================================================
  // 2. R5-SEC-02: chat.create (prepareGroupStorage) rejects APP_HOME,
  //    applicationRoot(), filesystem root, and ~/.ssh in BOTH bind and create modes
  // =========================================================================
  const fsRoot = path.parse(appHome).root
  const forbiddenGroupTargets = [
    { dir: appHome, label: 'APP_HOME' },
    { dir: path.join(appHome, 'direct'), label: 'APP_HOME/direct' },
    { dir: path.join(appHome, 'workspaces'), label: 'APP_HOME/workspaces' },
    { dir: root, label: 'applicationRoot()' },
    { dir: path.join(root, 'src'), label: 'applicationRoot()/src' },
    { dir: fsRoot, label: 'filesystem root' },
    { dir: path.join(isolatedHome, '.ssh'), label: '~/.ssh' },
    { dir: path.join(isolatedHome, '.aws'), label: '~/.aws' },
    { dir: path.join(isolatedHome, '.custom_dotdir'), label: '~/.custom_dotdir' },
    { dir: path.join(isolatedHome, 'Library', 'LaunchAgents'), label: '~/Library/LaunchAgents' },
  ]

  for (const { dir, label } of forbiddenGroupTargets) {
    for (const mode of ['bind', 'create']) {
      await deny(
        'chat.create',
        {
          name: `Evil Group ${label} ${mode}`,
          members: [emp.id],
          storage: {
            mode,
            directory: dir,
            ...(mode === 'create' ? { folderName: 'r5-evil-group' } : {}),
          },
        },
        secTok,
        /Forbidden/i,
      )
      // Operator is also protected from binding/creating group storage in protected paths
      await deny(
        'chat.create',
        {
          name: `Op Evil Group ${label} ${mode}`,
          members: [emp.id],
          storage: {
            mode,
            directory: dir,
            ...(mode === 'create' ? { folderName: 'r5-op-evil-group' } : {}),
          },
        },
        null,
        /Forbidden/i,
      )
    }
  }
  // Exact homedir() in bind mode and symlinked directories must also be rejected
  await deny(
    'chat.create',
    { name: 'Evil Home Bind', members: [emp.id], storage: { mode: 'bind', directory: isolatedHome } },
    secTok,
    /Forbidden/i,
  )
  await deny(
    'chat.create',
    { name: 'Evil Symlink Bind', members: [emp.id], storage: { mode: 'bind', directory: symlinkToLegit } },
    secTok,
    /physical parent folder|Forbidden/i,
  )
  await deny(
    'chat.create',
    {
      name: 'Evil Symlink Ancestor Create',
      members: [emp.id],
      storage: { mode: 'create', directory: symlinkToSshParent, folderName: 'sub' },
    },
    secTok,
    /Forbidden|physical parent folder/i,
  )

  // Verify legitimate group creation (both bind and create) still works and employee cannot escape it
  const safeGroupParent = path.join(tempBoot, 'safe-groups-parent')
  const safeGroupBindDir = path.join(tempBoot, 'safe-group-bound')
  fs.mkdirSync(safeGroupParent, { recursive: true })
  fs.mkdirSync(safeGroupBindDir, { recursive: true })

  const createdGroup = await rpc(
    'chat.create',
    {
      name: 'Safe Created Group',
      members: [emp.id],
      storage: { mode: 'create', directory: safeGroupParent, folderName: 'team-alpha' },
    },
    secTok,
  )
  assert.equal(createdGroup.storage.directory, path.join(safeGroupParent, 'team-alpha'))

  const boundGroup = await rpc(
    'chat.create',
    {
      name: 'Safe Bound Group',
      members: [emp.id],
      storage: { mode: 'bind', directory: safeGroupBindDir },
    },
    secTok,
  )
  assert.equal(boundGroup.storage.directory, safeGroupBindDir)
  await rpc(
    'conversation.file',
    { conversation: `group:${boundGroup.id}`, operation: 'write', path: 'shared.txt', content: 'member-ok', create: true },
    empTok,
  )
  assert.equal(fs.readFileSync(path.join(safeGroupBindDir, 'shared.txt'), 'utf8'), 'member-ok')
  pass('R5-SEC-02: chat.create (prepareGroupStorage) rejects APP_HOME, applicationRoot(), filesystem root, ~/.ssh, dotfiles, homedir bind, and symlinks in both bind and create modes')

  // =========================================================================
  // 3. Direct in-process unit probes for workspaceContext, prepareGroupStorage,
  //    assertSafeLocalChannelDir, employeeWorkspace, and assertSafePluginWorkspace
  //    (including production `~/.aexus-bot` APP_HOME layout!)
  // =========================================================================
  const unitEntryTs = path.join(tempBoot, 'seat-r5-01-unit-entry.ts')
  const unitBundleCjs = path.join(tempBoot, 'seat-r5-01-unit.cjs')
  fs.writeFileSync(
    unitEntryTs,
    `
export { workspaceContext, pluginWorkspace, SENSITIVE_HOME_REL_PATHS } from ${JSON.stringify(path.join(root, 'src/main/domains/shared-helpers.ts'))};
export { localDirectory, employeeWorkspace, pluginWorkspaceBase, defaultPluginWorkspace } from ${JSON.stringify(path.join(root, 'src/main/workspaces.ts'))};
export { prepareGroupStorage } from ${JSON.stringify(path.join(root, 'src/main/group-storage.ts'))};
export { assertSafeLocalChannelDir, prepareChannelStorageLocalSync, resolveChannelStoragePlan } from ${JSON.stringify(path.join(root, 'src/main/channel-storage.ts'))};
export { assertSafePluginWorkspace, pluginRuntime, closePlugins } from ${JSON.stringify(path.join(root, 'src/main/plugins/runtime.ts'))};
export { withCaller, operatorContext } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))};
export { readStoreReadOnly } from ${JSON.stringify(path.join(root, 'src/main/store.ts'))};
export { applicationRoot } from ${JSON.stringify(path.join(root, 'src/main/resources.ts'))};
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
const os = require('node:os');
const path = require('node:path');
const mod = require(${JSON.stringify(unitBundleCjs)});

(async () => {
  const home = os.homedir();
  const appHome = process.env.AEXUS_BOT_HOME;
  const appRoot = mod.applicationRoot();
  const fsRoot = path.parse(appHome).root;
  const store = mod.readStoreReadOnly();
  const secCtx = { principal: { kind: 'agent', employeeId: ${JSON.stringify(secretary.id)} }, requestId: 'r5-sec' };
  const govCtx = { principal: { kind: 'agent', employeeId: ${JSON.stringify(governor.id)} }, requestId: 'r5-gov' };
  const pluginId = ${JSON.stringify(pluginId)};
  const verifiedWs = ${JSON.stringify(verifiedPluginDefaultWs)};
  const legitWs = ${JSON.stringify(legitExternalWs)};

  // 3a. workspaceContext unit checks (Secretary + Governor with grant on verified APP_HOME/workspaces/<plugin>)
  mod.withCaller(secCtx, () => {
    for (const bad of [
      { workspace: appHome, id: 'bogus' },
      { workspace: appHome, id: pluginId },
      { workspace: path.join(appHome, 'direct'), id: pluginId },
      { workspace: path.join(home, '.ssh') },
      { workspace: path.join(home, '.ssh'), id: pluginId },
      { workspace: path.join(home, '.zshrc') },
      { workspace: path.join(home, '.custom_dotdir') },
      { workspace: appRoot },
      { workspace: appRoot, id: pluginId },
      { workspace: fsRoot },
      { workspace: home },
    ]) {
      assert.throws(() => mod.workspaceContext(bad), /Forbidden/i, 'workspaceContext should reject ' + JSON.stringify(bad));
    }
    const okVerified = mod.workspaceContext({ workspace: verifiedWs, id: pluginId });
    assert.equal(okVerified.root, fs.realpathSync(verifiedWs));
    const okExt = mod.workspaceContext({ workspace: legitWs });
    assert.equal(okExt.root, fs.realpathSync(legitWs));
  });

  mod.withCaller(govCtx, () => {
    const govVerified = mod.workspaceContext({ workspace: verifiedWs, id: pluginId });
    assert.equal(govVerified.root, fs.realpathSync(verifiedWs));
  });

  // 3b. assertSafeLocalChannelDir & prepareChannelStorageLocalSync checks
  const channelSafeParent = path.join(${JSON.stringify(tempBoot)}, 'safe-channels');
  fs.mkdirSync(channelSafeParent, { recursive: true });
  for (const badChan of [
    appHome,
    path.join(appHome, 'channels'),
    appRoot,
    path.join(appRoot, 'src'),
    fsRoot,
    path.join(home, '.ssh'),
    path.join(home, '.ssh', 'nested'),
    path.join(home, '.zshrc'),
    path.join(home, '.new_nonexistent_dotfile'),
    path.join(home, '.custom_dotdir'),
    path.join(home, 'Library', 'LaunchAgents'),
  ]) {
    assert.throws(
      () => mod.assertSafeLocalChannelDir(badChan),
      (err) => err && err.code === 'INVALID_CHANNEL_STORAGE' && /Forbidden/i.test(err.message),
      'assertSafeLocalChannelDir should reject ' + badChan,
    );
  }
  await assert.rejects(
    () => mod.resolveChannelStoragePlan({ name: 'HomeBind', input: { mode: 'bind', directory: home } }),
    (err) => err && err.code === 'INVALID_CHANNEL_STORAGE' && /Forbidden/i.test(err.message),
  );
  const validChanDir = mod.assertSafeLocalChannelDir(path.join(channelSafeParent, 'chan-1'));
  assert.equal(validChanDir, path.join(fs.realpathSync(channelSafeParent), 'chan-1'));

  // 3c. employeeWorkspace checks (rejects applicationRoot(), APP_HOME, /, ~, ~/.ssh, ~/.zshrc, dotfiles)
  const nonExistentDotRc = path.join(home, '.bashrc_new_probe');
  for (const badEmpDir of [
    appRoot,
    path.join(appRoot, 'sub-emp'),
    appHome,
    path.join(appHome, 'direct'),
    fsRoot,
    home,
    path.join(home, '.ssh'),
    path.join(home, '.ssh', 'emp-sub'),
    path.join(home, '.zshrc'),
    nonExistentDotRc,
    path.join(home, '.custom_dotdir'),
    path.join(home, 'Library', 'LaunchAgents'),
  ]) {
    assert.throws(
      () => mod.employeeWorkspace(store, badEmpDir, undefined, 'preview'),
      /Forbidden/i,
      'employeeWorkspace(preview) should reject ' + badEmpDir,
    );
    assert.throws(
      () => mod.employeeWorkspace(store, badEmpDir, undefined, true),
      /Forbidden/i,
      'employeeWorkspace(create=true) should reject ' + badEmpDir,
    );
  }
  assert.equal(fs.existsSync(nonExistentDotRc), false, 'employeeWorkspace must reject before mkdirSync on dotfile');

  const safeEmpTarget = path.join(f_empRoot(), 'legit-emp-unit');
  function f_empRoot() {
    return process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES;
  }
  const createdEmpCwd = mod.employeeWorkspace(store, safeEmpTarget, undefined, true, 'create');
  assert.equal(createdEmpCwd, fs.realpathSync(safeEmpTarget));

  // Work-mode employee with verified plugin workspace inside APP_HOME/workspaces/<plugin> remains valid
  const workEmpChild = path.join(verifiedWs, 'work-emp-1');
  const workFakeCard = {
    id: 'work-emp-card',
    title: 'Work Emp',
    cwd: workEmpChild,
    engine: 'codex',
    createdAt: Date.now(),
    workspaceMode: 'work',
    pluginId,
  };
  const resolvedWorkCwd = mod.employeeWorkspace(
    store,
    workEmpChild,
    workFakeCard.id,
    true,
    'create',
    undefined,
    undefined,
    workFakeCard,
  );
  assert.equal(resolvedWorkCwd, fs.realpathSync(workEmpChild));

  // 3d. assertSafePluginWorkspace checks (rejects APP_HOME/direct, chats, channels, integrations, message-receipts, ~/.ssh, applicationRoot(); allows APP_HOME/workspaces/<id>)
  for (const badPluginDir of [
    appHome,
    path.join(appHome, 'direct'),
    path.join(appHome, 'chats'),
    path.join(appHome, 'channels'),
    path.join(appHome, 'integrations'),
    path.join(appHome, 'message-receipts'),
    path.join(appHome, 'agent-access'),
    path.join(appHome, 'plugins'),
    path.join(appHome, 'cloud-hosts'),
    path.join(appHome, 'engines'),
    path.join(appHome, 'workspaces'),
    appRoot,
    fsRoot,
    home,
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.custom_dotdir'),
    path.join(home, 'Library', 'LaunchAgents'),
  ]) {
    assert.throws(
      () => mod.assertSafePluginWorkspace(badPluginDir),
      /Forbidden/i,
      'assertSafePluginWorkspace should reject ' + badPluginDir,
    );
    await assert.rejects(
      () => mod.pluginRuntime(pluginId, badPluginDir),
      /Forbidden/i,
      'pluginRuntime should reject ' + badPluginDir,
    );
  }

  const allowedAppWsChild = path.join(appHome, 'workspaces', 'custom-plugin-ws');
  fs.mkdirSync(allowedAppWsChild, { recursive: true });
  assert.equal(mod.assertSafePluginWorkspace(allowedAppWsChild), fs.realpathSync(allowedAppWsChild));
  assert.equal(mod.assertSafePluginWorkspace(verifiedWs, pluginId), fs.realpathSync(verifiedWs));
  assert.equal(mod.assertSafePluginWorkspace(legitWs, pluginId), fs.realpathSync(legitWs));

  // Also test production layout where AEXUS_BOT_HOME is ~/.aexus-bot (a dot-directory under HOME!):
  // ~/.aexus-bot itself and ~/.aexus-bot/direct MUST be rejected, while ~/.aexus-bot/workspaces/<id> MUST succeed!
  const dotAppHome = path.join(home, '.aexus-bot');
  const dotAppDirect = path.join(dotAppHome, 'direct');
  const dotAppPluginWs = path.join(dotAppHome, 'workspaces', 'prod-notes-ws');
  fs.mkdirSync(dotAppDirect, { recursive: true });
  fs.mkdirSync(dotAppPluginWs, { recursive: true });
  const prevAppHome = process.env.AEXUS_BOT_HOME;
  try {
    process.env.AEXUS_BOT_HOME = dotAppHome;
    assert.throws(() => mod.assertSafePluginWorkspace(dotAppHome), /Forbidden/i);
    assert.throws(() => mod.assertSafePluginWorkspace(dotAppDirect), /Forbidden/i);
    assert.equal(mod.assertSafePluginWorkspace(dotAppPluginWs), fs.realpathSync(dotAppPluginWs));
  } finally {
    process.env.AEXUS_BOT_HOME = prevAppHome;
  }

  await mod.closePlugins();
  console.log('SEAT_R5_01_UNIT_PROBES_OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`
  const unitOut = await runFile(process.execPath, ['-e', unitScript], {
    env: { ...f.env, HOME: isolatedHome, USERPROFILE: isolatedHome },
    timeout: 20000,
  })
  assert.match(unitOut.stdout, /SEAT_R5_01_UNIT_PROBES_OK/)
  pass('R5-SEC-01/02/03/05: Direct unit checks pass for workspaceContext, assertSafeLocalChannelDir, employeeWorkspace, and assertSafePluginWorkspace (including ~/.aexus-bot/workspaces/<id>)')

  console.log(`\nALL ${checks.length} SEAT-01 ROUND-5 STORAGE CONTAINMENT CHECKS PASSED`)
} finally {
  await f.close()
  fs.rmSync(tempBoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
