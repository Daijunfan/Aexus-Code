// Round 5 Seat 02 regression suite: card.create Isolation Inheritance & Cloud hostRights Authz (R5-SEC-03, R5-SEC-04).
// Runs in an isolated temporary AEXUS_BOT_HOME, fake HOME, and local Tunnel spy fixture (0 paid model calls, 0 real SSH, 0 visible windows).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

function createTunnelSpyFixture(fixtureDir) {
  fs.mkdirSync(fixtureDir, { recursive: true })
  const tunnelSrc = path.join(root, 'Modules', 'Tunnel')
  const pyFiles = ['workspace_files.py', 'remote.py']
  if (fs.existsSync(path.join(tunnelSrc, 'workspace_transfer.py'))) {
    pyFiles.splice(1, 0, 'workspace_transfer.py')
  }
  for (const name of pyFiles) {
    fs.copyFileSync(path.join(tunnelSrc, name), path.join(fixtureDir, name))
  }

  const attemptsFile = path.join(fixtureDir, 'ssh-attempts.jsonl')
  const barrierFile = path.join(fixtureDir, 'hold-barrier')
  const reachedFile = path.join(fixtureDir, 'barrier-reached')
  fs.writeFileSync(attemptsFile, '')

  const execLines = pyFiles
    .map((name) => `  exec((root / ${JSON.stringify(name)}).read_text(encoding='utf-8'), g)`)
    .join('\n')

  fs.writeFileSync(
    path.join(fixtureDir, 'bridge.py'),
    `import base64, json, pathlib, sys, time
root = pathlib.Path(__file__).resolve().parent
attempts = root / 'ssh-attempts.jsonl'
barrier = root / 'hold-barrier'
reached = root / 'barrier-reached'

def record(kind, extra=None):
  with attempts.open('a', encoding='utf-8') as fh:
    fh.write(json.dumps({'kind': kind, 'extra': extra}) + '\\n')

if sys.argv[1] == 'serve':
  CONFIG = json.loads(base64.urlsafe_b64decode(sys.argv[2]))
  record('serve', CONFIG.get('directory'))
  if barrier.exists():
    reached.write_text('1', encoding='utf-8')
    deadline = time.time() + 10.0
    while barrier.exists() and time.time() < deadline:
      time.sleep(0.02)
  g = globals()
  g['CONFIG'] = CONFIG
${execLines}
else:
  data = json.load(sys.stdin)
  target = data['target']
  operation = sys.argv[1]
  record('bridge:' + operation, target.get('directory'))
  if operation in ('check', 'ping'):
    print(json.dumps({'connected': True, 'info': 'Seat R5-02 spy fixture', 'environment': {'os': target['os'], 'hostname': 'seat-r5-02-fixture'}}))
  elif operation == 'prepare':
    cfg = base64.urlsafe_b64encode(json.dumps(target).encode()).decode()
    print(json.dumps({
      'cwd': target['directory'],
      'args': [],
      'server': {'command': sys.executable, 'args': [str(root / 'bridge.py'), 'serve', cfg]},
      'instructions': 'Seat R5-02 local tunnel spy fixture',
    }))
  else:
    raise ValueError('Unsupported fixture operation: ' + operation)
`,
  )

  fs.writeFileSync(
    path.join(fixtureDir, 'agent_process.py'),
    `import base64, json, pathlib, sys
root = pathlib.Path(__file__).resolve().parent
attempts = root / 'ssh-attempts.jsonl'
raw = sys.argv[-1]
pad = '=' * (-len(raw) % 4)
payload = json.loads(base64.urlsafe_b64decode(raw + pad))
args = payload.get('args') or []
with attempts.open('a', encoding='utf-8') as fh:
  fh.write(json.dumps({'kind': 'agent_process', 'engine': payload.get('engine'), 'args': args}) + '\\n')
if '--version' in args:
  print('Claude Code 1.0.0-r5-02-fixture')
elif '--help' in args:
  print('Usage: claude --output-format stream-json')
elif args[:2] == ['auth', 'status']:
  print(json.dumps({'loggedIn': True}))
else:
  print(json.dumps({'ok': True}))
`,
  )

  const readAttemptCount = () => {
    const raw = fs.readFileSync(attemptsFile, 'utf8').trim()
    return raw ? raw.split('\n').filter(Boolean).length : 0
  }

  return { fixtureDir, attemptsFile, barrierFile, reachedFile, readAttemptCount }
}

const tempBoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r5-02-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(tempBoot, 'node_modules'), 'dir')

