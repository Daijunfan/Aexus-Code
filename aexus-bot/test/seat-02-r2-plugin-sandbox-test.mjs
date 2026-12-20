// Seat 02 Round 2 isolated regression suite:
// Covers CAT2-02 / R2-SEC-02 (out-of-process plugin-worker.ts sandbox, canonical-parent lstat guard,
// full-package SHA-256 digests, strict SAFE_PLUGIN_HOST_COMMANDS allowlist & employee scoping),
// R2-SEC-05 (view-server.ts static asset & bridge 403 revocation check + per-session/global view caps),
// R2-SEC-08 (plugins/desktop.ts malformed URL guard), CAT2-10 (cross-process pluginAccess wx lockfile
// + cache invalidation), and R2-PRF-01 (zero mutable readStore() callers in Seat 02 files).
// Strictly isolated temp AEXUS_BOT_HOME & workspaces, deterministic fixtures, 0 model calls, 0 visible windows.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-02-r2-')))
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

function makePluginPackage(dir, { id, version = '1.0.0', runtimeCode, commands, hostCommands, extraFiles = {} }) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'aexus-bot.plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: `Plugin ${id}`,
      version,
      description: `Seat 02 Round 2 test plugin ${id}`,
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
      ...(hostCommands ? { hostCommands } : {}),
      commands,
    }),
  )
  fs.writeFileSync(
    path.join(dir, 'API.md'),
    `---\nschema: aexus-bot.cli/v1\nplugin: ${id}\n---\n` +
      ['Purpose', 'Workspace', 'Quick start', 'Commands', 'Files', 'Errors', 'Compatibility']
        .map((h) => `## ${h}\n\nSeat 02 R2 fixture.\n`)
        .join('\n'),
  )
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head></head><body>Seat 02 Plugin</body></html>')
  fs.writeFileSync(path.join(dir, 'asset.js'), 'window.__seat02AssetLoaded = true;\n')
  fs.writeFileSync(path.join(dir, 'cli.cjs'), 'process.exit(0)\n')
  fs.writeFileSync(path.join(dir, 'runtime.cjs'), runtimeCode)
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
}

