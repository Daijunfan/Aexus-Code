// Seat 03 Round 2 isolated regression suite:
// Covers R2-SEC-08 / CAT2-01 (openNoFollowWrite, writeFileNoFollow*, assertSafeLocalDestination, files.ts O_NOFOLLOW),
// CAT2-05 (resolveSafePath external-symlink -> internal-dangling-symlink edge),
// R2-SEC-03 (server.ts session.list --live / session.* currentTask.delegation scrubbing),
// R2-SEC-08 / CAT1-08 / CAT4-09 (electron/ipc.ts ui:response validation, normalized will-navigate URL check, store:changed gating),
// and R2-BLT-01 / R2-CLN-03 (index.ts -> electron/{tray,ipc,visual-render}.ts & server.ts -> server-follow.ts decomposition, 0 cycles, 0 readStore()).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import {
  assertSafeLocalDestination,
  openNoFollowWrite,
  resolveSafePath,
  writeFileNoFollow,
  writeFileNoFollowSync,
} from '../src/main/fs/path-guard.ts'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-03-r2-')))
const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

try {
  // Link node_modules into temp so esbuild CJS bundles resolve external packages cleanly
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

  // ---------------------------------------------------------------------------
  // Test 1: openNoFollowWrite / writeFileNoFollow* & files.ts Symlink Rejection
  // ---------------------------------------------------------------------------
  {
    const dir = path.join(temp, 'nofollow-test')
    fs.mkdirSync(dir, { recursive: true })

    const victimFile = path.join(dir, 'victim.txt')
    fs.writeFileSync(victimFile, 'ORIGINAL_SECRET', { mode: 0o644 })

    const symlinkToExisting = path.join(dir, 'link-existing.txt')
    fs.symlinkSync(victimFile, symlinkToExisting)

    const nonexistentTarget = path.join(dir, 'never-created-target.txt')
    const danglingSymlink = path.join(dir, 'link-dangling.txt')
    fs.symlinkSync(nonexistentTarget, danglingSymlink)

    // Sync & async helpers MUST refuse writing through both live and dangling symlinks
    assert.throws(() => openNoFollowWrite(symlinkToExisting, { mode: 0o600 }), (err) => err.code === 'ELOOP')
    assert.throws(() => openNoFollowWrite(danglingSymlink, { mode: 0o600 }), (err) => err.code === 'ELOOP')
    assert.throws(() => writeFileNoFollowSync(symlinkToExisting, 'OVERWRITTEN', 0o600), (err) => err.code === 'ELOOP')
    assert.throws(() => writeFileNoFollowSync(danglingSymlink, 'CREATED', 0o600), (err) => err.code === 'ELOOP')
    await assert.rejects(() => writeFileNoFollow(symlinkToExisting, 'OVERWRITTEN_ASYNC', 0o600), (err) => err.code === 'ELOOP')
    await assert.rejects(() => writeFileNoFollow(danglingSymlink, 'CREATED_ASYNC', 0o600), (err) => err.code === 'ELOOP')

    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'ORIGINAL_SECRET', 'Symlink target must never be modified')
    assert.equal(fs.existsSync(nonexistentTarget), false, 'Dangling symlink target must never be created')

    // Normal writes succeed with exact mode 0o600 (both new file and overwriting pre-existing 0o644 file)
    const normalSync = path.join(dir, 'normal-sync.txt')
    writeFileNoFollowSync(normalSync, 'sync-payload', 0o600)
    assert.equal(fs.readFileSync(normalSync, 'utf8'), 'sync-payload')
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(normalSync).mode & 0o777, 0o600)
    }

    const preExisting644 = path.join(dir, 'preexisting-644.png')
    fs.writeFileSync(preExisting644, 'old', { mode: 0o644 })
    if (process.platform !== 'win32') fs.chmodSync(preExisting644, 0o644)
    await writeFileNoFollow(preExisting644, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), 0o600)
    assert.equal(fs.readFileSync(preExisting644).length, 8)
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(preExisting644).mode & 0o777, 0o600)
    }

    // Exclusive flag rejects pre-existing file
    assert.throws(() => openNoFollowWrite(normalSync, { mode: 0o600, exclusive: true }), (err) => err.code === 'EEXIST')

    // Verify files.ts uses writeFileNoFollowSync and preserves create/overwrite semantics
    const filesBundle = path.join(temp, 'files-r2-bundle.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/files.ts')],
      outfile: filesBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    })
    const { workspaceFiles } = createRequire(import.meta.url)(filesBundle)
    const ws = path.join(dir, 'ws')
    fs.mkdirSync(ws, { recursive: true })
    workspaceFiles(ws, 'write', { path: 'hello.txt', content: 'v1', create: true })
    assert.equal(fs.readFileSync(path.join(ws, 'hello.txt'), 'utf8'), 'v1')
    assert.throws(() => workspaceFiles(ws, 'write', { path: 'hello.txt', content: 'v2', create: true }), /同名文件已存在/)
    workspaceFiles(ws, 'write', { path: 'hello.txt', content: 'v2' })
    assert.equal(fs.readFileSync(path.join(ws, 'hello.txt'), 'utf8'), 'v2')

    fs.symlinkSync(victimFile, path.join(ws, 'sneak.txt'))
    assert.throws(() => workspaceFiles(ws, 'write', { path: 'sneak.txt', content: 'pwn' }), /软链接/)
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'ORIGINAL_SECRET')

    pass('Test 1: openNoFollowWrite / writeFileNoFollow* & files.ts reject live/dangling symlinks (ELOOP) and enforce 0o600 mode')
  }

  // ---------------------------------------------------------------------------
  // Test 2: resolveSafePath External-Symlink -> Internal Dangling Symlink & assertSafeLocalDestination
  // ---------------------------------------------------------------------------
  {
    const ws = path.join(temp, 'ws-ext-edge')
    fs.mkdirSync(path.join(ws, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(ws, 'sub', 'ok.txt'), 'ok')

    // Internal dangling symlink pointing to a non-existent file *inside* workspace
    fs.symlinkSync(path.join(ws, 'sub', 'missing-internal.txt'), path.join(ws, 'dangling-internal'))
    // Internal dangling symlink pointing outside workspace
    fs.symlinkSync(path.join(temp, 'missing-external.txt'), path.join(ws, 'dangling-external'))
    fs.mkdirSync(path.join(ws, '.aexus-bot'), { recursive: true })
    fs.writeFileSync(path.join(ws, '.aexus-bot', 'meta.json'), '{}')

    // External symlinks entering workspace
    const extToWs = path.join(temp, 'ext-to-ws')
    fs.symlinkSync(ws, extToWs)
    const extToDanglingInternal = path.join(temp, 'ext-to-dangling-internal')
    fs.symlinkSync(path.join(ws, 'dangling-internal'), extToDanglingInternal)

    assert.throws(
      () => resolveSafePath(ws, path.join(extToWs, 'dangling-internal')),
      /Dangling symlink is forbidden/i,
    )
    assert.throws(
      () => resolveSafePath(ws, path.join(extToWs, 'dangling-internal', 'nested.txt')),
      /Dangling symlink is forbidden/i,
    )
    assert.throws(
      () => resolveSafePath(ws, path.join(extToWs, 'dangling-external')),
      /Dangling symlink is forbidden/i,
    )
    assert.throws(
      () => resolveSafePath(ws, extToDanglingInternal),
      /Dangling symlink is forbidden/i,
    )
    assert.throws(
      () => resolveSafePath(ws, path.join(extToWs, '.AEXUS-BOT', 'meta.json'), { rejectReserved: true }),
      /Reserved metadata path is forbidden/i,
    )
    assert.equal(
      resolveSafePath(ws, path.join(extToWs, 'sub', 'ok.txt')),
      path.join(ws, 'sub', 'ok.txt'),
    )

    // assertSafeLocalDestination (both 1-arg default options & 2-arg explicit options)
    const fakeHome = path.join(temp, 'fake-user-home')
    const fakeAppHome = path.join(temp, 'fake-app-home')
    const fakeAppRoot = path.join(temp, 'fake-app-root')
    const downloadsDir = path.join(fakeHome, 'Downloads')
    fs.mkdirSync(downloadsDir, { recursive: true })
    fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true })
    fs.mkdirSync(path.join(fakeHome, 'Library', 'LaunchAgents'), { recursive: true })
    fs.mkdirSync(fakeAppHome, { recursive: true })
    fs.mkdirSync(fakeAppRoot, { recursive: true })

    const secOpts = { appHome: fakeAppHome, appRoot: fakeAppRoot, homeDir: fakeHome, isOperator: false }
    const opOpts = { appHome: fakeAppHome, appRoot: fakeAppRoot, homeDir: fakeHome, isOperator: true }

    assert.equal(
      assertSafeLocalDestination(path.join(downloadsDir, 'report.pdf'), secOpts),
      path.join(downloadsDir, 'report.pdf'),
    )
    // 1-arg call compiles & works with defaults
    const prevEnvHome = process.env.AEXUS_BOT_HOME
    process.env.AEXUS_BOT_HOME = fakeAppHome
    try {
      assert.equal(
        assertSafeLocalDestination(path.join(downloadsDir, 'one-arg.txt')),
        path.join(downloadsDir, 'one-arg.txt'),
      )
      assert.throws(() => assertSafeLocalDestination(path.join(fakeAppHome, 'control.token')), /APP_HOME/i)
      assert.throws(() => assertSafeLocalDestination(path.join(root, 'package.json')), /protected|package/i)
    } finally {
      if (prevEnvHome === undefined) delete process.env.AEXUS_BOT_HOME
      else process.env.AEXUS_BOT_HOME = prevEnvHome
    }

    for (const blocked of [
      path.join(fakeHome, '.zshrc'),
      path.join(fakeHome, '.zshenv'),
      path.join(fakeHome, '.bash_profile'),
      path.join(fakeHome, '.custom-dotfile'),
      path.join(fakeHome, '.ssh', 'authorized_keys'),
      path.join(fakeHome, 'Library', 'LaunchAgents', 'com.evil.plist'),
      path.join(fakeAppHome, 'sessions.json'),
      path.join(fakeAppRoot, 'index.js'),
    ]) {
      assert.throws(() => assertSafeLocalDestination(blocked, secOpts), /Forbidden/i, `Must block ${blocked}`)
    }
    assert.throws(() => assertSafeLocalDestination(path.join(fakeAppHome, 'sessions.json'), opOpts), /Forbidden/i)
    assert.throws(() => assertSafeLocalDestination(path.join(fakeAppRoot, 'index.js'), opOpts), /Forbidden/i)
    assert.throws(() => assertSafeLocalDestination('relative/file.txt', secOpts), /absolute/i)

    const destSymlink = path.join(downloadsDir, 'sneak-link.txt')
    fs.symlinkSync(path.join(fakeAppHome, 'pwn.txt'), destSymlink)
    assert.throws(() => assertSafeLocalDestination(destSymlink, secOpts), /Symlinks are not permitted/i)

    pass('Test 2: resolveSafePath blocks external-symlink -> internal-dangling-symlink & assertSafeLocalDestination guards sensitive paths')
  }

  // ---------------------------------------------------------------------------
  // Test 3: server.ts session.list --live & session.* currentTask.delegation Scrubbing
  // ---------------------------------------------------------------------------
  {
    const harnessBundle = path.join(temp, 'seat03-r2-server-harness.cjs')
    await build({
      stdin: {
        contents: `
          export { startRuntime } from './src/main/runtime.ts'
          export { handleRequest, sanitizePublicCurrentTask } from './src/main/server.ts'
          export { getLive, listLive, rememberMeta } from './src/main/sessions.ts'
          export { authenticate } from './src/main/agent-access.ts'
          export { operatorContext, withCaller } from './src/main/request-context.ts'
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: harnessBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const home = path.join(temp, 'core-home')
    const empWorkspaces = path.join(temp, 'employees')
    const fixtureControl = path.join(temp, 'init-control')
    const builtinPluginsDir = path.join(temp, 'empty-plugins')
    for (const d of [home, empWorkspaces, fixtureControl, builtinPluginsDir]) {
      fs.mkdirSync(d, { recursive: true })
    }
    fs.writeFileSync(path.join(fixtureControl, 'release-all'), '')

    const savedEnv = {}
    const envOverrides = {
      AEXUS_BOT_HOME: home,
      AEXUS_BOT_EMPLOYEE_WORKSPACES: empWorkspaces,
      AEXUS_BOT_WORKSPACES: path.join(temp, 'workspaces'),
      AEXUS_BOT_SHARED_DIR: path.join(temp, 'shared'),
      AEXUS_BOT_BUILTIN_PLUGINS: builtinPluginsDir,
      AEXUS_BOT_PLUGIN_DIRS: '',
      CODEX_BIN: path.join(root, 'test/fixtures/initialization-codex.cjs'),
      AC_INIT_FIXTURE: fixtureControl,
      CODEX_HOME: path.join(temp, 'codex-home'),
    }
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv[k] = process.env[k]
      process.env[k] = v
    }

    const harness = createRequire(import.meta.url)(harnessBundle)
    const stopRuntime = harness.startRuntime()
    try {
      const opCall = (cmd, args = {}) => harness.handleRequest({ cmd, args }, harness.operatorContext())
      const sec = await opCall('card.create', { title: 'R2 Secretary', engine: 'codex', managementRole: 'secretary' })
      const mgr = await opCall('card.create', { title: 'R2 Manager', engine: 'codex', managementRole: 'manager' })

      const waitReady = async (cardId) => {
        for (let i = 0; i < 200; i++) {
          const st = await opCall('session.status', { employee: cardId })
          if (st[0]?.initialization?.status === 'ready') return
          await new Promise((r) => setTimeout(r, 40))
        }
        throw new Error(`Timed out waiting for ${cardId} initialization`)
      }
      await waitReady(sec.id)
      await waitReady(mgr.id)

      const secToken = (await opCall('auth.agent-token', { id: sec.id })).token
      const mgrToken = (await opCall('auth.agent-token', { id: mgr.id })).token
      const secCtx = harness.authenticate(secToken)
      const mgrCtx = harness.authenticate(mgrToken)

      // Manager creates Employee so Manager has direct management visibility over Employee
      const emp = await harness.handleRequest(
        { cmd: 'card.create', args: { title: 'R2 Worker', engine: 'codex', managementRole: 'employee' } },
        mgrCtx,
      )
      await waitReady(emp.id)
      const empToken = (await opCall('auth.agent-token', { id: emp.id })).token
      const empCtx = harness.authenticate(empToken)

      const opened = await opCall('session.open', { employee: emp.id })
      const sessionId = opened.sessionId
      const liveState = harness.getLive(sessionId)
      assert.ok(liveState, 'Live session must exist')

      const sensitiveHash = 'deadbeefcafebabe0123456789abcdef0123456789abcdef0123456789abcdef'
      const sensitiveGrant = 'gg-internal-grant-secret-42'
      const fakeTask = {
        messageId: 'msg-r2-sec-03',
        startedAt: Date.now(),
        sourceView: 'company',
        delegation: {
          requestedBy: { kind: 'agent', employeeId: mgr.id },
          globalGrantId: sensitiveGrant,
          requestId: 'req-r2-sec-03',
          credentialHash: sensitiveHash,
        },
      }
      liveState.currentTask = fakeTask
      harness.rememberMeta(sessionId, { busy: true, currentTask: fakeTask })

      for (const [label, ctx] of [
        ['Manager', mgrCtx],
        ['Employee', empCtx],
        ['Secretary', secCtx],
        ['Operator', harness.operatorContext()],
      ]) {
        const liveList = await harness.handleRequest({ cmd: 'session.list', args: { live: true } }, ctx)
        const item = liveList.find((s) => s.cardId === emp.id)
        assert.ok(item, `${label} session.list --live must include visible employee`)
        assert.equal(item.currentTask?.messageId, 'msg-r2-sec-03')
        assert.equal(item.currentTask?.delegation?.credentialHash, undefined, `${label} must not see credentialHash`)
        assert.equal(item.currentTask?.delegation?.globalGrantId, undefined, `${label} must not see globalGrantId`)
        const serializedList = JSON.stringify(liveList)
        assert.equal(serializedList.includes(sensitiveHash), false)
        assert.equal(serializedList.includes(sensitiveGrant), false)

        const statusList = await harness.handleRequest({ cmd: 'session.status', args: { employee: emp.id } }, ctx)
        const serializedStatus = JSON.stringify(statusList)
        assert.equal(serializedStatus.includes(sensitiveHash), false, `${label} session.status leaked credentialHash`)
        assert.equal(serializedStatus.includes(sensitiveGrant), false, `${label} session.status leaked globalGrantId`)

        const infoRes = await harness.handleRequest({ cmd: 'session.info', args: { id: sessionId } }, ctx)
        const serializedInfo = JSON.stringify(infoRes)
        assert.equal(serializedInfo.includes(sensitiveHash), false, `${label} session.info leaked credentialHash`)
        assert.equal(serializedInfo.includes(sensitiveGrant), false, `${label} session.info leaked globalGrantId`)
      }

      // Internal Core liveState.currentTask MUST retain full delegation for authorization checks
      assert.equal(harness.getLive(sessionId).currentTask.delegation.credentialHash, sensitiveHash)
      assert.equal(harness.getLive(sessionId).currentTask.delegation.globalGrantId, sensitiveGrant)
    } finally {
      await stopRuntime()
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }

    pass('Test 3: server.ts scrubs delegation.credentialHash & globalGrantId across session.list --live / status / info while retaining internal delegation')
  }

  // ---------------------------------------------------------------------------
  // Test 4: electron/ipc.ts will-navigate, ui:response Hardening & store:changed Gating
  // ---------------------------------------------------------------------------
  {
    const ipcBundle = path.join(temp, 'seat03-r2-ipc-bundle.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/electron/ipc.ts')],
      outfile: ipcBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      external: ['electron'],
      logLevel: 'silent',
    })
    const {
      computeStoreChangedFlags,
      dispatchUiResponsePayload,
      isAllowedMainWindowNavigation,
    } = createRequire(import.meta.url)(ipcBundle)

    // 4a. ui:response validation
    const resolvedCalls = []
    const mockResolve = (id, data, error) => resolvedCalls.push({ id, data, error })
    for (const bad of [null, undefined, 'str', 123, true, [], {}, { id: '' }, { id: 99 }, { data: 'x' }]) {
      assert.equal(dispatchUiResponsePayload(bad, mockResolve), false)
    }
    assert.equal(resolvedCalls.length, 0, 'Malformed ui:response payloads must be ignored')
    assert.equal(dispatchUiResponsePayload({ id: 'ui_7', data: { ok: 1 } }, mockResolve), true)
    assert.deepEqual(resolvedCalls, [{ id: 'ui_7', data: { ok: 1 }, error: undefined }])

    // 4b. Normalized will-navigate URL checks
    const localFile = 'file:///Applications/Aexus%20Bot.app/Contents/Resources/app.asar/out/renderer/index.html'
    // Remote Web mode (trailing slash tolerance on root, blocks file:// & foreign origins/subpaths)
    assert.equal(
      isAllowedMainWindowNavigation('http://127.0.0.1:5151/', {
        remoteWebUrl: 'http://127.0.0.1:5151',
        localRendererFileUrl: localFile,
      }),
      true,
    )
    assert.equal(
      isAllowedMainWindowNavigation('https://bot.example.com', {
        remoteWebUrl: 'https://bot.example.com/',
        localRendererFileUrl: localFile,
      }),
      true,
    )
    assert.equal(
      isAllowedMainWindowNavigation(localFile, {
        remoteWebUrl: 'http://127.0.0.1:5151/',
        localRendererFileUrl: localFile,
      }),
      false,
    )
    assert.equal(
      isAllowedMainWindowNavigation('http://127.0.0.1:5151/evil', {
        remoteWebUrl: 'http://127.0.0.1:5151/',
        localRendererFileUrl: localFile,
      }),
      false,
    )
    assert.equal(
      isAllowedMainWindowNavigation('https://evil.example.com/', {
        remoteWebUrl: 'https://bot.example.com/',
        localRendererFileUrl: localFile,
      }),
      false,
    )

    // Local production file:// mode (blocks http/https and unrelated file:// paths)
    assert.equal(isAllowedMainWindowNavigation(localFile, { localRendererFileUrl: localFile }), true)
    assert.equal(isAllowedMainWindowNavigation(`${localFile}#messages`, { localRendererFileUrl: localFile }), true)
    assert.equal(isAllowedMainWindowNavigation('file:///etc/passwd', { localRendererFileUrl: localFile }), false)
    assert.equal(isAllowedMainWindowNavigation('http://127.0.0.1:5151/', { localRendererFileUrl: localFile }), false)
    assert.equal(isAllowedMainWindowNavigation('not a valid url', { localRendererFileUrl: localFile }), false)

    // Dev server ELECTRON_RENDERER_URL mode
    assert.equal(
      isAllowedMainWindowNavigation('http://localhost:5173/', {
        electronRendererUrl: 'http://localhost:5173',
        localRendererFileUrl: localFile,
      }),
      true,
    )
    assert.equal(
      isAllowedMainWindowNavigation('file:///etc/passwd', {
        electronRendererUrl: 'http://localhost:5173',
        localRendererFileUrl: localFile,
      }),
      false,
    )

    // 4c. store:changed gating skips payload.changes inspection on non-store:changed events
    let changesAccessed = 0
    const trapPayload = {
      get changes() {
        changesAccessed += 1
        return { fields: ['preferences'] }
      },
    }
    assert.deepEqual(computeStoreChangedFlags('terminal:data', trapPayload), {
      isStoreChanged: false,
      prefsChanged: false,
      appearanceChanged: false,
    })
    assert.deepEqual(computeStoreChangedFlags('session:message', trapPayload), {
      isStoreChanged: false,
      prefsChanged: false,
      appearanceChanged: false,
    })
    assert.equal(changesAccessed, 0, 'Non-store:changed events must not inspect payload.changes')

    assert.deepEqual(computeStoreChangedFlags('store:changed', { changes: { fields: ['sessions'] } }), {
      isStoreChanged: true,
      prefsChanged: false,
      appearanceChanged: false,
    })
    assert.deepEqual(computeStoreChangedFlags('store:changed', { changes: { fields: ['viewAppearance'] } }), {
      isStoreChanged: true,
      prefsChanged: false,
      appearanceChanged: true,
    })
    assert.deepEqual(computeStoreChangedFlags('store:changed', { changes: { fields: ['preferences'] } }), {
      isStoreChanged: true,
      prefsChanged: true,
      appearanceChanged: true,
    })

    pass('Test 4: electron/ipc.ts hardens ui:response & normalized will-navigate URL checks and gates store:changed diffing')
  }

  // ---------------------------------------------------------------------------
  // Test 5: Decomposition, Pure Leaf, Zero readStore() & Architecture Boundaries
  // ---------------------------------------------------------------------------
  {
    const seat03Files = [
      'src/main/core-events.ts',
      'src/main/daemon.ts',
      'src/main/files.ts',
      'src/main/fs/path-guard.ts',
      'src/main/index.ts',
      'src/main/presentation.ts',
      'src/main/server.ts',
      'src/main/server-follow.ts',
      'src/main/ui.ts',
      'src/main/electron/tray.ts',
      'src/main/electron/ipc.ts',
      'src/main/electron/visual-render.ts',
      'src/preload/index.ts',
      'src/preload/native-webview.ts',
      'src/shared/snapshot-wire.ts',
    ]
    for (const rel of seat03Files) {
      const full = path.join(root, rel)
      assert.ok(fs.existsSync(full), `Expected Seat 03 file ${rel} to exist`)
      const text = fs.readFileSync(full, 'utf8')
      assert.equal(/\breadStore\s*\(/.test(text), false, `${rel} must use readStoreReadOnly(), never mutable readStore()`)
    }

    const indexLoc = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8').split('\n').length
    const serverLoc = fs.readFileSync(path.join(root, 'src/main/server.ts'), 'utf8').split('\n').length
    assert.ok(indexLoc <= 480, `Expected index.ts <= 480 LOC after decomposition, got ${indexLoc}`)
    assert.ok(serverLoc <= 480, `Expected server.ts <= 480 LOC after decomposition, got ${serverLoc}`)

    // path-guard.ts must remain a pure dependency leaf (zero relative imports)
    const pathGuardText = fs.readFileSync(path.join(root, 'src/main/fs/path-guard.ts'), 'utf8')
    assert.equal(
      /from\s+['"]\./.test(pathGuardText),
      false,
      'src/main/fs/path-guard.ts must remain a pure dependency leaf with zero relative imports',
    )

    const archOut = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
      cwd: root,
      encoding: 'utf8',
    })
    const parsedArch = JSON.parse(archOut)
    assert.deepEqual(parsedArch.after.cycles, [], 'Static import graph must have 0 cycles')

    pass(`Test 5: Seat 03 monoliths decomposed (index.ts=${indexLoc} LOC, server.ts=${serverLoc} LOC), 0 readStore(), pure path-guard leaf, and 0 runtime cycles`)
  }

  console.log(`\nSeat 03 Round 2 regression suite passed (${checks.length}/5 test groups).`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