const isolatedHome = path.join(tempBoot, 'isolated-home')
fs.mkdirSync(path.join(isolatedHome, '.ssh'), { recursive: true })
fs.writeFileSync(path.join(isolatedHome, '.ssh', 'id_ed25519'), 'FAKE_KEY_DO_NOT_TOUCH\n', { mode: 0o600 })

const tunnelSpy = createTunnelSpyFixture(path.join(tempBoot, 'tunnel-spy'))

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
    AEXUS_BOT_TUNNEL_DIR: tunnelSpy.fixtureDir,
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
  const outsideDir = path.join(tempBoot, 'outside-local-dir')
  const secExternalDir = path.join(tempBoot, 'secretary-external-dir')
  const cloudRemoteRoot = path.join(tempBoot, 'mock-cloud-remote-root')
  for (const dir of [outsideDir, secExternalDir, cloudRemoteRoot]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const secretary = await f.create('R5S02 Secretary', 'secretary')
  const trustedGov = await f.create('R5S02 TrustedGov', 'governor')
  const trustedMgr = await f.create('R5S02 TrustedMgr', 'manager')

  const isolatedGov = await rpc('card.create', {
    title: 'R5S02 IsolatedGov',
    managementRole: 'governor',
    engine: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
    accessMode: 'isolated',
  })
  await f.ready(isolatedGov.id)
  assert.equal(isolatedGov.accessMode, 'isolated')

  const isolatedMgr = await rpc('card.create', {
    title: 'R5S02 IsolatedMgr',
    managementRole: 'manager',
    engine: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
    accessMode: 'isolated',
  })
  await f.ready(isolatedMgr.id)
  assert.equal(isolatedMgr.accessMode, 'isolated')

  const secTok = await f.token(secretary.id)
  const trustedGovTok = await f.token(trustedGov.id)
  const trustedMgrTok = await f.token(trustedMgr.id)
  const isoGovTok = await f.token(isolatedGov.id)
  const isoMgrTok = await f.token(isolatedMgr.id)

  // =========================================================================
  // 1. R5-SEC-03 (Part A): Isolated Governor & Isolated Manager accessMode inheritance
  // =========================================================================
  // Explicit accessMode: 'trusted' from an isolated Governor MUST be rejected with Forbidden
  await deny(
    'card.create',
    {
      title: 'EscapedGovChild',
      engine: 'codex',
      model: 'gpt-6-luna',
      accessMode: 'trusted',
    },
    isoGovTok,
    /Forbidden.*downgrade an isolated employee/i,
  )
  await deny(
    'card.create',
    {
      title: 'EscapedGovMgr',
      managementRole: 'manager',
      engine: 'codex',
      model: 'gpt-6-luna',
      accessMode: 'trusted',
    },
    isoGovTok,
    /Forbidden.*downgrade an isolated employee/i,
  )
  // Explicit accessMode: 'trusted' from an isolated Manager MUST also be rejected with Forbidden
  await deny(
    'card.create',
    {
      title: 'EscapedMgrChild',
      engine: 'codex',
      model: 'gpt-6-luna',
      accessMode: 'trusted',
    },
    isoMgrTok,
    /Forbidden.*downgrade an isolated employee/i,
  )
  // session.new without cardId from an isolated Governor MUST also be rejected with Forbidden
  await deny(
    'session.new',
    { title: 'EscapedSessionNew', engine: 'codex', model: 'gpt-6-luna' },
    isoGovTok,
    /Forbidden.*downgrade an isolated employee/i,
  )

  // Omitting accessMode from an isolated Governor MUST default to 'isolated' (for both employee and manager)
  const isoGovCreatedEmp = await rpc(
    'card.create',
    { title: 'IsoGovSubEmp', engine: 'codex', model: 'gpt-6-luna', effort: 'low' },
    isoGovTok,
  )
  assert.equal(isoGovCreatedEmp.accessMode, 'isolated')
  assert.equal(isoGovCreatedEmp.managementRole, 'employee')
  assert.ok(fs.realpathSync(isoGovCreatedEmp.cwd).startsWith(wsRoot + path.sep))

  const isoGovCreatedMgr = await rpc(
    'card.create',
    { title: 'IsoGovSubMgr', managementRole: 'manager', engine: 'codex', model: 'gpt-6-luna', effort: 'low' },
    isoGovTok,
  )
  assert.equal(isoGovCreatedMgr.accessMode, 'isolated')
  assert.equal(isoGovCreatedMgr.managementRole, 'manager')
  assert.ok(fs.realpathSync(isoGovCreatedMgr.cwd).startsWith(wsRoot + path.sep))

  // Omitting accessMode from an isolated Manager MUST also default to 'isolated'
  const isoMgrCreatedEmp = await rpc(
    'card.create',
    { title: 'IsoMgrSubEmp', engine: 'codex', model: 'gpt-6-luna', effort: 'low' },
    isoMgrTok,
  )
  assert.equal(isoMgrCreatedEmp.accessMode, 'isolated')

  // Verify persisted sessions.json records 'isolated' as well
  const persistedSessions = JSON.parse(fs.readFileSync(path.join(appHome, 'sessions.json'), 'utf8')).sessions
  for (const createdId of [isoGovCreatedEmp.id, isoGovCreatedMgr.id, isoMgrCreatedEmp.id]) {
    const rec = persistedSessions.find((s) => s.id === createdId)
    assert.equal(rec?.accessMode, 'isolated', `Persisted accessMode for ${createdId} must be isolated`)
  }
  pass('Test 1 (R5-SEC-03): Isolated Governor & Manager cannot create trusted employees (Forbidden) and default omitted accessMode to isolated')

  // =========================================================================
  // 2. R5-SEC-03 (Part B): Governor centralizedWorkspacesRoot local path containment
  // =========================================================================
  const symlinkEscape = path.join(wsRoot, 'gov-symlink-escape')
  const danglingEscape = path.join(wsRoot, 'gov-dangling-escape')
  fs.symlinkSync(outsideDir, symlinkEscape, 'dir')
  fs.symlinkSync(path.join(outsideDir, 'missing-target'), danglingEscape, 'dir')

  for (const [label, tok] of [
    ['isolated Governor', isoGovTok],
    ['trusted Governor', trustedGovTok],
    ['trusted Manager', trustedMgrTok],
  ]) {
    for (const badCwd of [
      outsideDir,
      path.join(outsideDir, 'nested-sub'),
      '../outside-local-dir',
      wsRoot,
      path.join(isolatedHome, '.ssh'),
      appHome,
      symlinkEscape,
      path.join(symlinkEscape, 'child'),
      danglingEscape,
    ]) {
      await deny(
        'card.create',
        {
          title: `Blocked-${label}`,
          engine: 'codex',
          directoryMode: 'bind',
          cwd: badCwd,
        },
        tok,
        /must stay inside the unified workspaces root/,
      )
    }
  }
  // session.new local cwd escape by Governor must also be rejected
  await deny(
    'session.new',
    { title: 'BlockedGovSessionNewCwd', engine: 'codex', cwd: outsideDir },
    trustedGovTok,
    /must stay inside the unified workspaces root/,
  )

  fs.rmSync(symlinkEscape, { force: true })
  fs.rmSync(danglingEscape, { force: true })

  // Valid subfolder inside centralizedWorkspacesRoot succeeds for Governor
  const insideValidSub = path.join(wsRoot, 'gov-valid-bound-sub')
  fs.mkdirSync(insideValidSub, { recursive: true })
  const govBoundInside = await rpc(
    'card.create',
    {
      title: 'GovValidBoundSub',
      engine: 'codex',
      model: 'gpt-6-luna',
      directoryMode: 'bind',
      cwd: insideValidSub,
    },
    trustedGovTok,
  )
  assert.equal(fs.realpathSync(govBoundInside.cwd), fs.realpathSync(insideValidSub))
  pass('Test 2 (R5-SEC-03): Both isolated and trusted Governors are confined to centralizedWorkspacesRoot (blocking external paths, root itself, and symlinks)')

  // =========================================================================
  // 3. R5-SEC-04: Cloud Host hostRights.write enforced BEFORE any SSH connection
  // =========================================================================
  const cloudHost = await rpc(
    'host.create',
    {
      name: 'R5S02 Cloud Host',
      host: '127.0.0.1',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      defaultDirectory: cloudRemoteRoot,
      password: 'fixture-ssh-password',
    },
    secTok,
  )

  // Also grant read-ONLY access (write: false) to trustedGov to verify read-only is insufficient!
  const initialHostAccess = await rpc('host.access', {}, secTok)
  await rpc(
    'host.access',
    {
      updates: [{ employeeId: trustedGov.id, resourceId: `host:${cloudHost.id}`, read: true, write: false, create: false }],
      expectedRevision: initialHostAccess.revision,
    },
    secTok,
  )

  const attemptsBeforeUnauth = tunnelSpy.readAttemptCount()

  // Neither trustedMgr (no grant), trustedGov (read-only grant), nor isolatedGov (no grant) may create cloud workers or cloud-native-workers
  for (const [callerLabel, tok] of [
    ['Manager without hostRights.write', trustedMgrTok],
    ['Governor with read-only hostRights', trustedGovTok],
    ['Isolated Governor without hostRights.write', isoGovTok],
  ]) {
    await deny(
      'card.create',
      {
        title: `UnauthCloudWorker-${callerLabel}`,
        engine: 'codex',
        model: 'gpt-6-luna',
        hostId: cloudHost.id,
      },
      tok,
      /Forbidden.*Host write authorization required/i,
    )
    await deny(
      'card.create',
      {
        title: `UnauthCloudNative-${callerLabel}`,
        kind: 'cloud-native-worker',
        engine: 'claude',
        model: 'haiku',
        hostId: cloudHost.id,
      },
      tok,
      /Forbidden.*Host write authorization required/i,
    )
    // Leading/trailing whitespace around hostId must not bypass the check
    await deny(
      'card.create',
      {
        title: `UnauthPaddedHost-${callerLabel}`,
        engine: 'codex',
        model: 'gpt-6-luna',
        hostId: `  ${cloudHost.id}  `,
      },
      tok,
      /Forbidden.*Host write authorization required/i,
    )
  }

  // session.new with hostId by unauthorized Governor must also fail with 0 SSH attempts
  await deny(
    'session.new',
    {
      title: 'UnauthGovSessionNewCloud',
      engine: 'codex',
      hostId: cloudHost.id,
    },
    trustedGovTok,
    /Forbidden.*Host write authorization required/i,
  )

  const attemptsAfterUnauth = tunnelSpy.readAttemptCount()
  assert.equal(
    attemptsAfterUnauth,
    attemptsBeforeUnauth,
    `Expected ZERO SSH/Tunnel invocations for unauthorized callers, got ${attemptsAfterUnauth - attemptsBeforeUnauth}`,
  )
  pass('Test 3 (R5-SEC-04): Unauthorized Manager & Governor (including read-only host grant) rejected BEFORE any SSH/Tunnel probe (0 SSH attempts)')

  // =========================================================================
  // 4. R5-SEC-04: Mid-creation hostRights.write revocation re-verified under lock
  // =========================================================================
  const revBeforeRace = (await rpc('host.access', {}, secTok)).revision
  await rpc(
    'host.access',
    {
      updates: [{ employeeId: trustedMgr.id, resourceId: `host:${cloudHost.id}`, read: true, write: true, create: false }],
      expectedRevision: revBeforeRace,
    },
    secTok,
  )

  fs.writeFileSync(tunnelSpy.barrierFile, '1')
  if (fs.existsSync(tunnelSpy.reachedFile)) fs.rmSync(tunnelSpy.reachedFile, { force: true })

  const inflightCreate = f.request(trustedMgrTok, 'card.create', {
    title: 'RevokedMidFlightCloudEmp',
    engine: 'codex',
    model: 'gpt-6-luna',
    hostId: cloudHost.id,
  })

  await f.until(() => fs.existsSync(tunnelSpy.reachedFile), 'tunnel barrier reached')

  // Revoke write permission while resolveEmployeeWorkspace is awaiting Tunnel inside the creation lock
  const revMidFlight = (await rpc('host.access', {}, secTok)).revision
  await rpc(
    'host.access',
    {
      updates: [{ employeeId: trustedMgr.id, resourceId: `host:${cloudHost.id}`, read: true, write: false, create: false }],
      expectedRevision: revMidFlight,
    },
    secTok,
  )
  fs.rmSync(tunnelSpy.barrierFile, { force: true })

  const racedRes = await inflightCreate
  assert.equal(racedRes.ok, false, 'Mid-flight revoked hostRights.write must abort card.create before patchSession')
  assert.match(String(racedRes.error), /Forbidden.*Host write authorization required/i)
  const sessionsAfterRace = (await rpc('session.list')).sessions
  assert.equal(
    sessionsAfterRace.some((c) => c.title === 'RevokedMidFlightCloudEmp'),
    false,
    'Revoked cloud employee must NOT be saved in sessions.json',
  )
  pass('Test 4 (R5-SEC-04): In-lock hostRights.write re-verification blocks mid-flight revocation before patchSession')

  // =========================================================================
  // 5. Secretary (isAppAdministrator) & authorized Cloud Host writers succeed cleanly
  // =========================================================================
  // Secretary succeeds without explicit host.access grant (both cloud worker, cloud-native-worker, and external local dir)
  const secLocalExt = await rpc(
    'card.create',
    {
      title: 'SecExternalBoundWorker',
      engine: 'codex',
      model: 'gpt-6-luna',
      directoryMode: 'bind',
      cwd: secExternalDir,
      accessMode: 'trusted',
    },
    secTok,
  )
  assert.equal(fs.realpathSync(secLocalExt.cwd), fs.realpathSync(secExternalDir))
  assert.equal(secLocalExt.accessMode, 'trusted')

  const secCloudWorker = await rpc(
    'card.create',
    {
      title: 'SecCloudWorker',
      engine: 'codex',
      model: 'gpt-6-luna',
      hostId: cloudHost.id,
    },
    secTok,
  )
  assert.equal(secCloudWorker.hostId, cloudHost.id)
  assert.equal(secCloudWorker.workspaceMode, 'cloud')

  const secCloudNative = await rpc(
    'card.create',
    {
      title: 'SecCloudNativeClaude',
      kind: 'cloud-native-worker',
      engine: 'claude',
      model: 'haiku',
      hostId: cloudHost.id,
    },
    secTok,
  )
  assert.equal(secCloudNative.hostId, cloudHost.id)
  assert.equal(secCloudNative.kind, 'cloud-native-worker')

  // Grant hostRights.write to trustedGov and trustedMgr -> both succeed cleanly!
  const revForGrant = (await rpc('host.access', {}, secTok)).revision
  await rpc(
    'host.access',
    {
      updates: [
        { employeeId: trustedGov.id, resourceId: `host:${cloudHost.id}`, read: true, write: true, create: false },
        { employeeId: trustedMgr.id, resourceId: `host:${cloudHost.id}`, read: true, write: true, create: false },
      ],
      expectedRevision: revForGrant,
    },
    secTok,
  )

  const govCloudWorker = await rpc(
    'card.create',
    {
      title: 'GovAuthorizedCloudWorker',
      engine: 'codex',
      model: 'gpt-6-luna',
      hostId: cloudHost.id,
    },
    trustedGovTok,
  )
  assert.equal(govCloudWorker.hostId, cloudHost.id)
  assert.equal(govCloudWorker.workspaceMode, 'cloud')

  const mgrCloudNative = await rpc(
    'card.create',
    {
      title: 'MgrAuthorizedCloudNative',
      kind: 'cloud-native-worker',
      engine: 'claude',
      model: 'haiku',
      hostId: cloudHost.id,
    },
    trustedMgrTok,
  )
  assert.equal(mgrCloudNative.hostId, cloudHost.id)
  assert.equal(mgrCloudNative.kind, 'cloud-native-worker')

  // Even WITH hostRights.write, an isolated Governor still fails closed on cloud targets because strict isolation cannot run over SSH,
  // and passing accessMode: 'trusted' to downgrade is forbidden to non-admins!
  const revForIsoGov = (await rpc('host.access', {}, secTok)).revision
  await rpc(
    'host.access',
    {
      updates: [{ employeeId: isolatedGov.id, resourceId: `host:${cloudHost.id}`, read: true, write: true, create: false }],
      expectedRevision: revForIsoGov,
    },
    secTok,
  )
  const beforeIsoCloudAttempts = tunnelSpy.readAttemptCount()
  await deny(
    'card.create',
    {
      title: 'IsoGovCloudDefault',
      engine: 'codex',
      model: 'gpt-6-luna',
      hostId: cloudHost.id,
    },
    isoGovTok,
    /Strict isolated execution is not supported/i,
  )
  await deny(
    'card.create',
    {
      title: 'IsoGovCloudDowngradeAttempt',
      engine: 'codex',
      model: 'gpt-6-luna',
      hostId: cloudHost.id,
      accessMode: 'trusted',
    },
    isoGovTok,
    /Forbidden.*downgrade an isolated employee/i,
  )
  assert.equal(tunnelSpy.readAttemptCount(), beforeIsoCloudAttempts, 'Isolated Governor cloud rejection must not open SSH')
  pass('Test 5 (R5-SEC-03 & R5-SEC-04): Secretary and authorized Cloud Host writers succeed cleanly, while isolated Governor remains fail-closed even with hostRights.write')

  console.log(`\nALL ${checks.length} SEAT-02 ROUND-5 CARD.CREATE AUTHZ & ISOLATION CHECKS PASSED`)
} finally {
  if (fs.existsSync(tunnelSpy.barrierFile)) fs.rmSync(tunnelSpy.barrierFile, { force: true })
  await f.close()
  fs.rmSync(tempBoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