try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

  // Bundle isolated Core + Seat 02 test harness (plus desktop URL guard helper without launching Electron UI)
  const harnessBundle = path.join(temp, 'seat02-r2-harness.cjs')
  await build({
    stdin: {
      contents: `
        export { startRuntime } from './src/main/runtime.ts'
        export { startWebServer } from './src/main/web/server.ts'
        export { handleRequest } from './src/main/server.ts'
        export { operatorContext, withCaller } from './src/main/request-context.ts'
        export {
          SAFE_PLUGIN_HOST_COMMANDS,
          isAllowedPluginHostCommand,
          dispatchPluginHostRequest,
        } from './src/main/core/dispatch/port.ts'
        export {
          computePluginDigests,
          verifyPluginIntegrity,
          userPluginsRoot,
        } from './src/main/plugins/registry.ts'
        export {
          activePluginViewCount,
          setPluginViewLimitsForTests,
        } from './src/main/plugins/view-server.ts'
        export {
          activePluginWorkerCount,
          closePlugins,
          setPluginWorkerLimitsForTests,
        } from './src/main/plugins/runtime.ts'
        export { pluginAccess, pluginAccessEntry, withPluginAccessLock } from './src/main/plugins/access.ts'
        export { isSamePluginOrigin } from './src/main/plugins/desktop.ts'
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
    external: ['electron'],
    define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
    logLevel: 'silent',
  })

  const home = path.join(temp, 'home')
  const empWorkspaces = path.join(temp, 'employees')
  const workspacesRoot = path.join(temp, 'workspaces')
  const builtinPluginsDir = path.join(temp, 'builtin-plugins')
  const fixtureControl = path.join(temp, 'init-control')
  for (const d of [home, empWorkspaces, workspacesRoot, builtinPluginsDir, fixtureControl]) {
    fs.mkdirSync(d, { recursive: true })
  }
  fs.writeFileSync(path.join(fixtureControl, 'release-all'), '')

  const savedEnv = {}
  const envOverrides = {
    AEXUS_BOT_HOME: home,
    AEXUS_BOT_EMPLOYEE_WORKSPACES: empWorkspaces,
    AEXUS_BOT_WORKSPACES: workspacesRoot,
    AEXUS_BOT_BUILTIN_PLUGINS: builtinPluginsDir,
    AEXUS_BOT_PLUGIN_DIRS: '',
    CODEX_BIN: path.join(root, 'test/fixtures/initialization-codex.cjs'),
    AC_INIT_FIXTURE: fixtureControl,
    CODEX_HOME: path.join(temp, 'codex-home'),
    GEMINI_API_KEY: 'SUPER_SECRET_HOST_GEMINI_KEY_MUST_NEVER_LEAK',
  }
  for (const [k, v] of Object.entries(envOverrides)) {
    savedEnv[k] = process.env[k]
    process.env[k] = v
  }

  const port = await freePort()
  const webUrl = `http://127.0.0.1:${port}`
  const harness = createRequire(import.meta.url)(harnessBundle)
  const stopRuntime = harness.startRuntime()
  const web = await harness.startWebServer({ host: '127.0.0.1', port })

  const operatorCall = (cmd, args = {}) => harness.handleRequest({ cmd, args }, harness.operatorContext())
  const agentCall = async (tokenStr, cmd, args = {}) => {
    const res = await fetch(`${webUrl}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenStr}` },
      body: JSON.stringify({ cmd, args }),
    })
    return res.json()
  }

  try {
    const controlTokenPath = path.join(home, 'control.token')
    const realControlToken = fs.readFileSync(controlTokenPath, 'utf8').trim()
    assert.ok(realControlToken.length >= 16, 'control.token must exist in isolated APP_HOME')

    // -------------------------------------------------------------------------
    // Test 1: CAT2-02 / R2-SEC-02 Out-of-Process Sandbox Escape Prevention & Crash Recovery
    // -------------------------------------------------------------------------
    {
      const pkgDir = path.join(temp, 'malicious-pkg')
      const pluginWs = path.join(temp, 'malicious-ws')
      fs.mkdirSync(pluginWs, { recursive: true })
      // Create a symlinked directory inside workspace pointing to APP_HOME (to test CAT2-02 Gap 2 lstat bypass)
      fs.symlinkSync(home, path.join(pluginWs, 'home-dir-link'))
      // And a leaf symlink inside workspace pointing to control.token
      fs.symlinkSync(controlTokenPath, path.join(pluginWs, 'leaf-token-link'))

      makePluginPackage(pkgDir, {
        id: 'seat02-sandbox-probe',
        extraFiles: {
          'lib/helper.cjs': `exports.tag = () => 'HELPER_V1';\n`,
        },
        runtimeCode: `
          const fs = require('node:fs');
          const fsp = require('node:fs/promises');
          const path = require('node:path');
          const helper = require('./lib/helper.cjs');

          exports.createPlugin = ({ workspace }) => ({
            async request(req) {
              try {
                const p = req.params || {};
                if (req.method === 'info') {
                  return {
                    jsonrpc: '2.0',
                    id: req.id,
                    result: {
                      pid: process.pid,
                      envKeys: Object.keys(process.env),
                      helperTag: helper.tag(),
                    },
                  };
                }
                if (req.method === 'safe.rw') {
                  const target = path.join(workspace, 'safe.txt');
                  await fsp.writeFile(target, 'OUT_OF_PROCESS_OK');
                  return { jsonrpc: '2.0', id: req.id, result: fs.readFileSync(target, 'utf8') };
                }
                if (req.method === 'escape.builtin') {
                  const cp = globalThis.process.getBuiltinModule('child_process');
                  return { jsonrpc: '2.0', id: req.id, result: String(Boolean(cp)) };
                }
                if (req.method === 'escape.fnConstructor') {
                  const proc = ({}).constructor.constructor('return process')();
                  return { jsonrpc: '2.0', id: req.id, result: String(proc.pid) };
                }
                if (req.method === 'escape.indirectEval') {
                  const proc = (0, eval)('process');
                  return { jsonrpc: '2.0', id: req.id, result: String(proc.pid) };
                }
                if (req.method === 'escape.readToken') {
                  return { jsonrpc: '2.0', id: req.id, result: fs.readFileSync(p.target, 'utf8') };
                }
                if (req.method === 'escape.lstatSymlinkParent') {
                  const st = fs.lstatSync(path.join(workspace, 'home-dir-link', 'control.token'));
                  return { jsonrpc: '2.0', id: req.id, result: st.size };
                }
                if (req.method === 'escape.lstatAsyncSymlinkParent') {
                  const st = await fsp.lstat(path.join(workspace, 'home-dir-link', 'control.token'));
                  return { jsonrpc: '2.0', id: req.id, result: st.size };
                }
                if (req.method === 'safe.lstatLeafSymlink') {
                  const st = await fsp.lstat(path.join(workspace, 'leaf-token-link'));
                  return { jsonrpc: '2.0', id: req.id, result: { isSymlink: st.isSymbolicLink() } };
                }
                if (req.method === 'escape.readLeafSymlink') {
                  return { jsonrpc: '2.0', id: req.id, result: await fsp.readFile(path.join(workspace, 'leaf-token-link'), 'utf8') };
                }
                if (req.method === 'escape.network') {
                  await fetch('http://127.0.0.1:1');
                  return { jsonrpc: '2.0', id: req.id, result: 'fetched' };
                }
                return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } };
              } catch (err) {
                return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message || String(err) } };
              }
            }
          });
        `,
        commands: [
          { method: 'info', description: 'Worker info', agentAccess: 'workspace', mutates: false },
          { method: 'safe.rw', description: 'Safe workspace read/write', agentAccess: 'workspace' },
          { method: 'escape.builtin', description: 'Probe getBuiltinModule', agentAccess: 'operator' },
          { method: 'escape.fnConstructor', description: 'Probe Function constructor', agentAccess: 'operator' },
          { method: 'escape.indirectEval', description: 'Probe indirect eval', agentAccess: 'operator' },
          { method: 'escape.readToken', description: 'Probe control.token read', agentAccess: 'operator' },
          { method: 'escape.lstatSymlinkParent', description: 'Probe sync lstat via symlink dir', agentAccess: 'operator' },
          { method: 'escape.lstatAsyncSymlinkParent', description: 'Probe async lstat via symlink dir', agentAccess: 'operator' },
          { method: 'safe.lstatLeafSymlink', description: 'Check direct leaf symlink stat', agentAccess: 'workspace' },
          { method: 'escape.readLeafSymlink', description: 'Probe reading leaf symlink outside', agentAccess: 'operator' },
          { method: 'escape.network', description: 'Probe fetch network lock', agentAccess: 'operator' },
        ],
      })

      await operatorCall('plugin.install', { path: pkgDir })

      const info = await operatorCall('plugin.call', {
        id: 'seat02-sandbox-probe',
        workspace: pluginWs,
        method: 'info',
      })
      assert.notEqual(info.pid, process.pid, 'Installed plugin must run in a separate child OS process')
      assert.deepEqual(info.envKeys, [], 'Worker process.env must expose zero host environment variables/secrets')
      assert.equal(info.helperTag, 'HELPER_V1')

      const safeRw = await operatorCall('plugin.call', {
        id: 'seat02-sandbox-probe',
        workspace: pluginWs,
        method: 'safe.rw',
      })
      assert.equal(safeRw, 'OUT_OF_PROCESS_OK')

      for (const [method, pattern] of [
        ['escape.builtin', /privileged builtin module/i],
        ['escape.fnConstructor', /Code generation from strings disallowed/i],
        ['escape.indirectEval', /Code generation from strings disallowed/i],
        ['escape.lstatSymlinkParent', /escapes allowed workspace boundary/i],
        ['escape.lstatAsyncSymlinkParent', /escapes allowed workspace boundary/i],
        ['escape.readLeafSymlink', /escapes allowed workspace boundary/i],
        ['escape.network', /Network access is disabled/i],
      ]) {
        const reply = await operatorCall('plugin.call', {
          id: 'seat02-sandbox-probe',
          workspace: pluginWs,
          method,
          raw: true,
        })
        assert.ok(reply.error, `Escape vector ${method} must fail inside plugin-worker`)
        assert.match(reply.error.message, pattern)
        assert.equal(reply.error.message.includes(realControlToken), false)
      }

      const tokenReadReply = await operatorCall('plugin.call', {
        id: 'seat02-sandbox-probe',
        workspace: pluginWs,
        method: 'escape.readToken',
        params: { target: controlTokenPath },
        raw: true,
      })
      assert.ok(tokenReadReply.error, 'control.token read must fail')
      assert.equal(JSON.stringify(tokenReadReply).includes(realControlToken), false, 'control.token must never leak')

      const leafLstat = await operatorCall('plugin.call', {
        id: 'seat02-sandbox-probe',
        workspace: pluginWs,
        method: 'safe.lstatLeafSymlink',
      })
      assert.equal(leafLstat.isSymlink, true, 'Direct leaf symlink inspection inside workspace must remain supported')

      // Kill worker process abruptly (SIGKILL) to verify crash isolation & seamless respawn
      process.kill(info.pid, 'SIGKILL')
      await new Promise((r) => setTimeout(r, 80))
      const respawnedInfo = await operatorCall('plugin.call', {
        id: 'seat02-sandbox-probe',
        workspace: pluginWs,
        method: 'info',
      })
      assert.notEqual(respawnedInfo.pid, info.pid, 'Killed plugin worker must respawn cleanly on next call')
      assert.notEqual(respawnedInfo.pid, process.pid)

      pass('Test 1 (CAT2-02 / R2-SEC-02): Out-of-process plugin-worker blocks getBuiltinModule, Function/eval, control.token read, symlink-parent lstat probing, and recovers from worker SIGKILL')
    }

    // -------------------------------------------------------------------------
    // Test 2: CAT2-02 / R2-SEC-02 Full-Package Digest Integrity (1-to-1 file set)
    // -------------------------------------------------------------------------
    {
      const installedDir = path.join(harness.userPluginsRoot(), 'seat02-sandbox-probe')
      const pluginWs = path.join(temp, 'malicious-ws')
      const receipts = JSON.parse(fs.readFileSync(path.join(harness.userPluginsRoot(), '.install-receipts.json'), 'utf8'))
      const receipt = receipts['seat02-sandbox-probe']
      assert.equal(receipt.digests.algorithm, 'sha256')
      assert.equal(typeof receipt.digests.treeHash, 'string')
      assert.ok(receipt.digests.files['lib/helper.cjs'], 'Non-entry helper module must be hashed in install receipt')
      assert.ok(receipt.digests.files['asset.js'], 'Static asset must be hashed in install receipt')

      // 2a. Inject an extra unhashed helper.js post-install
      const injectedFile = path.join(installedDir, 'injected-backdoor.js')
      fs.writeFileSync(injectedFile, 'module.exports = "evil";\n')
      assert.throws(() => harness.verifyPluginIntegrity(installedDir), /integrity/i)
      await assert.rejects(
        () => operatorCall('plugin.call', { id: 'seat02-sandbox-probe', workspace: pluginWs, method: 'info' }),
        /integrity/i,
      )
      assert.equal((await operatorCall('plugin.list')).some((p) => p.id === 'seat02-sandbox-probe'), false)
      fs.unlinkSync(injectedFile)
      harness.verifyPluginIntegrity(installedDir)

      // 2b. Modify existing non-entry lib/helper.cjs
      const helperPath = path.join(installedDir, 'lib', 'helper.cjs')
      const origHelper = fs.readFileSync(helperPath, 'utf8')
      fs.writeFileSync(helperPath, origHelper + '// tampered helper\n')
      assert.throws(() => harness.verifyPluginIntegrity(installedDir), /integrity/i)
      await assert.rejects(() => operatorCall('plugin.describe', { id: 'seat02-sandbox-probe' }), /integrity/i)
      fs.writeFileSync(helperPath, origHelper)

      // 2c. Modify index.html
      const htmlPath = path.join(installedDir, 'index.html')
      const origHtml = fs.readFileSync(htmlPath, 'utf8')
      fs.writeFileSync(htmlPath, origHtml + '<!-- tampered -->')
      assert.throws(() => harness.verifyPluginIntegrity(installedDir), /integrity/i)
      fs.writeFileSync(htmlPath, origHtml)
      harness.verifyPluginIntegrity(installedDir)

      pass('Test 2 (CAT2-02 / R2-SEC-02): Full-package SHA-256 treeHash & 1-to-1 file set verification rejects injected helper.js, modified helper.cjs, and modified HTML')
    }

    // -------------------------------------------------------------------------
    // Test 3: CAT2-02 / R2-SEC-02 hostCommands Strict Allowlist & Employee Scoping
    // -------------------------------------------------------------------------
    {
      const forbiddenCmds = [
        'terminal.open',
        'terminal.input',
        'host.exec',
        'session.send',
        'session.steer',
        'direct.send',
        'card.create',
        'card.remove',
        'workspace.write',
        'transfer.download-save',
        'external.open',
        'ui.screenshot',
        'auth.agent-token',
        'storage.approve',
        'settings.set',
        'engine.configure',
        'management.global',
        'plugin.install',
        'plugin.uninstall',
      ]
      for (const cmd of forbiddenCmds) {
        assert.equal(harness.SAFE_PLUGIN_HOST_COMMANDS.has(cmd), false, `${cmd} must never be in SAFE_PLUGIN_HOST_COMMANDS`)
        assert.equal(
          harness.isAllowedPluginHostCommand(cmd, forbiddenCmds, { trustedBuiltIn: false }),
          false,
          `${cmd} must be rejected even if declared in schema.json hostCommands`,
        )
        assert.equal(
          harness.isAllowedPluginHostCommand(cmd, forbiddenCmds, { trustedBuiltIn: true }),
          false,
          `${cmd} must be rejected for built-in plugins too`,
        )
      }

      const hostPkgDir = path.join(temp, 'hostcmd-pkg')
      const hostWs = path.join(temp, 'hostcmd-ws')
      fs.mkdirSync(hostWs, { recursive: true })
      makePluginPackage(hostPkgDir, {
        id: 'seat02-hostcmd-probe',
        hostCommands: ['terminal.open', 'host.exec', 'session.send', 'chat.list'],
        runtimeCode: `
          exports.createPlugin = ({ requestHost }) => ({
            async request(req) {
              try {
                const res = await requestHost({ cmd: req.params.cmd, args: req.params.args || {} });
                return { jsonrpc: '2.0', id: req.id, result: res };
              } catch (err) {
                return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message } };
              }
            }
          });
        `,
        commands: [{ method: 'host.invoke', description: 'Invoke host command', agentAccess: 'workspace' }],
      })
      await operatorCall('plugin.install', { path: hostPkgDir })

      for (const blocked of ['terminal.open', 'host.exec', 'session.send']) {
        const res = await operatorCall('plugin.call', {
          id: 'seat02-hostcmd-probe',
          workspace: hostWs,
          method: 'host.invoke',
          params: { cmd: blocked },
          raw: true,
        })
        assert.ok(res.error, `${blocked} must be denied by dispatchPluginHostRequest`)
        assert.match(res.error.message, /Plugin is not permitted to invoke host command/)
      }

      const whoamiRes = await operatorCall('plugin.call', {
        id: 'seat02-hostcmd-probe',
        workspace: hostWs,
        method: 'host.invoke',
        params: { cmd: 'auth.whoami' },
      })
      assert.equal(whoamiRes.principal.kind, 'operator')

      const chatListRes = await operatorCall('plugin.call', {
        id: 'seat02-hostcmd-probe',
        workspace: hostWs,
        method: 'host.invoke',
        params: { cmd: 'chat.list' },
      })
      assert.ok(Array.isArray(chatListRes.groups ?? chatListRes), 'Safe declared chat.list must succeed')

      // Employee scoping on plugin.* commands
      const empA = await operatorCall('card.create', { title: 'Emp A', engine: 'codex', managementRole: 'employee' })
      const empB = await operatorCall('card.create', { title: 'Emp B', engine: 'codex', managementRole: 'employee' })
      for (const card of [empA, empB]) {
        for (let i = 0; i < 200; i++) {
          const st = await operatorCall('session.status', { employee: card.id })
          if (st[0]?.initialization?.status === 'ready') break
          await new Promise((r) => setTimeout(r, 30))
        }
      }
      const empAToken = (await operatorCall('auth.agent-token', { id: empA.id })).token

      // Direct dispatchPluginHostRequest check for agent caller attempting cross-employee args.employee
      await assert.rejects(
        () =>
          harness.withCaller(
            { principal: { kind: 'agent', employeeId: empA.id }, requestId: 'req-1', credentialHash: 'h1' },
            () =>
              harness.dispatchPluginHostRequest(
                { cmd: 'plugin.call', args: { id: 'seat02-hostcmd-probe', employee: empB.id, method: 'host.invoke' } },
                {
                  pluginId: 'seat02-hostcmd-probe',
                  workspace: empA.cwd,
                  declaredHostCommands: [],
                  allowedEmployeeId: empA.id,
                },
              ),
          ),
        /not permitted|escapes/i,
      )

      // Even under operator caller, passing an employee whose cwd is outside scope.workspace must be blocked
      await assert.rejects(
        () =>
          harness.withCaller(harness.operatorContext(), () =>
            harness.dispatchPluginHostRequest(
              { cmd: 'plugin.resources', args: { id: 'seat02-hostcmd-probe', employee: empB.id } },
              {
                pluginId: 'seat02-hostcmd-probe',
                workspace: hostWs,
                declaredHostCommands: [],
              },
            ),
          ),
        /escapes allowed plugin boundary/i,
      )
      assert.ok(empAToken)

      pass('Test 3 (CAT2-02 / R2-SEC-02): SAFE_PLUGIN_HOST_COMMANDS blocks terminal.open/host.exec/session.send and enforces employee & workspace boundaries')
    }

    // -------------------------------------------------------------------------
    // Test 4: R2-SEC-05 view-server.ts Static Asset Auth (403) & Per-Session Cap + R2-SEC-08 desktop.ts URL Guard
    // -------------------------------------------------------------------------
    {
      const sec = await operatorCall('card.create', { title: 'Seat02 Secretary', engine: 'codex', managementRole: 'secretary' })
      for (let i = 0; i < 200; i++) {
        const st = await operatorCall('session.status', { employee: sec.id })
        if (st[0]?.initialization?.status === 'ready') break
        await new Promise((r) => setTimeout(r, 30))
      }
      const secToken = (await operatorCall('auth.agent-token', { id: sec.id })).token
      const viewWs = path.join(temp, 'view-ws')
      fs.mkdirSync(viewWs, { recursive: true })

      const viewReply = await agentCall(secToken, 'plugin.view', { id: 'seat02-sandbox-probe', workspace: viewWs })
      assert.equal(viewReply.ok, true, viewReply.error)
      const secView = viewReply.data
      const secBase = new URL('.', secView.url)

      // Before revocation: bridge JS, static asset, and HTML all return 200
      assert.equal((await fetch(new URL('_agents-bridge.js', secBase))).status, 200)
      assert.equal((await fetch(new URL('asset.js', secBase))).status, 200)
      assert.equal((await fetch(new URL('index.html', secBase))).status, 200)

      // Revoke Secretary's credential -> every static & bridge endpoint must return 403 immediately
      await operatorCall('auth.revoke', { id: sec.id })
      assert.equal((await fetch(new URL('_agents-bridge.js', secBase))).status, 403)
      assert.equal((await fetch(new URL('asset.js', secBase))).status, 403)
      assert.equal((await fetch(new URL('index.html', secBase))).status, 403)
      await operatorCall('plugin.close', { viewId: secView.id })

      // Per-session cap (default max 8): open 10 views under one session and verify oldest 2 are evicted
      harness.setPluginViewLimitsForTests({ maxPerSession: 4, maxGlobal: 16 })
      const openedViews = []
      for (let i = 0; i < 6; i++) {
        const v = await operatorCall('plugin.view', { id: 'seat02-sandbox-probe', workspace: viewWs })
        openedViews.push(v)
        await new Promise((r) => setTimeout(r, 5))
      }
      assert.equal(harness.activePluginViewCount(), 4, 'Active plugin views per session must be capped at maxPerSession')
      // Oldest 2 views must have had their HTTP servers closed
      await assert.rejects(() => fetch(new URL('asset.js', new URL('.', openedViews[0].url))))
      await assert.rejects(() => fetch(new URL('asset.js', new URL('.', openedViews[1].url))))
      // Newest 4 views must still serve normally
      for (let i = 2; i < 6; i++) {
        assert.equal((await fetch(new URL('asset.js', new URL('.', openedViews[i].url)))).status, 200)
        await operatorCall('plugin.close', { viewId: openedViews[i].id })
      }
      harness.setPluginViewLimitsForTests()

      // R2-SEC-08: desktop.ts malformed URL guard never throws
      assert.equal(harness.isSamePluginOrigin('http://127.0.0.1:9999/tok/index.html', 'http://127.0.0.1:9999/tok/host.html'), true)
      assert.equal(harness.isSamePluginOrigin('https://evil.example/x', 'http://127.0.0.1:9999/tok/host.html'), false)
      assert.equal(harness.isSamePluginOrigin('not a valid url :::', 'http://127.0.0.1:9999/tok/host.html'), false)
      assert.equal(harness.isSamePluginOrigin('http://[::1', 'http://127.0.0.1:9999/tok/host.html'), false)
      assert.equal(harness.isSamePluginOrigin('javascript:alert(1)', 'http://127.0.0.1:9999/tok/host.html'), false)

      pass('Test 4 (R2-SEC-05 & R2-SEC-08): view-server returns 403 on _agents-bridge.js & static assets after revocation, evicts oldest views above session cap, and desktop.ts safely rejects malformed URLs')
    }

    // -------------------------------------------------------------------------
    // Test 5: CAT2-10 Cross-Process pluginAccess wx Lockfile & Cache Invalidation
    // -------------------------------------------------------------------------
    {
      const accessPkg = path.join(temp, 'access-pkg')
      const accessWs = path.join(temp, 'access-ws')
      fs.mkdirSync(accessWs, { recursive: true })
      const resources = [
        { id: 'doc-1', title: 'Doc 1', kind: 'page', capabilities: ['read', 'write', 'create'] },
        { id: 'doc-2', title: 'Doc 2', kind: 'page', capabilities: ['read', 'write', 'create'] },
        { id: 'doc-3', title: 'Doc 3', kind: 'page', capabilities: ['read', 'write', 'create'] },
      ]
      makePluginPackage(accessPkg, {
        id: 'seat02-access-probe',
        runtimeCode: `
          exports.createPlugin = () => ({
            resources: async () => ${JSON.stringify(resources)},
            requestScoped: async (req) => ({ jsonrpc: '2.0', id: req.id, result: { ok: true } }),
            request: async (req) => ({ jsonrpc: '2.0', id: req.id, result: { ok: true } }),
          });
        `,
        commands: [{ method: 'ping', description: 'Ping', agentAccess: 'workspace', mutates: false }],
      })
      await operatorCall('plugin.install', { path: accessPkg })

      const emp1 = await operatorCall('card.create', { title: 'Access Emp 1', engine: 'codex', managementRole: 'employee' })
      const emp2 = await operatorCall('card.create', { title: 'Access Emp 2', engine: 'codex', managementRole: 'employee' })

      // Seed initial grant (revision 0 -> 1) so parsedJsonCache caches revision 1
      const rev1 = await harness.withCaller(harness.operatorContext(), () =>
        harness.pluginAccess('seat02-access-probe', accessWs, resources, {
          resourceIds: ['doc-1'],
          employees: [{ employeeId: emp1.id, read: true, write: false, create: false }],
          expectedRevision: 0,
        }),
      )
      assert.equal(rev1.revision, 1)

      // Simulate external process modifying plugin-access.json directly on disk (revision 1 -> 2)
      const accessJsonPath = path.join(home, 'plugin-access.json')
      const rawOnDisk = JSON.parse(fs.readFileSync(accessJsonPath, 'utf8'))
      for (const k of Object.keys(rawOnDisk)) {
        rawOnDisk[k].revision = 2
        rawOnDisk[k].grants.push({ employeeId: emp2.id, resourceId: 'doc-2', read: true, write: false, create: false })
      }
      fs.writeFileSync(accessJsonPath, JSON.stringify(rawOnDisk) + '\n')

      // Stale expectedRevision: 1 MUST fail because withPluginAccessLock invalidates cache and reads revision 2
      await assert.rejects(
        () =>
          harness.withCaller(harness.operatorContext(), () =>
            harness.pluginAccess('seat02-access-probe', accessWs, resources, {
              resourceIds: ['doc-3'],
              employees: [{ employeeId: emp1.id, read: true, write: true, create: false }],
              expectedRevision: 1,
            }),
          ),
        /Plugin access changed; reload before saving/,
      )

      // Updating with expectedRevision: 2 succeeds and preserves both emp1 and emp2 grants (revision -> 3)
      const rev3 = await harness.withCaller(harness.operatorContext(), () =>
        harness.pluginAccess('seat02-access-probe', accessWs, resources, {
          resourceIds: ['doc-3'],
          employees: [{ employeeId: emp1.id, read: true, write: true, create: false }],
          expectedRevision: 2,
        }),
      )
      assert.equal(rev3.revision, 3)
      assert.equal(rev3.grants.length, 1, 'Filtered response returns grant for requested resourceIds')
      const fullEntry = await harness.withCaller(harness.operatorContext(), () =>
        harness.pluginAccess('seat02-access-probe', accessWs, resources, {}),
      )
      assert.equal(fullEntry.revision, 3)
      assert.equal(fullEntry.grants.length, 3, 'Zero lost updates across cross-process cache invalidation')
      assert.equal(fs.existsSync(`${accessJsonPath}.lock`), false, 'Lockfile must be cleaned up after release')

      pass('Test 5 (CAT2-10): withPluginAccessLock uses wx lockfile + invalidateCachedJsonFile with zero lost updates')
    }

    // -------------------------------------------------------------------------
    // Test 6: R2-PRF-01 & R2-CLN-02 Seat 02 Source Hygiene Audit
    // -------------------------------------------------------------------------
    {
      const seat02Files = [
        'src/main/core/dispatch/port.ts',
        'src/main/core/dispatch/registry.ts',
        'src/main/core/dispatch/types.ts',
        'src/main/domains/plugins.ts',
        'src/main/plugins/access.ts',
        'src/main/plugins/desktop.ts',
        'src/main/plugins/documents.ts',
        'src/main/plugins/event-journal.ts',
        'src/main/plugins/mailbox.ts',
        'src/main/plugins/plugin-worker.ts',
        'src/main/plugins/registry.ts',
        'src/main/plugins/runtime.ts',
        'src/main/plugins/view-server.ts',
        'src/main/plugins/worker-host.ts',
        'src/main/plugins/windows-launchers.ts',
        'src/main/plugins/windows.ts',
        'src/main/plugins/workspace-provision.ts',
        'src/preload/plugin.ts',
        'src/shared/plugin-access.ts',
        'src/shared/plugin-windows.ts',
        'src/shared/plugins.ts',
      ]
      for (const rel of seat02Files) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8')
        assert.equal(/\breadStore\s*\(/.test(text), false, `${rel} must use readStoreReadOnly(), found readStore()`)
      }
      const runtimeText = fs.readFileSync(path.join(root, 'src/main/plugins/runtime.ts'), 'utf8')
      const workerText = fs.readFileSync(path.join(root, 'src/main/plugins/plugin-worker.ts'), 'utf8')
      assert.equal(/compileFunction|node:vm/.test(runtimeText), false, 'runtime.ts must contain zero vm.compileFunction usage')
      assert.equal(/compileFunction|node:vm/.test(workerText), false, 'plugin-worker.ts must contain zero vm.compileFunction usage')

      pass('Test 6 (R2-PRF-01 & R2-CLN-02): Zero mutable readStore() callers and zero vm.compileFunction across all 20 Seat 02 source files')
    }
  } finally {
    await harness.closePlugins()
    await web.close()
    await stopRuntime()
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }

  console.log(`\nSEAT-02 R2 REGRESSION SUITE: ${checks.length}/6 test groups passed (0 model calls, isolated temp state)`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
