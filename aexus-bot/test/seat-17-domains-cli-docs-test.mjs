// Seat 17 regression suite: Core Domains, API Registry, CLI (bin/) & Manager Docs/Fixtures
// Strictly isolated temporary AEXUS_BOT_HOME & temporary workspaces; zero real user data or billed model calls.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-17-')))
const home = path.join(temp, 'home')
const workspacesRoot = path.join(temp, 'workspaces')
const bundleOut = path.join(temp, 'seat17-bundle.cjs')
const prevHome = process.env.AEXUS_BOT_HOME
const prevWorkspaces = process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES

for (const dir of [home, workspacesRoot]) {
  fs.mkdirSync(dir, { recursive: true })
}
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

process.env.AEXUS_BOT_HOME = home
process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = workspacesRoot
process.env.AEXUS_BOT_CHATS_DISABLE_EXT = '1'

const requireCjs = createRequire(import.meta.url)

let passed = 0
function ok(condition, label) {
  assert.ok(condition, label)
  passed++
  console.log(`PASS [${passed}] ${label}`)
}

let mod
try {
  // Controllable hook state on globalThis so bundled modules and the test harness share one object
  const hooks = (globalThis.__seat17Hooks = {
    onCheckCloudNative: null,
    onResolveEmployeeWorkspace: null,
    fakeLiveSessions: [],
    fakeSessionInfos: new Map(),
    fakeSessionSnapshots: new Map(),
  })

  const entryTs = path.join(temp, 'entry.ts')
  fs.writeFileSync(
    entryTs,
    [
      `export { USER_ONLY_APIS as AUTHZ_USER_ONLY_APIS, HUMAN_ONLY_APIS as AUTHZ_HUMAN_ONLY_APIS } from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/authorization.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/store.ts'))}`,
      `export * from ${JSON.stringify(path.join(root, 'src/main/cloud-hosts.ts'))}`,
      `export { employeesSessionsDomain, sanitizePublicTask } from ${JSON.stringify(path.join(root, 'src/main/domains/employees-sessions.ts'))}`,
      `export { chatsDomain } from ${JSON.stringify(path.join(root, 'src/main/domains/chats.ts'))}`,
      `export { startChatsRuntime, stopChatsRuntime } from ${JSON.stringify(path.join(root, 'src/main/chats/index.ts'))}`,
      `export { chatsBoardsHandlers } from ${JSON.stringify(path.join(root, 'src/main/domains/chats-boards.ts'))}`,
      `export { chatsSessionsHandlers } from ${JSON.stringify(path.join(root, 'src/main/domains/chats-sessions.ts'))}`,
      `export { chatsWebviewHandlers } from ${JSON.stringify(path.join(root, 'src/main/domains/chats-webview.ts'))}`,
      `export { COMMANDS, CLI_COMMANDS, COMMAND_BY_NAME, USER_ONLY_APIS, HUMAN_ONLY_APIS, isHumanOnlyApi } from ${JSON.stringify(path.join(root, 'src/shared/api-registry.ts'))}`,
      `export { CHATS_COMMANDS } from ${JSON.stringify(path.join(root, 'src/shared/chats.ts'))}`,
      `export { compileCliInputs } from ${JSON.stringify(path.join(root, 'src/shared/cli-contract.ts'))}`,
    ].join('\n'),
    'utf8',
  )

  const realCloudNativePath = path.join(root, 'src/main/cloud-native.ts')
  const realSessionsPath = path.join(root, 'src/main/sessions.ts')
  const realTunnelPath = path.join(root, 'src/main/tunnel.ts')

  await build({
    entryPoints: [entryTs],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
    plugins: [
      {
        name: 'seat17-test-hooks',
        setup(b) {
          b.onLoad({ filter: /.*/ }, (args) => {
            if (args.path === realCloudNativePath) {
              const src = fs.readFileSync(realCloudNativePath, 'utf8')
              return {
                loader: 'ts',
                resolveDir: path.dirname(realCloudNativePath),
                contents:
                  `const __hooks = (globalThis as any).__seat17Hooks;\n` +
                  src.replace(
                    /export async function checkCloudNative\s*\(/,
                    'export async function checkCloudNative(...__args: any[]): Promise<any> { if (__hooks.onCheckCloudNative) return await __hooks.onCheckCloudNative(...__args); return await __realCheckCloudNative(...(__args as [any, any, any])) }\nasync function __realCheckCloudNative(',
                  ),
              }
            }
            if (args.path === realTunnelPath) {
              const src = fs.readFileSync(realTunnelPath, 'utf8')
              return {
                loader: 'ts',
                resolveDir: path.dirname(realTunnelPath),
                contents:
                  `const __hooks = (globalThis as any).__seat17Hooks;\n` +
                  src.replace(
                    /export async function resolveEmployeeWorkspace\s*\(/,
                    'export async function resolveEmployeeWorkspace(...__args: any[]): Promise<any> { if (__hooks.onResolveEmployeeWorkspace && __args[1]?.hostId) return await __hooks.onResolveEmployeeWorkspace(...__args); return await __realResolveEmployeeWorkspace(...(__args as [any, any])) }\nasync function __realResolveEmployeeWorkspace(',
                  ),
              }
            }
            if (args.path === realSessionsPath) {
              const src = fs.readFileSync(realSessionsPath, 'utf8')
              return {
                loader: 'ts',
                resolveDir: path.dirname(realSessionsPath),
                contents:
                  `const __hooks = (globalThis as any).__seat17Hooks;\n` +
                  src
                    .replace(
                      /export function listLive\(\)/,
                      'export function listLive() { if (__hooks.fakeLiveSessions.length) return __hooks.fakeLiveSessions; return __realListLive() }\nfunction __realListLive()',
                    )
                    .replace(
                      /export function sessionInfo\(/,
                      'export function sessionInfo(...__args: any[]): any { if (__hooks.fakeSessionInfos.has(__args[0])) return __hooks.fakeSessionInfos.get(__args[0]); return __realSessionInfo(...(__args as [any, any])) }\nfunction __realSessionInfo(',
                    )
                    .replace(
                      /export function sessionSnapshot\(/,
                      'export function sessionSnapshot(...__args: any[]): any { if (__hooks.fakeSessionSnapshots.has(__args[0])) return __hooks.fakeSessionSnapshots.get(__args[0]); return __realSessionSnapshot(...(__args as [any, any, any, any])) }\nfunction __realSessionSnapshot(',
                    ),
              }
            }
            return null
          })
        },
      },
    ],
  })

  mod = requireCjs(bundleOut)

  const s = (v) => (typeof v === 'string' ? v : String(v ?? ''))
  const asOperator = (fn) => mod.withCaller(mod.operatorContext('seat-17-operator'), fn)
  const asAgent = (employeeId, fn) =>
    mod.withCaller({ principal: { kind: 'agent', employeeId }, requestId: 'seat-17-req', clientId: 'seat-17-agent' }, fn)

  const callEmpDomain = (cmd, args = {}) =>
    mod.employeesSessionsDomain.handlers[cmd]({
      cmd,
      args,
      s,
      publishEvent: () => {},
      askRenderer: async () => ({}),
      beforeViewChange: async () => {},
      handleRequest: async () => ({}),
    })

  const callChatsDomain = (cmd, args = {}) =>
    mod.chatsDomain.handlers[cmd]({
      cmd,
      args,
      s,
      publishEvent: () => {},
      askRenderer: async () => ({}),
      beforeViewChange: async () => {},
      handleRequest: async () => ({}),
    })

  // =========================================================================
  // 1. L-1: bin/command-inputs.cjs safe number-or-text parsing & bin/agents slimming
  // =========================================================================
  {
    const cmdInputs = requireCjs(path.join(root, 'bin/command-inputs.cjs'))
    assert.equal(cmdInputs.parseNumberOrText('"unbalanced-quote'), '"unbalanced-quote')
    assert.equal(cmdInputs.parseNumberOrText('"'), '"')
    assert.equal(cmdInputs.parseNumberOrText('"12345"'), '12345')
    assert.equal(cmdInputs.parseNumberOrText('"iso-string"'), 'iso-string')
    assert.equal(cmdInputs.parseNumberOrText('1734500000'), 1734500000)
    assert.equal(cmdInputs.parseNumberOrText('-42.5'), -42.5)
    assert.equal(cmdInputs.parseNumberOrText('2026-12-18T00:00:00Z'), '2026-12-18T00:00:00Z')

    // End-to-end CLI spawn with unbalanced leading quote on a real number-or-text flag (--since)
    const cliUnbalanced = spawnSync(
      process.execPath,
      [path.join(root, 'bin/agents'), 'channel', 'fetch-text', 'nc_1', '--since', '"unbalanced-quote-2026', '--json'],
      {
        cwd: root,
        env: { ...process.env, AEXUS_BOT_PARSE_ONLY: '1' },
        input: '{}',
        encoding: 'utf8',
      },
    )
    assert.equal(cliUnbalanced.status, 0, cliUnbalanced.stderr)
    const parsedUnbalanced = JSON.parse(cliUnbalanced.stdout)
    assert.equal(parsedUnbalanced.cmd, 'channel.fetch-text')
    assert.equal(parsedUnbalanced.args.since, '"unbalanced-quote-2026')

    // Verify bin/agents shrank by >200 LOC (from 717 LOC baseline) and command-inputs.json stays compact (<600 lines)
    const agentsLines = fs.readFileSync(path.join(root, 'bin/agents'), 'utf8').trim().split('\n').length
    assert.ok(agentsLines < 515, `bin/agents must shrink by >200 LOC from 717 (got ${agentsLines})`)
    const jsonLines = fs.readFileSync(path.join(root, 'bin/command-inputs.json'), 'utf8').trim().split('\n').length
    assert.ok(jsonLines < 600, `bin/command-inputs.json must stay <600 lines (got ${jsonLines})`)
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(root, 'bin/command-inputs.json'), 'utf8')),
      mod.compileCliInputs(mod.CLI_COMMANDS),
    )

    // Both restored fixture files exist and are valid non-empty arrays
    const libFixtures = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/cli-library-agent-cases.json'), 'utf8'))
    const nbFixtures = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/cli-notebook-agent-cases.json'), 'utf8'))
    assert.ok(Array.isArray(libFixtures) && libFixtures.length > 0)
    assert.ok(Array.isArray(nbFixtures) && nbFixtures.length > 0)
    ok(true, `L-1: bin/command-inputs.cjs handles unbalanced quotes safely, bin/agents shrank to ${agentsLines} LOC, and CLI fixtures restored`)
  }

  // =========================================================================
  // 2. R2-SEC-04 & R2-BLT-01: notion.fetch operator permission & declarative policy flags
  // =========================================================================
  {
    const notionFetch = mod.COMMAND_BY_NAME.get('notion.fetch')
    assert.ok(notionFetch, 'notion.fetch exists in COMMAND_BY_NAME')
    assert.equal(notionFetch.permission, 'operator', 'notion.fetch must require operator permission')
    const notionConfig = mod.COMMAND_BY_NAME.get('notion.config')
    assert.equal(notionConfig.userOnly, true, 'notion.config must carry declarative userOnly: true')

    const questionAnswer = mod.COMMAND_BY_NAME.get('question.answer')
    assert.ok(questionAnswer)
    assert.equal(questionAnswer.userOnly, true)
    const uiClick = mod.COMMAND_BY_NAME.get('ui.click')
    assert.equal(uiClick.userOnly, true)
    assert.equal(uiClick.humanOnly, true)
    const downloadLocal = mod.COMMAND_BY_NAME.get('conversation.download-local')
    assert.equal(downloadLocal.humanOnly, true)

    // Verify zero drift between api-registry.ts USER_ONLY_APIS / HUMAN_ONLY_APIS and authorization.ts
    for (const cmd of mod.COMMANDS) {
      if (cmd.replacement) continue
      assert.equal(
        Boolean(cmd.userOnly),
        mod.AUTHZ_USER_ONLY_APIS.has(cmd.name),
        `userOnly drift on ${cmd.name}`,
      )
      assert.equal(
        Boolean(cmd.humanOnly),
        mod.AUTHZ_HUMAN_ONLY_APIS.has(cmd.name) || cmd.name.startsWith('messenger.upload-'),
        `humanOnly drift on ${cmd.name}`,
      )
    }

    // Ordinary chat Employee and Manager must NOT see or invoke notion.fetch
    const worker = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Seat17 Chat Worker',
        engine: 'codex',
        managementRole: 'employee',
      }),
    )
    const manager = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Seat17 Manager',
        engine: 'codex',
        managementRole: 'manager',
      }),
    )
    const secretary = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Seat17 Secretary',
        engine: 'codex',
        managementRole: 'secretary',
      }),
    )
    const governor = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Seat17 Governor',
        engine: 'codex',
        managementRole: 'governor',
      }),
    )

    const workerAllowed = new Set(
      mod.allowedCommands({ principal: { kind: 'agent', employeeId: worker.id }, requestId: 'r1' }, mod.readStoreReadOnly()).map((c) => c.name),
    )
    const managerAllowed = new Set(
      mod.allowedCommands({ principal: { kind: 'agent', employeeId: manager.id }, requestId: 'r1b' }, mod.readStoreReadOnly()).map((c) => c.name),
    )
    const governorAllowed = new Set(
      mod.allowedCommands({ principal: { kind: 'agent', employeeId: governor.id }, requestId: 'r2' }, mod.readStoreReadOnly()).map((c) => c.name),
    )
    const secretaryAllowed = new Set(
      mod.allowedCommands({ principal: { kind: 'agent', employeeId: secretary.id }, requestId: 'r3' }, mod.readStoreReadOnly()).map((c) => c.name),
    )
    assert.equal(workerAllowed.has('notion.fetch'), false, 'Employee must not be granted notion.fetch')
    assert.equal(managerAllowed.has('notion.fetch'), false, 'Manager must not be granted notion.fetch')
    assert.throws(
      () => mod.authorize('notion.fetch', { pageId: '12345678-aaaa-bbbb-cccc-1234567890ab' }, undefined, { principal: { kind: 'agent', employeeId: worker.id }, requestId: 'r1c' }),
      /Forbidden: notion\.fetch/,
    )
    assert.throws(
      () => mod.authorize('notion.fetch', { pageId: '12345678-aaaa-bbbb-cccc-1234567890ab' }, undefined, { principal: { kind: 'agent', employeeId: manager.id }, requestId: 'r1d' }),
      /Forbidden: notion\.fetch/,
    )
    assert.equal(governorAllowed.has('notion.fetch'), true, 'Global Governor retains operator permission')
    assert.equal(secretaryAllowed.has('notion.fetch'), true, 'Secretary (appAdministrator) retains notion.fetch')
    ok(true, 'R2-SEC-04 & R2-BLT-01: notion.fetch restricted to operator (denying Employee & Manager) and declarative userOnly/humanOnly flags match authorization.ts')

    // =========================================================================
    // 3. R2-SEC-03: CurrentTask.delegation scrubbing across session.* responses
    // =========================================================================
    const SECRET_CRED_HASH = 'sha256_operator_control_token_secret_digest_deadbeef'
    const SECRET_GRANT_ID = 'global_grant_secret_uuid_cafebabe'
    const rawLeakingTask = {
      messageId: 'msg_active_1',
      startedAt: 1760000000000,
      sourceView: 'messages',
      directMessageId: 'dm_1',
      chat: { groupId: 'grp_1', messageId: 'gmsg_1', topicId: 'general' },
      delegation: {
        requestedBy: { kind: 'agent', employeeId: governor.id },
        requestId: 'req_123',
        credentialHash: SECRET_CRED_HASH,
        globalGrantId: SECRET_GRANT_ID,
      },
    }

    const fakeSessId = 'sess_live_worker_17'
    hooks.fakeLiveSessions = [{ id: fakeSessId, cardId: worker.id }]
    hooks.fakeSessionInfos.set(fakeSessId, {
      id: fakeSessId,
      cardId: worker.id,
      engine: 'codex',
      busy: true,
      acknowledging: false,
      currentTask: rawLeakingTask,
      commands: [],
      models: [],
    })
    hooks.fakeSessionSnapshots.set(fakeSessId, {
      id: fakeSessId,
      cardId: worker.id,
      title: worker.title,
      engine: 'codex',
      cwd: worker.cwd,
      busy: true,
      items: [],
      approvals: [],
      currentTask: rawLeakingTask,
    })

    try {
      const assertNoSecretLeak = (payload, label) => {
        const serialized = JSON.stringify(payload)
        assert.ok(!serialized.includes(SECRET_CRED_HASH), `${label} leaked credentialHash`)
        assert.ok(!serialized.includes(SECRET_GRANT_ID), `${label} leaked globalGrantId`)
      }

      // Check across Operator, Secretary, Governor, and Employee principals!
      for (const [roleName, runAs] of [
        ['operator', asOperator],
        ['secretary', (fn) => asAgent(secretary.id, fn)],
        ['governor', (fn) => asAgent(governor.id, fn)],
        ['employee', (fn) => asAgent(worker.id, fn)],
      ]) {
        const statusRows = runAs(() => callEmpDomain('session.status', { employee: worker.id }))
        assert.equal(statusRows.length, 1)
        assertNoSecretLeak(statusRows, `session.status (${roleName})`)
        assert.deepEqual(statusRows[0].currentTask.delegation.requestedBy, { kind: 'agent', employeeId: governor.id })
        assert.equal('credentialHash' in statusRows[0].currentTask.delegation, false)
        assert.equal('globalGrantId' in statusRows[0].currentTask.delegation, false)
        assert.equal(statusRows[0].currentTask.chat.groupId, 'grp_1')

        const liveList = runAs(() => callEmpDomain('session.list', { live: true }))
        assert.ok(liveList.length >= 1)
        assertNoSecretLeak(liveList, `session.list --live (${roleName})`)

        const infoRes = runAs(() => callEmpDomain('session.info', { id: fakeSessId }))
        assertNoSecretLeak(infoRes, `session.info (${roleName})`)
        assert.equal('credentialHash' in infoRes.currentTask.delegation, false)
        assert.equal('globalGrantId' in infoRes.currentTask.delegation, false)

        const snapRes = runAs(() => callEmpDomain('session.snapshot', { id: fakeSessId, summary: true }))
        assertNoSecretLeak(snapRes, `session.snapshot (${roleName})`)
      }
    } finally {
      hooks.fakeLiveSessions = []
      hooks.fakeSessionInfos.clear()
      hooks.fakeSessionSnapshots.clear()
    }
    ok(true, 'R2-SEC-03: session.status, session.list --live, session.info, and session.snapshot scrub credentialHash & globalGrantId for all callers')
  }

  // =========================================================================
  // 4. L-1 (CAT6-13): Keyed per-target card.create lock (local not stalled by slow cloud SSH)
  // =========================================================================
  {
    const cloudHost = mod.createCloudHost({
      name: 'slow-ssh-host',
      host: '10.255.255.1',
      os: 'linux',
      defaultDirectory: '/srv/agents',
    })

    let releaseCloudProbe
    let cloudEnteredProbeResolve
    const cloudEnteredProbe = new Promise((res) => {
      cloudEnteredProbeResolve = res
    })
    const cloudGate = new Promise((res) => {
      releaseCloudProbe = res
    })

    hooks.onCheckCloudNative = async () => {
      cloudEnteredProbeResolve()
      await cloudGate
    }
    hooks.onResolveEmployeeWorkspace = async (_store, opts) => ({
      cwd: opts.remoteDir || '/srv/agents/slow-cloud',
      remoteRoot: opts.remoteDir || '/srv/agents/slow-cloud',
      remote: { host: '10.255.255.1', os: 'linux', directory: opts.remoteDir || '/srv/agents/slow-cloud' },
    })

    let cloudFinished = false
    const slowCloudCreate = asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Slow Cloud Researcher',
        kind: 'cloud-native-worker',
        engine: 'codex',
        model: 'gpt-5',
        hostId: cloudHost.id,
        remoteDir: '/srv/agents/slow-cloud',
      }),
    ).then((res) => {
      cloudFinished = true
      return res
    })

    // Wait until slowCloudCreate is genuinely parked inside checkCloudNative
    await cloudEnteredProbe
    assert.equal(cloudFinished, false, 'cloud creation must still be awaiting slow SSH probe')

    // Local card.create MUST finish immediately without waiting for slowCloudCreate!
    const t0 = Date.now()
    const fastLocal = await asOperator(() =>
      callEmpDomain('card.create', {
        title: 'Fast Local Engineer',
        engine: 'codex',
      }),
    )
    const elapsedMs = Date.now() - t0
    assert.equal(cloudFinished, false, 'fast local card.create completed BEFORE in-flight slow cloud probe finished')
    assert.ok(fastLocal.id && fs.existsSync(fastLocal.cwd))
    assert.ok(elapsedMs < 2000, `local card.create should complete rapidly (took ${elapsedMs}ms)`)

    // Release slow cloud probe and verify it also completes cleanly
    releaseCloudProbe()
    const cloudCreated = await slowCloudCreate
    assert.equal(cloudFinished, true)
    assert.equal(cloudCreated.hostId, cloudHost.id)
    hooks.onCheckCloudNative = null
    hooks.onResolveEmployeeWorkspace = null

    // Verify same-clientRequestId and same-target local creations remain strictly serialized
    const sameReqResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        asOperator(() =>
          callEmpDomain('card.create', {
            title: 'Keyed Idempotent Worker',
            engine: 'codex',
            clientRequestId: 'seat17-idemp-key-1',
          }),
        ),
      ),
    )
    assert.equal(new Set(sameReqResults.map((c) => c.id)).size, 1)

    const sameTargetResults = await Promise.all([
      asOperator(() => callEmpDomain('card.create', { title: 'Same Slug Target', engine: 'codex' })),
      asOperator(() => callEmpDomain('card.create', { title: 'Same Slug Target', engine: 'codex' })),
      asOperator(() => callEmpDomain('card.create', { title: 'Same Slug Target', engine: 'codex' })),
    ])
    assert.equal(new Set(sameTargetResults.map((c) => c.id)).size, 3)
    assert.equal(new Set(sameTargetResults.map((c) => c.cwd)).size, 3)
    ok(true, 'L-1 (CAT6-13): local card.create bypasses slow in-flight cloud SSH checks while same-target/clientRequestId creations stay serialized')
  }

  // =========================================================================
  // 5. R2-PRF-01: Zero mutable readStore() calls in employees-sessions.ts
  // =========================================================================
  {
    const empDomainSrc = fs.readFileSync(path.join(root, 'src/main/domains/employees-sessions.ts'), 'utf8')
    assert.equal(/\breadStore\s*\(/.test(empDomainSrc), false, 'employees-sessions.ts must use readStoreReadOnly() exclusively for reads')
    assert.ok(empDomainSrc.trim().split('\n').length <= 800, 'employees-sessions.ts stays <= 800 LOC')
    ok(true, 'R2-PRF-01: zero mutable readStore() calls remain in domains/employees-sessions.ts')
  }

  // =========================================================================
  // 6. R2-CLN-17: domains/chats.ts decomposition & full dispatch parity
  // =========================================================================
  {
    for (const rel of [
      'src/main/domains/chats.ts',
      'src/main/domains/chats-boards.ts',
      'src/main/domains/chats-sessions.ts',
      'src/main/domains/chats-webview.ts',
    ]) {
      const lines = fs.readFileSync(path.join(root, rel), 'utf8').trim().split('\n').length
      assert.ok(lines < 500, `${rel} must stay compact (<500 LOC, got ${lines})`)
    }

    // Every registered CHATS_COMMANDS route must be present in chatsDomain.handlers
    for (const cmdDef of mod.CHATS_COMMANDS) {
      assert.equal(
        typeof mod.chatsDomain.handlers[cmdDef.name],
        'function',
        `chatsDomain.handlers missing handler for ${cmdDef.name}`,
      )
    }

    // End-to-end dispatch across all 4 split submodules:
    await mod.startChatsRuntime()
    try {
      // (a) chats-webview.ts
      const axStatus = await asOperator(() => callChatsDomain('chats.ax-status', {}))
      assert.deepEqual(axStatus, { available: false, trusted: false, samples: [] })
      const providerModes = await asOperator(() => callChatsDomain('chats.provider-modes', { providerId: 'chatgpt' }))
      assert.equal(providerModes.providers.length, 1)
      assert.equal(providerModes.providers[0].id, 'chatgpt')

      // (b) chats.ts (CRUD)
      const createdChar = await asOperator(() =>
        callChatsDomain('chats.create', {
          name: 'Seat 17 Analyst',
          providerId: 'chatgpt',
        }),
      )
      assert.ok(createdChar.id)
      const listed = await asOperator(() => callChatsDomain('chats.list', {}))
      assert.ok(listed.characters.some((c) => c.id === createdChar.id))

      // (c) chats-boards.ts
      const savedBoard = await asOperator(() =>
        callChatsDomain('chats.board-save', {
          name: 'Seat 17 Synthesis Board',
          targetKeys: [`web:${createdChar.id}`],
        }),
      )
      assert.ok(savedBoard.id)
      const boardList = await asOperator(() => callChatsDomain('chats.board-list', {}))
      assert.ok(boardList.boards.some((b) => b.id === savedBoard.id))

      // (d) chats-sessions.ts
      const uploaded = await asOperator(() =>
        callChatsDomain('chats.attachment-upload', {
          name: 'seat17-note.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.from('hello seat 17').toString('base64'),
        }),
      )
      assert.ok(uploaded.storedName || uploaded.id)
      const storedName = uploaded.storedName ?? uploaded.id
      const readBack = await asOperator(() => callChatsDomain('chats.attachment-read-stored', { storedName }))
      assert.equal(Buffer.from(readBack.dataBase64, 'base64').toString('utf8'), 'hello seat 17')
    } finally {
      await mod.stopChatsRuntime()
    }

    ok(true, 'R2-CLN-17: domains/chats.ts split into 4 <500-LOC modules with 100% CHATS_COMMANDS coverage and end-to-end dispatch parity')
  }

  console.log(`PASS Seat 17 regression suite (${passed}/6 groups verified cleanly in isolated AEXUS_BOT_HOME)`)
} finally {
  if (prevHome === undefined) delete process.env.AEXUS_BOT_HOME
  else process.env.AEXUS_BOT_HOME = prevHome
  if (prevWorkspaces === undefined) delete process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES
  else process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = prevWorkspaces
  fs.rmSync(temp, { recursive: true, force: true })
}
