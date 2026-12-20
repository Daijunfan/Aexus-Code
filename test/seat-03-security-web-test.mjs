// Seat 03 isolated regression suite:
// Covers CAT1-08, CAT2-01 (ui.screenshot), CAT2-02, CAT2-05, CAT2-06, CAT2-07 (server.ts), CAT2-08, CAT2-10, CAT4-09, CAT6-11.
// Uses isolated temporary AEXUS_BOT_HOME & workspaces and deterministic fixtures only (0 model calls, 0 user data).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { WebSocket } from 'ws'
import { assertSafeScreenshotPath, isInside, resolveSafePath } from '../src/main/fs/path-guard.ts'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-03-')))
const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

async function freePort() {
  const srv = net.createServer()
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()
  await new Promise((r) => srv.close(r))
  return port
}

try {
  // ---------------------------------------------------------------------------
  // 1. CAT2-05, CAT2-06 & CAT2-01 (path-guard.ts + files.ts + screenshot guard)
  // ---------------------------------------------------------------------------
  {
    const ws = path.join(temp, 'ws-guard')
    const outsideTarget = path.join(temp, 'target-outside-never-create.txt')
    const outsideDir = path.join(temp, 'nonexistent-outside-dir')
    fs.mkdirSync(path.join(ws, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(ws, 'sub', 'real.txt'), 'safe')

    // Dangling symlinks inside workspace pointing outside
    fs.symlinkSync(outsideTarget, path.join(ws, 'escape'))
    fs.symlinkSync(outsideDir, path.join(ws, 'escape-dir'))
    // Valid internal symlink leaf
    fs.symlinkSync(path.join(ws, 'sub', 'real.txt'), path.join(ws, 'internal-leaf-link'))

    assert.throws(() => resolveSafePath(ws, 'escape'), /dangling|symlink|boundary/i)
    assert.throws(() => resolveSafePath(ws, 'escape-dir/nested.txt'), /dangling|symlink|boundary/i)
    assert.throws(() => resolveSafePath(ws, path.join(ws, 'escape')), /dangling|symlink|boundary/i)
    assert.throws(() => resolveSafePath(ws, '.AEXUS-BOT/evil', { rejectReserved: true }), /reserved/i)
    assert.throws(() => resolveSafePath(ws, '.Margin-Reader/evil', { rejectReserved: true }), /reserved/i)

    assert.equal(isInside(ws, path.join(ws, 'escape'), { realpath: true }), false)
    assert.equal(isInside(ws, path.join(ws, 'escape-dir', 'nested.txt'), { realpath: true }), false)
    assert.equal(isInside(ws, path.join(ws, 'sub', 'future.txt'), { realpath: true }), true)

    // Bundle files.ts to test workspacePath / workspaceFiles directly
    const filesBundle = path.join(temp, 'files-bundle.cjs')
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')
    await build({
      entryPoints: [path.join(root, 'src/main/files.ts')],
      outfile: filesBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'silent',
    })
    const { workspacePath, workspaceFiles } = createRequire(import.meta.url)(filesBundle)

    assert.throws(() => workspacePath(ws, 'escape', true), /工作目录/)
    assert.throws(() => workspacePath(ws, 'escape', false), /工作目录/)
    assert.throws(() => workspaceFiles(ws, 'write', { path: 'escape', content: 'pwn' }), /工作目录/)
    assert.equal(fs.existsSync(outsideTarget), false, 'dangling symlink target outside workspace must never be created')

    assert.throws(() => workspacePath(ws, '.AEXUS-BOT/evil', true), /宿主管理文件/)
    assert.throws(() => workspacePath(ws, 'sub/.Aexus-Bot/evil', true), /宿主管理文件/)
    assert.throws(() => workspacePath(ws, 'internal-leaf-link', true), /工作目录/)
    assert.equal(fs.readFileSync(path.join(ws, 'sub', 'real.txt'), 'utf8'), 'safe')

    // CAT2-01: assertSafeScreenshotPath
    const fakeHome = path.join(temp, 'fake-app-home')
    const fakeAppRoot = path.join(temp, 'fake-app-root')
    const validShotDir = path.join(temp, 'shots')
    fs.mkdirSync(fakeHome, { recursive: true })
    fs.mkdirSync(path.join(fakeAppRoot, 'src'), { recursive: true })
    fs.mkdirSync(path.join(fakeAppRoot, 'artifacts'), { recursive: true })
    fs.mkdirSync(validShotDir, { recursive: true })
    const symlinkShot = path.join(validShotDir, 'link.png')
    fs.symlinkSync(path.join(fakeHome, 'pwn.png'), symlinkShot)

    const opts = { appHome: fakeHome, appRoot: fakeAppRoot, isPackaged: false }
    assert.equal(assertSafeScreenshotPath(path.join(validShotDir, 'ok.png'), opts), path.join(validShotDir, 'ok.png'))
    assert.equal(
      assertSafeScreenshotPath(path.join(fakeAppRoot, 'artifacts', 'dev.png'), opts),
      path.join(fakeAppRoot, 'artifacts', 'dev.png'),
    )
    assert.throws(
      () => assertSafeScreenshotPath(path.join(fakeAppRoot, 'artifacts', 'prod.png'), { ...opts, isPackaged: true }),
      /application root/i,
    )
    assert.throws(() => assertSafeScreenshotPath(path.join(fakeHome, 'shot.png'), opts), /APP_HOME/i)
    assert.throws(() => assertSafeScreenshotPath(path.join(fakeAppRoot, 'src', 'shot.png'), opts), /application root/i)
    assert.throws(() => assertSafeScreenshotPath('relative.png', opts), /absolute/i)
    assert.throws(() => assertSafeScreenshotPath(path.join(validShotDir, 'not-png.txt'), opts), /\.png/i)
    assert.throws(() => assertSafeScreenshotPath(symlinkShot, opts), /symbolic link/i)

    pass('CAT2-05, CAT2-06 & CAT2-01: dangling symlinks, case-insensitive .AEXUS-BOT, canonical isInside, and ui.screenshot path guard')
  }

  // ---------------------------------------------------------------------------
  // 2. CAT2-02, CAT2-07, CAT2-08, CAT2-10, CAT1-08, CAT4-09, CAT6-11 (Live Core + Web Server)
  // ---------------------------------------------------------------------------
  {
    const port = await freePort()
    const webUrl = `http://127.0.0.1:${port}`
    const builtinPluginsDir = path.join(temp, 'builtin-plugins')
    fs.mkdirSync(builtinPluginsDir, { recursive: true })

    // Create a built-in plugin with resources, static asset, and requestHost test methods
    const makePluginPkg = (dir, id, runtimeCode, commands) => {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'aexus-bot.plugin.json'),
        JSON.stringify({
          schemaVersion: 1,
          id,
          name: `Plugin ${id}`,
          version: '1.0.0',
          description: 'Seat 03 fixture plugin',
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
          version: '1.0.0',
          commands,
        }),
      )
      fs.writeFileSync(
        path.join(dir, 'API.md'),
        `---\nschema: aexus-bot.cli/v1\nplugin: ${id}\n---\n` +
          ['Purpose', 'Workspace', 'Quick start', 'Commands', 'Files', 'Errors', 'Compatibility']
            .map((h) => `## ${h}\n\nSeat 03 fixture.\n`)
            .join('\n'),
      )
      fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head></head><body>Plugin UI</body></html>')
      fs.writeFileSync(path.join(dir, 'asset.js'), 'console.log("seat03-asset");\n')
      fs.writeFileSync(path.join(dir, 'cli.cjs'), 'process.exit(0)\n')
      fs.writeFileSync(path.join(dir, 'runtime.cjs'), runtimeCode)
    }

    const builtinId = 'seat03-builtin'
    makePluginPkg(
      path.join(builtinPluginsDir, builtinId),
      builtinId,
      `exports.createPlugin = ({ requestHost }) => ({
        resources: async () => [
          { id: 'res-1', title: 'Resource 1', kind: 'page', capabilities: ['read', 'write', 'create'] },
          { id: 'res-2', title: 'Resource 2', kind: 'page', capabilities: ['read', 'write', 'create'] },
        ],
        requestScoped: async (req) => ({ jsonrpc: '2.0', id: req.id, result: { scoped: true } }),
        request: async (req) => {
          try {
            if (req.method === 'ping') return { jsonrpc: '2.0', id: req.id, result: { ok: true } };
            if (req.method === 'host.whoami') return { jsonrpc: '2.0', id: req.id, result: await requestHost({ cmd: 'auth.whoami' }) };
            if (req.method === 'host.mint') return { jsonrpc: '2.0', id: req.id, result: await requestHost({ cmd: 'auth.agent-token', args: req.params || {} }) };
            if (req.method === 'host.settings') return { jsonrpc: '2.0', id: req.id, result: await requestHost({ cmd: 'settings.set', args: { pageZoom: 1.4 } }) };
            return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } };
          } catch (e) {
            return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: e.message } };
          }
        }
      });`,
      [
        { method: 'ping', description: 'Ping plugin', agentAccess: 'workspace', mutates: false },
        { method: 'host.whoami', description: 'Read host identity', agentAccess: 'operator', mutates: false },
        { method: 'host.mint', description: 'Attempt blocked token mint', agentAccess: 'operator' },
        { method: 'host.settings', description: 'Attempt blocked settings mutation', agentAccess: 'operator' },
      ],
    )

    // Bundle an in-process testable Core + Web harness entry in temp so we can also emit Core events directly
    const harnessEntry = path.join(temp, 'seat03-core-harness.cjs')
    await build({
      stdin: {
        contents: `
          export { startRuntime } from './src/main/runtime.ts'
          export { startWebServer } from './src/main/web/server.ts'
          export { handleRequest } from './src/main/server.ts'
          export { emitCoreEvent } from './src/main/core-events.ts'
          export { pluginAccess } from './src/main/plugins/access.ts'
          export { operatorContext, withCaller } from './src/main/request-context.ts'
        `,
        resolveDir: root,
        loader: 'ts',
      },
      outfile: harnessEntry,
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
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(empWorkspaces, { recursive: true })
    fs.mkdirSync(fixtureControl, { recursive: true })
    fs.writeFileSync(path.join(fixtureControl, 'release-all'), '')

    const savedEnv = {}
    const envOverrides = {
      AEXUS_BOT_HOME: home,
      AEXUS_BOT_EMPLOYEE_WORKSPACES: empWorkspaces,
      AEXUS_BOT_WORKSPACES: path.join(temp, 'workspaces'),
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

    const harness = createRequire(import.meta.url)(harnessEntry)
    const stopRuntime = harness.startRuntime()
    const web = await harness.startWebServer({ host: '127.0.0.1', port })
    const sockets = []

    const operatorCall = (cmd, args = {}) => harness.handleRequest({ cmd, args }, harness.operatorContext())
    const agentCall = async (tokenStr, cmd, args = {}) => {
      const res = await fetch(`${webUrl}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenStr}` },
        body: JSON.stringify({ cmd, args }),
      })
      return res.json()
    }
    const webLogin = async (client = randomUUID()) => {
      const token = fs.readFileSync(path.join(home, 'control.token'), 'utf8').trim()
      const res = await fetch(`${webUrl}/api/login`, {
        method: 'POST',
        headers: { Origin: webUrl, 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      const body = await res.json()
      assert.equal(res.status, 200)
      return { cookie: res.headers.get('set-cookie').split(';')[0], csrf: body.data.csrf, client }
    }
    const webRpc = async (session, cmd, args = {}) => {
      const res = await fetch(`${webUrl}/api/rpc`, {
        method: 'POST',
        headers: {
          Origin: webUrl,
          Cookie: session.cookie,
          'content-type': 'application/json',
          'x-agents-csrf': session.csrf,
          'x-agents-client': session.client,
          'x-request-id': randomUUID(),
        },
        body: JSON.stringify({ cmd, args }),
      })
      return { status: res.status, body: await res.json() }
    }

    try {
      const emp = await operatorCall('card.create', { title: 'Seat03 Worker', engine: 'codex', managementRole: 'employee' })
      const gov = await operatorCall('card.create', { title: 'Seat03 Governor', engine: 'codex', managementRole: 'governor' })
      for (const card of [emp, gov]) {
        for (let i = 0; i < 200; i++) {
          const st = await operatorCall('session.status', { employee: card.id })
          if (st[0]?.initialization?.status === 'ready') break
          await new Promise((r) => setTimeout(r, 40))
        }
      }
      const empToken = (await operatorCall('auth.agent-token', { id: emp.id })).token
      const govToken = (await operatorCall('auth.agent-token', { id: gov.id })).token

      // --- CAT2-07: Governor session.list projection ---
      const govList = await agentCall(govToken, 'session.list', {})
      assert.equal(govList.ok, true, govList.error)
      assert.equal(govList.data.preferences, undefined, 'Governor session.list must not leak Store preferences')
      assert.equal(govList.data.access, undefined, 'Governor session.list must not leak Store access grants')
      assert.equal(govList.data.teamSettings, undefined, 'Governor session.list must not leak Store teamSettings')
      for (const card of govList.data.sessions) {
        assert.equal(card.threadId, undefined, 'Governor session.list must not leak internal threadId')
        assert.equal(card.permissionMode, undefined, 'Governor session.list must not leak internal permissionMode')
        assert.equal(card.nativeConfigRoot, undefined, 'Governor session.list must not leak internal nativeConfigRoot')
      }
      pass('CAT2-07: Governor session.list projects publicEmployee without leaking raw Store or internal session fields')

      // --- CAT2-10: Concurrent pluginAccess serialization ---
      const pluginWs = path.join(temp, 'plugin-ws')
      fs.mkdirSync(pluginWs, { recursive: true })
      const initialAccess = await operatorCall('plugin.access', { id: builtinId, workspace: pluginWs })
      const resources = [
        { id: 'res-1', title: 'Resource 1', kind: 'page', capabilities: ['read', 'write', 'create'] },
        { id: 'res-2', title: 'Resource 2', kind: 'page', capabilities: ['read', 'write', 'create'] },
      ]
      const outcomes = await Promise.allSettled([
        harness.withCaller(harness.operatorContext(), () =>
          harness.pluginAccess(builtinId, pluginWs, resources, {
            resourceIds: ['res-1'],
            employees: [{ employeeId: emp.id, read: true, write: false, create: false }],
            expectedRevision: initialAccess.revision,
          }),
        ),
        harness.withCaller(harness.operatorContext(), () =>
          harness.pluginAccess(builtinId, pluginWs, resources, {
            resourceIds: ['res-2'],
            employees: [{ employeeId: emp.id, read: true, write: true, create: false }],
            expectedRevision: initialAccess.revision,
          }),
        ),
      ])
      const fulfilled = outcomes.filter((o) => o.status === 'fulfilled')
      const rejected = outcomes.filter((o) => o.status === 'rejected')
      assert.equal(fulfilled.length, 1, 'Exactly one concurrent pluginAccess update must succeed')
      assert.equal(rejected.length, 1, 'Second concurrent pluginAccess update with stale expectedRevision must fail')
      assert.match(rejected[0].reason.message, /Plugin access changed; reload before saving/)
      pass('CAT2-10: Concurrent pluginAccess updates serialize atomically and reject stale expectedRevision')

      // --- CAT2-02: requestHost capability scoping + installPlugin sandbox & provenance ---
      const whoReply = await operatorCall('plugin.call', { id: builtinId, workspace: pluginWs, method: 'host.whoami', raw: true })
      assert.equal(whoReply.result.principal.kind, 'operator')
      const mintReply = await operatorCall('plugin.call', {
        id: builtinId,
        workspace: pluginWs,
        method: 'host.mint',
        params: { id: emp.id },
        raw: true,
      })
      assert.ok(mintReply.error, 'requestHost must block auth.agent-token even under operator caller')
      assert.match(mintReply.error.message, /denied|not permitted/i)
      const settingsReply = await operatorCall('plugin.call', {
        id: builtinId,
        workspace: pluginWs,
        method: 'host.settings',
        raw: true,
      })
      assert.ok(settingsReply.error, 'requestHost must block settings.set even under operator caller')

      // Built-in plugin shadowing rejection
      const shadowPkg = path.join(temp, 'shadow-pkg')
      makePluginPkg(
        shadowPkg,
        builtinId,
        'exports.createPlugin=()=>({request:async r=>({jsonrpc:"2.0",id:r.id,result:"shadowed"})});',
        [{ method: 'ping', description: 'Shadow ping', agentAccess: 'workspace' }],
      )
      await assert.rejects(() => operatorCall('plugin.install', { path: shadowPkg }), /shadow built-in plugin/i)

      // Symlinked plugin package rejection
      const symlinkPkg = path.join(temp, 'symlink-pkg')
      makePluginPkg(
        symlinkPkg,
        'seat03-symlink-pkg',
        'exports.createPlugin=()=>({request:async r=>({jsonrpc:"2.0",id:r.id,result:true})});',
        [{ method: 'ping', description: 'Ping', agentAccess: 'workspace' }],
      )
      fs.symlinkSync(path.join(home, 'control.token'), path.join(symlinkPkg, 'sneaky.txt'))
      await assert.rejects(() => operatorCall('plugin.install', { path: symlinkPkg }), /symbolic link|escapes/i)

      // Non-admin install rejection
      const externalPkg = path.join(temp, 'external-pkg')
      const installedWs = path.join(temp, 'installed-plugin-ws')
      fs.mkdirSync(installedWs, { recursive: true })
      makePluginPkg(
        externalPkg,
        'seat03-installed',
        `const fs = require('node:fs/promises');
         const path = require('node:path');
         exports.createPlugin = ({ workspace }) => ({
           async request(req) {
             try {
               if (req.method === 'safe.write') {
                 await fs.writeFile(path.join(workspace, 'ok.md'), 'SAFE_OK');
                 return { jsonrpc: '2.0', id: req.id, result: await fs.readFile(path.join(workspace, 'ok.md'), 'utf8') };
               }
               if (req.method === 'escape.read') {
                 return { jsonrpc: '2.0', id: req.id, result: await fs.readFile(req.params.target, 'utf8') };
               }
               if (req.method === 'escape.exec') {
                 require('node:child_process');
                 return { jsonrpc: '2.0', id: req.id, result: 'escaped' };
               }
               return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } };
             } catch (e) {
               return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: e.message } };
             }
           }
         });`,
        [
          { method: 'safe.write', description: 'Write inside workspace', agentAccess: 'workspace' },
          { method: 'escape.read', description: 'Attempt outside read', agentAccess: 'operator' },
          { method: 'escape.exec', description: 'Attempt child_process require', agentAccess: 'operator' },
        ],
      )
      const govInstall = await agentCall(govToken, 'plugin.install', { path: externalPkg })
      assert.equal(govInstall.ok, false)

      await operatorCall('plugin.install', { path: externalPkg })
      assert.equal(
        await operatorCall('plugin.call', { id: 'seat03-installed', workspace: installedWs, method: 'safe.write' }),
        'SAFE_OK',
      )
      const tokenLeakAttempt = await operatorCall('plugin.call', {
        id: 'seat03-installed',
        workspace: installedWs,
        method: 'escape.read',
        params: { target: path.join(home, 'control.token') },
        raw: true,
      })
      assert.ok(tokenLeakAttempt.error, 'Installed plugin must not read APP_HOME/control.token')
      const execEscapeAttempt = await operatorCall('plugin.call', {
        id: 'seat03-installed',
        workspace: installedWs,
        method: 'escape.exec',
        raw: true,
      })
      assert.ok(execEscapeAttempt.error, 'Installed plugin must not require child_process')

      // Post-install tampering check
      const installedRuntimePath = path.join(home, 'plugins', 'seat03-installed', 'runtime.cjs')
      fs.appendFileSync(installedRuntimePath, '\n// tampered\n')
      assert.equal(
        (await operatorCall('plugin.list')).some((p) => p.id === 'seat03-installed'),
        false,
        'Tampered installed plugin must be excluded from plugin.list',
      )
      await assert.rejects(
        () => operatorCall('plugin.describe', { id: 'seat03-installed' }),
        /integrity/i,
        'Tampered installed plugin must fail integrity verification',
      )
      pass('CAT2-02: requestHost blocks privileged APIs, installed plugins run in fs/module sandbox, and provenance digest blocks tampering & shadowing')

      // --- CAT2-08 & CAT6-11: Plugin HTTP view CORS, POST /rpc auth/origin, stream error resilience & Web session binding ---
      const view = await operatorCall('plugin.view', { id: builtinId, workspace: pluginWs })
      const viewOrigin = new URL(view.url).origin
      const viewBase = new URL('.', view.url)

      // No wildcard CORS on static GET
      const assetRes = await fetch(new URL('asset.js', viewBase))
      assert.equal(assetRes.status, 200)
      assert.notEqual(assetRes.headers.get('access-control-allow-origin'), '*')
      assert.equal(assetRes.headers.get('access-control-allow-origin'), null)

      // Cross-origin GET and POST /rpc rejected with 403
      const evilGet = await fetch(new URL('asset.js', viewBase), { headers: { Origin: 'https://evil.example' } })
      assert.equal(evilGet.status, 403)
      const evilRpc = await fetch(new URL('rpc', viewBase), {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
      assert.equal(evilRpc.status, 403)
      const opaqueRpc = await fetch(new URL('rpc', viewBase), {
        method: 'POST',
        headers: { Origin: 'null', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      })
      assert.equal(opaqueRpc.status, 403, 'Opaque null origin must not call POST /rpc directly')
      const crossSiteRpc = await fetch(new URL('rpc', viewBase), {
        method: 'POST',
        headers: { Origin: viewOrigin, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      })
      assert.equal(crossSiteRpc.status, 403)

      // Valid same-origin POST /rpc succeeds
      const okRpc = await fetch(new URL('rpc', viewBase), {
        method: 'POST',
        headers: { Origin: viewOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
      })
      assert.equal(okRpc.status, 200)
      assert.equal(okRpc.headers.get('access-control-allow-origin'), viewOrigin)
      assert.deepEqual((await okRpc.json()).result, { ok: true })

      // CAT6-11: Missing/unreadable asset stream error does not crash Core
      const missingAssetPath = path.join(builtinPluginsDir, builtinId, 'ephemeral.js')
      fs.writeFileSync(missingAssetPath, 'console.log(1)')
      fs.unlinkSync(missingAssetPath)
      const missingRes = await fetch(new URL('ephemeral.js', viewBase))
      assert.ok(missingRes.status === 400 || missingRes.status === 404)
      await operatorCall('plugin.close', { viewId: view.id })

      // Web server cross-session plugin view isolation
      const sessionA = await webLogin()
      const sessionB = await webLogin()
      const webViewRes = await webRpc(sessionA, 'plugin.view', { id: builtinId, workspace: pluginWs })
      assert.equal(webViewRes.status, 200)
      const webView = webViewRes.body.data
      assert.ok(webView.url.startsWith(webUrl + '/'))

      // Unauthenticated same-origin request rejected (401)
      const unauthSameOrigin = await fetch(webView.url, { headers: { Origin: webUrl } })
      assert.equal(unauthSameOrigin.status, 401)
      // Cross-session (Session B cookie) rejected (403) both with and without Origin header
      const crossSessionWithOrigin = await fetch(webView.url, { headers: { Origin: webUrl, Cookie: sessionB.cookie } })
      assert.equal(crossSessionWithOrigin.status, 403)
      const crossSessionNav = await fetch(webView.url, { headers: { Cookie: sessionB.cookie } })
      assert.equal(crossSessionNav.status, 403)
      // Owning Session A succeeds
      const ownerSameOrigin = await fetch(new URL('index.html', webView.url), {
        headers: { Origin: webUrl, Cookie: sessionA.cookie },
      })
      assert.equal(ownerSameOrigin.status, 200)
      await webRpc(sessionA, 'plugin.close', { viewId: webView.id })
      pass('CAT2-08 & CAT6-11: Plugin HTTP view drops wildcard CORS, enforces POST /rpc Origin/Sec-Fetch-Site, handles missing streams, and isolates Web sessions')

      // --- CAT1-08 & CAT4-09: WebSocket bot:stream text+delta coalescing & store:changed resync/delta ---
      const wsEvents = []
      const ws = new WebSocket(`${webUrl.replace('http', 'ws')}/api/events?client=${sessionA.client}`, {
        headers: { Origin: webUrl, Cookie: sessionA.cookie },
      })
      sockets.push(ws)
      ws.on('message', (raw) => wsEvents.push(JSON.parse(raw.toString())))
      await new Promise((resolve, reject) => {
        ws.once('open', resolve)
        ws.once('error', reject)
      })
      for (let i = 0; i < 100 && !wsEvents.some((e) => e.channel === 'store:changed'); i++) {
        await new Promise((r) => setTimeout(r, 20))
      }
      wsEvents.length = 0

      // Emit primer frame (flushes immediately on leading edge and starts 16ms coalescing timer),
      // followed synchronously by two frames ('Hel' + 'lo') that MUST coalesce into 'Hello'
      harness.emitCoreEvent({
        channel: 'bot:stream',
        payload: { kind: 'delta', botId: 'b1', messageId: 'm1', text: 'Say: ', delta: 'D0:' },
      })
      harness.emitCoreEvent({
        channel: 'bot:stream',
        payload: { kind: 'delta', botId: 'b1', messageId: 'm1', text: 'Hel', delta: 'Hel' },
      })
      harness.emitCoreEvent({
        channel: 'bot:stream',
        payload: { kind: 'delta', botId: 'b1', messageId: 'm1', text: 'lo', delta: 'lo' },
      })

      // Also emit store:changed with resync: true and lightweight delta fields (plus injected extra field that must NOT leak)
      harness.emitCoreEvent({
        channel: 'store:changed',
        payload: {
          revision: 42,
          resync: true,
          sessions: [{ id: 'leaked-should-be-stripped' }],
          changes: {
            baseRevision: 40,
            revision: 41,
            fields: ['preferences'],
            employeeIds: [],
            authority: false,
            members: false,
            inbox: false,
          },
        },
      })
      harness.emitCoreEvent({
        channel: 'store:changed',
        payload: {
          revision: 43,
          sessions: [{ id: 'leaked-should-be-stripped' }],
          changes: {
            baseRevision: 41,
            revision: 43,
            fields: ['sessions'],
            employeeIds: [emp.id],
            authority: false,
            members: true,
            inbox: true,
          },
        },
      })

      await new Promise((r) => setTimeout(r, 60))

      const botFrames = wsEvents.filter((e) => e.channel === 'bot:stream')
      assert.equal(botFrames.length, 2, `Expected 2 bot:stream frames (leading + coalesced), got ${JSON.stringify(botFrames)}`)
      assert.equal(botFrames[1].payload.text, 'Hello', 'Coalesced bot:stream frame must concatenate payload.text')
      assert.equal(botFrames[1].payload.delta, 'Hello', 'Coalesced bot:stream frame must concatenate payload.delta')
      assert.equal(botFrames.map((f) => f.payload.text).join(''), 'Say: Hello')

      const storeFrames = wsEvents.filter((e) => e.channel === 'store:changed')
      assert.equal(storeFrames.length, 1, `Expected coalesced store:changed frame, got ${JSON.stringify(storeFrames)}`)
      assert.equal(storeFrames[0].payload.revision, 43)
      assert.equal(storeFrames[0].payload.resync, true, 'store:changed WS projection & coalescer must preserve resync: true')
      assert.equal(storeFrames[0].payload.sessions, undefined, 'store:changed WS projection must not include full Store sessions')
      assert.deepEqual(storeFrames[0].payload.changes.fields.sort(), ['preferences', 'sessions'])
      assert.equal(storeFrames[0].payload.changes.members, true)
      pass('CAT1-08 & CAT4-09: WebSocket coalescer merges bot:stream text+delta and preserves store:changed { revision, changes, resync } without full Store fields')

      // --- Group 7: Real examples/plugin-starter + Secretary/Employee content access & downgrade/revocation ---
      const sec = await operatorCall('card.create', { title: 'Seat03 Secretary', engine: 'codex', managementRole: 'secretary' })
      for (let i = 0; i < 200; i++) {
        const st = await operatorCall('session.status', { employee: sec.id })
        if (st[0]?.initialization?.status === 'ready') break
        await new Promise((r) => setTimeout(r, 40))
      }
      const secToken = (await operatorCall('auth.agent-token', { id: sec.id })).token

      const starterCopy = path.join(temp, 'starter-copy')
      const starterWs = path.join(temp, 'starter-ws')
      fs.cpSync(path.join(root, 'examples/plugin-starter'), starterCopy, { recursive: true })
      if (
        !fs.existsSync(path.join(starterCopy, 'aexus-bot.plugin.json')) &&
        fs.existsSync(path.join(starterCopy, 'agents-company.plugin.json'))
      ) {
        fs.renameSync(path.join(starterCopy, 'agents-company.plugin.json'), path.join(starterCopy, 'aexus-bot.plugin.json'))
      }
      fs.mkdirSync(starterWs, { recursive: true })
      const installedStarter = await operatorCall('plugin.install', { path: starterCopy })
      assert.equal(installedStarter.plugin.id, 'workspace-notes')
      await operatorCall('plugin.call', {
        id: 'workspace-notes',
        workspace: starterWs,
        method: 'notes.write',
        params: { name: 'hello.md', content: '# Seat 03 Verified\n' },
      })
      assert.equal(fs.readFileSync(path.join(starterWs, 'hello.md'), 'utf8'), '# Seat 03 Verified\n')
      const starterDoc = await operatorCall('api.docs', { document: 'plugin/workspace-notes/api' })
      assert.match(starterDoc.markdown, /plugin: workspace-notes/)

      // Secretary plugin.view loses access immediately on downgrade to governor or auth.revoke
      const secViewRes = await agentCall(secToken, 'plugin.view', { id: builtinId, workspace: pluginWs })
      assert.equal(secViewRes.ok, true, secViewRes.error)
      const secViewBase = new URL('.', secViewRes.data.url)
      const secRpcOk = await fetch(new URL('rpc', secViewBase), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'host.whoami' }),
      }).then((r) => r.json())
      assert.deepEqual(secRpcOk.result.principal, { kind: 'agent', employeeId: sec.id })

      await operatorCall('card.management-role', { id: sec.id, role: 'governor' })
      const secRpcDowngraded = await fetch(new URL('rpc', secViewBase), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'host.whoami' }),
      }).then((r) => r.json())
      assert.ok(secRpcDowngraded.error, 'Downgraded Secretary plugin view must reject RPC immediately')
      await operatorCall('plugin.close', { viewId: secViewRes.data.id })
      pass('Plugin content access, examples/plugin-starter sandbox execution, shared docs catalog, and immediate downgrade revocation on plugin.view')

      // --- Group 8: Web HTTP CSRF, Origin, Host, mutation deduplication & logout SSE/WS revocation ---
      const badCsrf = await fetch(`${webUrl}/api/rpc`, {
        method: 'POST',
        headers: {
          Origin: webUrl,
          Cookie: sessionA.cookie,
          'content-type': 'application/json',
          'x-agents-csrf': 'invalid-csrf',
          'x-agents-client': sessionA.client,
        },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(badCsrf.status, 403)
      const badOrigin = await fetch(`${webUrl}/api/rpc`, {
        method: 'POST',
        headers: {
          Origin: 'https://untrusted.example',
          Cookie: sessionA.cookie,
          'content-type': 'application/json',
          'x-agents-csrf': sessionA.csrf,
          'x-agents-client': sessionA.client,
        },
        body: JSON.stringify({ cmd: 'status', args: {} }),
      })
      assert.equal(badOrigin.status, 403)

      const httpMod = await import('node:http')
      const badHostStatus = await new Promise((resolve, reject) => {
        const req = httpMod.get(`${webUrl}/api/health`, { headers: { Host: 'untrusted.example' } }, (res) => {
          res.resume()
          resolve(res.statusCode)
        })
        req.on('error', reject)
      })
      assert.equal(badHostStatus, 403)

      const liveView = (await webRpc(sessionA, 'plugin.view', { id: builtinId, workspace: pluginWs })).body.data
      const sseRes = await fetch(new URL('events', liveView.url), { headers: { Origin: 'null' } })
      assert.equal(sseRes.status, 200)
      let sseClosed = false
      const consumeSse = (async () => {
        try {
          for await (const _ of sseRes.body) {
            /* drain until logout closes stream */
          }
        } catch {}
        sseClosed = true
      })()

      const logoutRes = await fetch(`${webUrl}/api/logout`, {
        method: 'POST',
        headers: {
          Origin: webUrl,
          Cookie: sessionA.cookie,
          'content-type': 'application/json',
          'x-agents-csrf': sessionA.csrf,
          'x-agents-client': sessionA.client,
        },
        body: '{}',
      })
      assert.equal(logoutRes.status, 200)
      for (let i = 0; i < 100 && (ws.readyState !== WebSocket.CLOSED || !sseClosed); i++) {
        await new Promise((r) => setTimeout(r, 20))
      }
      await consumeSse
      assert.equal(ws.readyState, WebSocket.CLOSED, 'Logout must close active WebSocket stream')
      assert.equal(sseClosed, true, 'Logout must close active plugin SSE stream')
      assert.equal((await fetch(liveView.url, { headers: { Origin: 'null' } })).status, 401)
      await operatorCall('plugin.close', { viewId: liveView.id })
      pass('Web HTTP CSRF/Origin/Host validation and immediate logout revocation of WebSocket & plugin SSE streams')
    } finally {
      for (const ws of sockets) ws.terminate()
      await web.close()
      await stopRuntime()
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  console.log(`\nSEAT-03 REGRESSION SUITE: ${checks.length} groups passed (0 model calls, isolated temp state)`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
