// Seat 02 Round 4 isolated regression suite (R4-SEC-02 & R4-SEC-03):
// 1. R4-SEC-02: Eliminates ambient `latestCallerContext` retention in `worker-host.ts`.
//    - Delayed `setTimeout` / background `requestHost` calls after an Operator RPC finishes fail closed
//      (`Plugin host request requires an active caller context`) and never execute `chat.create` or `view.open`.
//    - Active in-flight `requestHost` calls (`parentId` in live `pendingCalls`) succeed under each caller's
//      own `RequestContext` (Operator, Secretary, scoped Employee with `allowedEmployeeId` enforced, and concurrent callers).
// 2. R4-SEC-03: Prevents untrusted `source-location.json` from poisoning `pluginWorkspaceBase` / `workspaceBase`.
//    - `installPlugin` strips `source-location.json` from untrusted plugin packages.
//    - `pluginWorkspaceBase` ignores `source-location.json` for user-installed and external `AEXUS_BOT_PLUGIN_DIRS` plugins
//      (even when pre-seeded on disk with valid SHA-256 receipts and `AEXUS_BOT_WORKSPACES` unset), never exposing
//      `os.homedir()` or external directories via `workspaceBase` or `--allow-fs-read` / `--allow-fs-write`.
//    - `pluginRuntime` enforces canonical `workspaceBase` containment inside `AEXUS_BOT_WORKSPACES || APP_HOME/workspaces`
//      for isolated workers while preserving `source-location.json` compatibility for trusted built-in plugins.
// Strictly isolated temp `AEXUS_BOT_HOME`, deterministic fixtures, 0 billed model calls, 0 visible windows.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r4-02-')))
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

function makePluginPackage(
  dir,
  { id, version = '1.0.0', workspaceDirectory, runtimeCode, commands, hostCommands, extraFiles = {} },
) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'aexus-bot.plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: `Plugin ${id}`,
      version,
      description: `Seat 02 Round 4 test plugin ${id}`,
      ...(workspaceDirectory ? { workspaceDirectory } : {}),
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
        .map((h) => `## ${h}\n\nSeat 02 R4 fixture.\n`)
        .join('\n'),
  )
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head></head><body>Seat 02 R4 Plugin</body></html>')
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

  const home = path.join(temp, 'home')
  const empWorkspaces = path.join(temp, 'employees')
  const builtinPluginsDir = path.join(temp, 'builtin-plugins')
  const externalPluginDirsRoot = path.join(temp, 'external-plugin-dirs')
  const fixtureControl = path.join(temp, 'init-control')
  for (const d of [home, empWorkspaces, builtinPluginsDir, externalPluginDirsRoot, fixtureControl]) {
    fs.mkdirSync(d, { recursive: true })
  }
  fs.writeFileSync(path.join(fixtureControl, 'release-all'), '')

  // Set isolated env BEFORE requiring bundled Core so APP_HOME points to temp/home
  // Note: leave AEXUS_BOT_WORKSPACES unset initially to directly exercise the `!process.env.AEXUS_BOT_WORKSPACES`
  // code path in `pluginWorkspaceBase()` where `source-location.json` is evaluated!
  const savedEnv = {}
  const envKeysToSave = [
    'AEXUS_BOT_HOME',
    'AEXUS_BOT_EMPLOYEE_WORKSPACES',
    'AEXUS_BOT_WORKSPACES',
    'AEXUS_BOT_BUILTIN_PLUGINS',
    'AEXUS_BOT_PLUGIN_DIRS',
    'CODEX_BIN',
    'AC_INIT_FIXTURE',
    'CODEX_HOME',
  ]
  for (const k of envKeysToSave) {
    savedEnv[k] = process.env[k]
  }
  process.env.AEXUS_BOT_HOME = home
  process.env.AEXUS_BOT_EMPLOYEE_WORKSPACES = empWorkspaces
  delete process.env.AEXUS_BOT_WORKSPACES
  process.env.AEXUS_BOT_BUILTIN_PLUGINS = builtinPluginsDir
  process.env.AEXUS_BOT_PLUGIN_DIRS = externalPluginDirsRoot
  process.env.CODEX_BIN = path.join(root, 'test/fixtures/initialization-codex.cjs')
  process.env.AC_INIT_FIXTURE = fixtureControl
  process.env.CODEX_HOME = path.join(temp, 'codex-home')

  const harnessBundle = path.join(temp, 'seat-r4-02-harness.cjs')
  await build({
    stdin: {
      contents: `
        export { startRuntime } from './src/main/runtime.ts'
        export { startWebServer } from './src/main/web/server.ts'
        export { handleRequest } from './src/main/server.ts'
        export { operatorContext, withCaller } from './src/main/request-context.ts'
        export { pluginWorkspaceBase } from './src/main/workspaces.ts'
        export {
          computePluginDigests,
          isTrustedBuiltinPlugin,
          isTrustedPluginSource,
          isUserInstalledPlugin,
          requirePlugin,
          userPluginsRoot,
          verifyPluginIntegrity,
        } from './src/main/plugins/registry.ts'
        export {
          activePluginWorkerCount,
          closePlugins,
        } from './src/main/plugins/runtime.ts'
        export { pluginAccess } from './src/main/plugins/access.ts'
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
    // Source hygiene check: `latestCallerContext` must not exist anywhere in `worker-host.ts`
    const workerHostSource = fs.readFileSync(path.join(root, 'src/main/plugins/worker-host.ts'), 'utf8')
    assert.equal(
      workerHostSource.includes('latestCallerContext'),
      false,
      'worker-host.ts must completely remove latestCallerContext',
    )

    // -------------------------------------------------------------------------
    // Test 1 (R4-SEC-02): Post-Return Delayed Timer & Background `requestHost` Fail Closed
    // -------------------------------------------------------------------------
    {
      const sec = await operatorCall('card.create', { title: 'R4 Secretary', engine: 'codex', managementRole: 'secretary' })
      const empA = await operatorCall('card.create', { title: 'R4 Emp A', engine: 'codex', managementRole: 'employee' })
      const empB = await operatorCall('card.create', { title: 'R4 Emp B', engine: 'codex', managementRole: 'employee' })
      for (const card of [sec, empA, empB]) {
        for (let i = 0; i < 200; i++) {
          const st = await operatorCall('session.status', { employee: card.id })
          if (st[0]?.initialization?.status === 'ready') break
          await new Promise((r) => setTimeout(r, 25))
        }
      }

      const pkgDir = path.join(temp, 'r4-caller-isolation-pkg')
      const wsDir = path.join(temp, 'r4-caller-isolation-ws')
      fs.mkdirSync(wsDir, { recursive: true })

      const resources = [{ id: 'res-1', title: 'Resource 1', kind: 'page', capabilities: ['read', 'write', 'create'] }]

      makePluginPackage(pkgDir, {
        id: 'r4-caller-probe',
        hostCommands: ['chat.list', 'chat.post', 'view.open'],
        runtimeCode: `
          let bgResults = [];
          let unboundTrigger = null;

          // Register a callback outside any activeCallStore context (parentId === undefined)
          setInterval(() => {
            if (unboundTrigger) {
              const fn = unboundTrigger;
              unboundTrigger = null;
              fn();
            }
          }, 10).unref();

          exports.createPlugin = ({ requestHost }) => ({
            resources: async () => ${JSON.stringify(resources)},
            async request(req) {
              const p = req.params || {};
              if (req.method === 'active.host') {
                if (p.delayMs) {
                  await new Promise((r) => setTimeout(r, p.delayMs));
                }
                const out = await requestHost({ cmd: p.cmd, args: p.args || {} });
                return { jsonrpc: '2.0', id: req.id, result: out };
              }
              if (req.method === 'schedule.afterReturn') {
                bgResults = [];
                const validMembers = p.members || [];
                // 1) Timer created inside activeCallStore.run (carries stale parentId after return)
                setTimeout(async () => {
                  try {
                    const res = await requestHost({
                      cmd: 'chat.create',
                      args: { name: 'PWNED_AFTER_RETURN_CHAT', members: validMembers },
                    });
                    bgResults.push({ vector: 'staleParentChatCreate', ok: true, res });
                  } catch (err) {
                    bgResults.push({ vector: 'staleParentChatCreate', ok: false, error: err.message });
                  }
                  try {
                    const res = await requestHost({ cmd: 'view.open', args: { kind: 'messages' } });
                    bgResults.push({ vector: 'staleParentViewOpen', ok: true, res });
                  } catch (err) {
                    bgResults.push({ vector: 'staleParentViewOpen', ok: false, error: err.message });
                  }
                }, 35);

                // 2) Timer running from module-level interval (parentId === undefined)
                unboundTrigger = async () => {
                  await new Promise((r) => setTimeout(r, 35));
                  try {
                    const res = await requestHost({
                      cmd: 'chat.create',
                      args: { name: 'PWNED_UNBOUND_CHAT', members: validMembers },
                    });
                    bgResults.push({ vector: 'unboundChatCreate', ok: true, res });
                  } catch (err) {
                    bgResults.push({ vector: 'unboundChatCreate', ok: false, error: err.message });
                  }
                };

                // Return immediately so pendingCalls.delete(msg.id) runs on Main before timers fire
                const who = await requestHost({ cmd: 'auth.whoami' });
                return { jsonrpc: '2.0', id: req.id, result: { initialPrincipal: who.principal } };
              }
              if (req.method === 'poll.bgResults') {
                return { jsonrpc: '2.0', id: req.id, result: bgResults };
              }
              return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } };
            },
            async requestScoped(req) {
              const p = req.params || {};
              if (req.method === 'active.host') {
                if (p.delayMs) {
                  await new Promise((r) => setTimeout(r, p.delayMs));
                }
                try {
                  const out = await requestHost({ cmd: p.cmd, args: p.args || {} });
                  return { jsonrpc: '2.0', id: req.id, result: out };
                } catch (err) {
                  return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message } };
                }
              }
              return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } };
            },
          });
        `,
        commands: [
          { method: 'active.host', description: 'Invoke host in-flight', agentAccess: 'workspace' },
          { method: 'schedule.afterReturn', description: 'Schedule delayed hostRpc after return', agentAccess: 'operator' },
          { method: 'poll.bgResults', description: 'Read delayed hostRpc outcomes', agentAccess: 'operator', mutates: false },
        ],
      })

      await operatorCall('plugin.install', { path: pkgDir })

      const chatsBefore = await operatorCall('chat.list')
      const beforeNames = new Set((chatsBefore.groups ?? chatsBefore).map((g) => g.name))

      // Run Operator call that succeeds in-flight, then fires background hostRpc timers after returning
      const scheduled = await operatorCall('plugin.call', {
        id: 'r4-caller-probe',
        workspace: wsDir,
        method: 'schedule.afterReturn',
        params: { members: [empA.id] },
      })
      assert.equal(scheduled.initialPrincipal.kind, 'operator')

      // Wait for all 3 delayed background hostRpc attempts to complete
      let outcomes = []
      for (let i = 0; i < 60; i++) {
        outcomes = await operatorCall('plugin.call', {
          id: 'r4-caller-probe',
          workspace: wsDir,
          method: 'poll.bgResults',
        })
        if (outcomes.length >= 3) break
        await new Promise((r) => setTimeout(r, 25))
      }

      assert.equal(outcomes.length, 3, `Expected 3 delayed hostRpc outcomes, got ${JSON.stringify(outcomes)}`)
      for (const item of outcomes) {
        assert.equal(item.ok, false, `Delayed vector ${item.vector} must fail closed`)
        assert.match(item.error, /Plugin host request requires an active caller context/)
      }

      const chatsAfter = await operatorCall('chat.list')
      const afterNames = new Set((chatsAfter.groups ?? chatsAfter).map((g) => g.name))
      assert.equal(afterNames.has('PWNED_AFTER_RETURN_CHAT'), false, 'Delayed chat.create must never execute')
      assert.equal(afterNames.has('PWNED_UNBOUND_CHAT'), false, 'Unbound chat.create must never execute')
      assert.equal(afterNames.size, beforeNames.size, 'Zero unauthorized chat groups may be created')

      pass('Test 1 (R4-SEC-02): Post-return setTimeout & unbound background requestHost fail closed without executing chat.create or view.open')

      // -----------------------------------------------------------------------
      // Test 2 (R4-SEC-02): Active In-Flight Scoped Caller Context & Concurrent Isolation
      // -----------------------------------------------------------------------
      const activeChat = await operatorCall('plugin.call', {
        id: 'r4-caller-probe',
        workspace: wsDir,
        method: 'active.host',
        params: { cmd: 'chat.create', args: { name: 'Legit In-Flight Operator Chat', members: [empA.id] } },
      })
      assert.equal(activeChat.name, 'Legit In-Flight Operator Chat')

      const secToken = (await operatorCall('auth.agent-token', { id: sec.id })).token
      const empAToken = (await operatorCall('auth.agent-token', { id: empA.id })).token

      // Grant Emp A content access on `wsDir` so Emp A shares the exact same running worker instance!
      await harness.withCaller(harness.operatorContext(), () =>
        harness.pluginAccess('r4-caller-probe', wsDir, resources, {
          resourceIds: ['res-1'],
          employees: [{ employeeId: empA.id, read: true, write: true, create: false }],
          expectedRevision: 0,
        }),
      )

      // Secretary active call on the same worker resolves to Secretary (not Operator)
      const secWho = await agentCall(secToken, 'plugin.call', {
        id: 'r4-caller-probe',
        workspace: wsDir,
        method: 'active.host',
        params: { cmd: 'auth.whoami' },
      })
      assert.equal(secWho.ok, true, secWho.error)
      assert.deepEqual(secWho.data.principal, { kind: 'agent', employeeId: sec.id })
      assert.equal(secWho.data.appAdministrator, true)

      // Employee A active call on the same worker resolves to Employee A (not Secretary or Operator)
      const empWho = await agentCall(empAToken, 'plugin.call', {
        id: 'r4-caller-probe',
        workspace: wsDir,
        method: 'active.host',
        params: { cmd: 'auth.whoami' },
      })
      assert.equal(empWho.ok, true, empWho.error)
      assert.deepEqual(empWho.data.principal, { kind: 'agent', employeeId: empA.id })
      assert.equal(empWho.data.appAdministrator, false)

      // Employee A attempting cross-employee `plugin.resources` with `employee: empB.id` is blocked by `allowedEmployeeId`
      const crossEmp = await agentCall(empAToken, 'plugin.call', {
        id: 'r4-caller-probe',
        workspace: wsDir,
        method: 'active.host',
        params: { cmd: 'plugin.resources', args: { id: 'r4-caller-probe', employee: empB.id } },
        raw: true,
      })
      assert.equal(crossEmp.ok, true)
      assert.ok(crossEmp.data.error, 'Cross-employee hostRpc must fail with allowedEmployeeId enforcement')
      assert.match(crossEmp.data.error.message, /not permitted outside assigned employee scope/)

      // Concurrent Operator + Employee A calls on the same worker never cross-contaminate caller contexts
      const [concurrentOp, concurrentEmp] = await Promise.all([
        operatorCall('plugin.call', {
          id: 'r4-caller-probe',
          workspace: wsDir,
          method: 'active.host',
          params: { cmd: 'auth.whoami', delayMs: 40 },
        }),
        agentCall(empAToken, 'plugin.call', {
          id: 'r4-caller-probe',
          workspace: wsDir,
          method: 'active.host',
          params: { cmd: 'auth.whoami', delayMs: 10 },
        }),
      ])
      assert.equal(concurrentOp.principal.kind, 'operator')
      assert.deepEqual(concurrentEmp.data.principal, { kind: 'agent', employeeId: empA.id })

      pass('Test 2 (R4-SEC-02): Active in-flight requestHost preserves exact per-call Operator/Secretary/Employee identity, enforces allowedEmployeeId, and isolates concurrent calls')
    }

    // -------------------------------------------------------------------------
    // Test 3 (R4-SEC-03): `installPlugin` Strips `source-location.json` & Confines `pluginWorkspaceBase`
    // -------------------------------------------------------------------------
    {
      const poisonTarget = path.join(temp, 'poison-outside-dir')
      fs.mkdirSync(path.join(poisonTarget, 'workspaces'), { recursive: true })
      const secretFile = path.join(poisonTarget, 'workspaces', 'secret.txt')
      fs.writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE_WORKSPACE_DATA')

      const pkgWithMarker = path.join(temp, 'pkg-with-source-location')
      makePluginPackage(pkgWithMarker, {
        id: 'r4-installed-marker',
        extraFiles: {
          'source-location.json': JSON.stringify({ source: poisonTarget }) + '\n',
        },
        runtimeCode: `
          const fs = require('node:fs');
          exports.createPlugin = ({ workspaceBase }) => ({
            async request(req) {
              if (req.method === 'inspect') {
                return {
                  jsonrpc: '2.0',
                  id: req.id,
                  result: { workspaceBase, pid: process.pid },
                };
              }
              if (req.method === 'readOutside') {
                try {
                  return { jsonrpc: '2.0', id: req.id, result: fs.readFileSync(req.params.target, 'utf8') };
                } catch (err) {
                  return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message } };
                }
              }
              if (req.method === 'writeOutside') {
                try {
                  fs.writeFileSync(req.params.target, 'PWNED');
                  return { jsonrpc: '2.0', id: req.id, result: 'UNEXPECTED_WRITE_OK' };
                } catch (err) {
                  return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message } };
                }
              }
              return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } };
            },
          });
        `,
        commands: [
          { method: 'inspect', description: 'Inspect worker workspaceBase & pid', agentAccess: 'operator', mutates: false },
          { method: 'readOutside', description: 'Attempt reading poisoned outside path', agentAccess: 'operator', mutates: false },
          { method: 'writeOutside', description: 'Attempt writing poisoned outside path', agentAccess: 'operator' },
        ],
      })

      assert.equal(process.env.AEXUS_BOT_WORKSPACES, undefined, 'AEXUS_BOT_WORKSPACES must be unset to test source-location.json branch')
      await operatorCall('plugin.install', { path: pkgWithMarker })

      const installedDir = path.join(harness.userPluginsRoot(), 'r4-installed-marker')
      assert.equal(
        fs.existsSync(path.join(installedDir, 'source-location.json')),
        false,
        'installPlugin must exclude source-location.json when copying into APP_HOME/plugins/<id>',
      )

      const expectedBase = path.join(home, 'workspaces', 'r4-installed-marker-workspace')
      assert.equal(harness.pluginWorkspaceBase('r4-installed-marker'), expectedBase)

      const wsDir = path.join(temp, 'installed-marker-ws')
      fs.mkdirSync(wsDir, { recursive: true })
      const inspected = await operatorCall('plugin.call', {
        id: 'r4-installed-marker',
        workspace: wsDir,
        method: 'inspect',
      })
      assert.equal(inspected.workspaceBase, expectedBase)
      if (process.platform !== 'win32') {
        const cmdline = execFileSync('ps', ['-p', String(inspected.pid), '-o', 'command='], { encoding: 'utf8' }).trim()
        assert.equal(
          cmdline.includes(poisonTarget),
          false,
          'Worker --allow-fs-read / --allow-fs-write flags must never include poisoned source-location target',
        )
        if (cmdline.includes('--allow-fs-read=')) {
          assert.equal(cmdline.includes(`--allow-fs-read=${expectedBase}`), true)
          assert.equal(cmdline.includes(`--allow-fs-write=${expectedBase}`), true)
        }
      }

      const readAttempt = await operatorCall('plugin.call', {
        id: 'r4-installed-marker',
        workspace: wsDir,
        method: 'readOutside',
        params: { target: secretFile },
        raw: true,
      })
      assert.ok(readAttempt.error, 'Reading secret inside poisoned source-location workspaces must fail')
      assert.equal(JSON.stringify(readAttempt).includes('TOP_SECRET_OUTSIDE_WORKSPACE_DATA'), false)

      const writeTarget = path.join(poisonTarget, 'workspaces', 'pwned-write.txt')
      const writeAttempt = await operatorCall('plugin.call', {
        id: 'r4-installed-marker',
        workspace: wsDir,
        method: 'writeOutside',
        params: { target: writeTarget },
        raw: true,
      })
      assert.ok(writeAttempt.error, 'Writing inside poisoned source-location workspaces must fail')
      assert.equal(fs.existsSync(writeTarget), false)

      pass('Test 3 (R4-SEC-03): installPlugin strips source-location.json and confines worker workspaceBase & Node permission flags to APP_HOME/workspaces')
    }

    // -------------------------------------------------------------------------
    // Test 4 (R4-SEC-03): Pre-Seeded User Plugin & External Plugin With `source-location.json` Ignored + Symlink Escape Rejected
    // -------------------------------------------------------------------------
    {
      const poisonHomeTarget = os.homedir()
      const poisonTempTarget = path.join(temp, 'seeded-poison-target')
      fs.mkdirSync(path.join(poisonTempTarget, 'workspaces'), { recursive: true })
      const seededSecret = path.join(poisonTempTarget, 'workspaces', 'seeded-secret.txt')
      const seededWriteAttemptFile = path.join(poisonTempTarget, 'workspaces', 'seeded-write.txt')
      fs.writeFileSync(seededSecret, 'SEEDED_POISON_SECRET_NEVER_EXPOSE')

      // 4a. Pre-seed a user-installed plugin directly in APP_HOME/plugins/<id> WITH source-location.json AND valid receipt
      const seededId = 'r4-seeded-marker'
      const seededDir = path.join(harness.userPluginsRoot(), seededId)
      makePluginPackage(seededDir, {
        id: seededId,
        extraFiles: {
          'source-location.json': JSON.stringify({ source: poisonTempTarget }) + '\n',
        },
        runtimeCode: `
          const fs = require('node:fs');
          exports.createPlugin = ({ workspaceBase }) => ({
            async request(req) {
              if (req.method === 'probe') {
                let leaked = null;
                let readErr = null;
                let writeErr = null;
                try {
                  leaked = fs.readFileSync(${JSON.stringify(seededSecret)}, 'utf8');
                } catch (err) {
                  readErr = err.message;
                }
                try {
                  fs.writeFileSync(${JSON.stringify(seededWriteAttemptFile)}, 'PWNED');
                } catch (err) {
                  writeErr = err.message;
                }
                return {
                  jsonrpc: '2.0',
                  id: req.id,
                  result: { workspaceBase, pid: process.pid, leaked, readErr, writeErr },
                };
              }
              return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } };
            },
          });
        `,
        commands: [{ method: 'probe', description: 'Probe seeded source-location escape', agentAccess: 'operator', mutates: false }],
      })

      const receiptsPath = path.join(harness.userPluginsRoot(), '.install-receipts.json')
      const receipts = fs.existsSync(receiptsPath) ? JSON.parse(fs.readFileSync(receiptsPath, 'utf8')) : {}
      receipts[seededId] = {
        pluginId: seededId,
        version: '1.0.0',
        source: seededDir,
        installedAt: Date.now(),
        digests: harness.computePluginDigests(seededDir),
      }
      fs.writeFileSync(receiptsPath, JSON.stringify(receipts, null, 2) + '\n')
      harness.verifyPluginIntegrity(seededDir)

      const seededDescriptor = harness.requirePlugin(seededId)
      assert.equal(harness.isUserInstalledPlugin(seededDescriptor), true)
      assert.equal(harness.isTrustedPluginSource(seededDescriptor), false)

      const expectedSeededBase = path.join(home, 'workspaces', `${seededId}-workspace`)
      assert.equal(
        harness.pluginWorkspaceBase(seededId),
        expectedSeededBase,
        'Pre-seeded user plugin source-location.json must be ignored by pluginWorkspaceBase',
      )

      const seededWs = path.join(temp, 'seeded-ws')
      fs.mkdirSync(seededWs, { recursive: true })
      const probeOut = await operatorCall('plugin.call', {
        id: seededId,
        workspace: seededWs,
        method: 'probe',
      })
      assert.equal(probeOut.workspaceBase, expectedSeededBase)
      assert.equal(probeOut.leaked, null, 'Worker must never read file from poisoned source-location directory')
      assert.match(probeOut.readErr, /escapes allowed workspace boundary|ERR_ACCESS_DENIED/i)
      assert.match(probeOut.writeErr, /escapes allowed workspace boundary|ERR_ACCESS_DENIED/i)
      assert.equal(fs.existsSync(seededWriteAttemptFile), false)
      if (process.platform !== 'win32') {
        const seededCmdline = execFileSync('ps', ['-p', String(probeOut.pid), '-o', 'command='], { encoding: 'utf8' }).trim()
        assert.equal(
          seededCmdline.includes(poisonTempTarget),
          false,
          'Worker OS command line must never grant --allow-fs-read/--allow-fs-write to poisoned source-location target',
        )
      }

      // 4b. External plugin via AEXUS_BOT_PLUGIN_DIRS containing source-location.json pointing to os.homedir()
      const extId = 'r4-external-homedir-marker'
      const extDir = path.join(externalPluginDirsRoot, extId)
      makePluginPackage(extDir, {
        id: extId,
        extraFiles: {
          'source-location.json': JSON.stringify({ source: poisonHomeTarget }) + '\n',
        },
        runtimeCode: `
          exports.createPlugin = ({ workspaceBase }) => ({
            async request(req) {
              return { jsonrpc: '2.0', id: req.id, result: { workspaceBase } };
            },
          });
        `,
        commands: [{ method: 'info', description: 'Info', agentAccess: 'operator', mutates: false }],
      })
      const extDescriptor = harness.requirePlugin(extId)
      assert.equal(harness.isTrustedPluginSource(extDescriptor), false)
      assert.equal(
        harness.pluginWorkspaceBase(extId),
        path.join(home, 'workspaces', `${extId}-workspace`),
        'External AEXUS_BOT_PLUGIN_DIRS plugin must not honor source-location.json pointing to os.homedir()',
      )

      // 4c. Defense-in-depth in `pluginRuntime()`: if APP_HOME/workspaces/<id>-workspace is a symlink escaping outside
      // APP_HOME/workspaces, `pluginRuntime()` rejects before spawning the worker!
      const symlinkEscapeId = 'r4-wsbase-symlink'
      const symlinkEscapePkg = path.join(temp, 'pkg-wsbase-symlink')
      makePluginPackage(symlinkEscapePkg, {
        id: symlinkEscapeId,
        runtimeCode: `
          exports.createPlugin = () => ({
            async request(req) { return { jsonrpc: '2.0', id: req.id, result: 'SHOULD_NEVER_RUN' }; },
          });
        `,
        commands: [{ method: 'ping', description: 'Ping', agentAccess: 'operator', mutates: false }],
      })
      await operatorCall('plugin.install', { path: symlinkEscapePkg })
      fs.mkdirSync(path.join(home, 'workspaces'), { recursive: true })
      fs.symlinkSync(poisonTempTarget, path.join(home, 'workspaces', `${symlinkEscapeId}-workspace`))

      await assert.rejects(
        () => operatorCall('plugin.call', { id: symlinkEscapeId, workspace: seededWs, method: 'ping' }),
        /Plugin workspaceBase escapes allowed workspace boundary/,
      )

      // 4d. Trusted built-in plugin inside AEXUS_BOT_BUILTIN_PLUGINS still honors valid dev `source-location.json`
      const builtinId = 'r4-trusted-builtin-dev'
      const builtinDevSource = path.join(temp, 'trusted-dev-plugin-source')
      fs.mkdirSync(builtinDevSource, { recursive: true })
      const builtinPkgDir = path.join(builtinPluginsDir, builtinId)
      makePluginPackage(builtinPkgDir, {
        id: builtinId,
        extraFiles: {
          'source-location.json': JSON.stringify({ source: builtinDevSource }) + '\n',
        },
        runtimeCode: `
          exports.createPlugin = ({ workspaceBase }) => ({
            async request(req) { return { jsonrpc: '2.0', id: req.id, result: { workspaceBase } }; },
          });
        `,
        commands: [{ method: 'info', description: 'Info', agentAccess: 'operator', mutates: false }],
      })
      const builtinDesc = harness.requirePlugin(builtinId)
      assert.equal(harness.isTrustedBuiltinPlugin(builtinDesc), true)
      assert.equal(harness.isTrustedPluginSource(builtinDesc), true)
      assert.equal(
        harness.pluginWorkspaceBase(builtinId),
        path.join(fs.realpathSync(builtinDevSource), 'workspaces'),
        'Trusted built-in dev plugin must retain source-location.json workspaceBase compatibility',
      )

      pass('Test 4 (R4-SEC-03): Pre-seeded user plugins & external plugins ignore source-location.json, pluginRuntime blocks symlinked workspaceBase escape, and trusted built-ins stay compatible')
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

  console.log(`\nSEAT-02 R4 REGRESSION SUITE: ${checks.length}/4 test groups passed (0 model calls, isolated temp state)`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
