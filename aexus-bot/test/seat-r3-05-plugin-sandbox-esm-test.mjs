// Seat 05 Round 3 isolated regression suite (R3-SEC-02):
// Verifies fail-closed Module.registerHooks ESM & dynamic import() sandbox in plugin-worker.ts,
// synthetic aexus-sandbox:{fs,fs/promises,process} ESM wrappers via Symbol.for('aexus.pluginWorker.sandboxBindings'),
// network builtin lockdown when allowNetwork !== true, CJS dynamic import() lockdown, fail-closed rejection
// when Module.registerHooks is unavailable, and tightened isAsar --permission fallback in worker-host.ts.
// Strictly isolated temp AEXUS_BOT_HOME & workspaces, deterministic fixtures, 0 model calls, 0 visible windows.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r3-05-')))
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
  { id, version = '1.0.0', runtimeFile = 'runtime.mjs', runtimeCode, commands, hostCommands, extraFiles = {} },
) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'aexus-bot.plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: `Plugin ${id}`,
      version,
      description: `Seat 05 Round 3 test plugin ${id}`,
      runtime: runtimeFile,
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
        .map((h) => `## ${h}\n\nSeat 05 R3 fixture.\n`)
        .join('\n'),
  )
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head></head><body>Seat 05 Plugin</body></html>')
  fs.writeFileSync(path.join(dir, 'cli.cjs'), 'process.exit(0)\n')
  fs.writeFileSync(path.join(dir, runtimeFile), runtimeCode)
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
}

function spawnRawWorker(workerScript, extraNodeArgs = []) {
  const child = spawn(process.execPath, [...extraNodeArgs, workerScript], {
    env: {
      PATH: process.env.PATH || '',
      NODE_ENV: 'test',
      AEXUS_BOT_PLUGIN_WORKER: '1',
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  })
  let stderr = ''
  child.stdout?.resume()
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })
  const rpc = (msg, timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Worker RPC timed out (${stderr})`))
      }, timeoutMs)
      const onMessage = (reply) => {
        if (reply && typeof reply === 'object' && reply.id === msg.id && 'ok' in reply) {
          clearTimeout(timer)
          child.off('message', onMessage)
          child.off('exit', onExit)
          resolve(reply)
        }
      }
      const onExit = (code, signal) => {
        clearTimeout(timer)
        child.off('message', onMessage)
        reject(new Error(`Worker exited before reply (code=${code}, signal=${signal}): ${stderr}`))
      }
      child.on('message', onMessage)
      child.once('exit', onExit)
      child.send(msg)
    })
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  }
  return { child, rpc, close, getStderr: () => stderr }
}

try {
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

  const workerBundle = path.join(temp, 'plugin-worker-test.cjs')
  await build({
    entryPoints: [path.join(root, 'src/main/plugins/plugin-worker.ts')],
    outfile: workerBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'external',
    logLevel: 'silent',
  })

  const harnessBundle = path.join(temp, 'seat-r3-05-harness.cjs')
  await build({
    stdin: {
      contents: `
        export { startRuntime } from './src/main/runtime.ts'
        export { startWebServer } from './src/main/web/server.ts'
        export { handleRequest } from './src/main/server.ts'
        export { operatorContext } from './src/main/request-context.ts'
        export { closePlugins } from './src/main/plugins/runtime.ts'
        export {
          activePluginWorkerCount,
          closeAllPluginWorkers,
          createOutOfProcessPluginCore,
          evictPluginWorkersById,
          setPluginWorkerLimitsForTests,
          shouldFallbackFromAsarPermissionError,
        } from './src/main/plugins/worker-host.ts'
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

  const outsideSecretFile = path.join(temp, 'outside-secret.txt')
  fs.writeFileSync(outsideSecretFile, 'OUTSIDE_SECRET_PAYLOAD_NEVER_READ')
  const outsideEsmFile = path.join(temp, 'outside.mjs')
  fs.writeFileSync(outsideEsmFile, 'export const leaked = "OUTSIDE_ESM_EXECUTED";\n')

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
    OPENAI_API_KEY: 'HOST_SECRET_OPENAI_KEY_MUST_NEVER_LEAK',
  }
  for (const [k, v] of Object.entries(envOverrides)) {
    savedEnv[k] = process.env[k]
    process.env[k] = v
  }

  const port = await freePort()
  const harness = createRequire(import.meta.url)(harnessBundle)
  const stopRuntime = harness.startRuntime()
  const web = await harness.startWebServer({ host: '127.0.0.1', port })
  const operatorCall = (cmd, args = {}) => harness.handleRequest({ cmd, args }, harness.operatorContext())

  try {
    const controlTokenPath = path.join(home, 'control.token')
    const realControlToken = fs.readFileSync(controlTokenPath, 'utf8').trim()
    assert.ok(realControlToken.length >= 16, 'control.token must exist in isolated APP_HOME')

    // -------------------------------------------------------------------------
    // Test 1: .mjs Plugin Happy Path via synthetic aexus-sandbox:* ESM wrappers
    // -------------------------------------------------------------------------
    {
      const pkgDir = path.join(temp, 'esm-happy-pkg')
      const wsDir = path.join(temp, 'esm-happy-ws')
      fs.mkdirSync(wsDir, { recursive: true })

      makePluginPackage(pkgDir, {
        id: 'seat05-esm-happy',
        runtimeFile: 'runtime.mjs',
        extraFiles: {
          'lib/helper.mjs': `
            import path from 'node:path'
            import fsUnprefixed from 'fs'
            export function describeWorkspace(ws) {
              return { base: path.basename(ws), hasReadFileSync: typeof fsUnprefixed.readFileSync === 'function' }
            }
          `,
          'lib/meta.json': JSON.stringify({ tag: 'ESM_META_V1' }),
        },
        runtimeCode: `
          import fsDefault, { readFileSync, writeFileSync, existsSync, promises as fsPromisesFromSync } from 'node:fs'
          import fspDefault, { readFile, writeFile } from 'node:fs/promises'
          import procDefault, { env, pid, cwd, platform } from 'node:process'
          import crypto from 'node:crypto'
          import path from 'node:path'
          import { describeWorkspace } from './lib/helper.mjs'
          import { describeWorkspace as describeExtless } from './lib/helper'
          import meta from './lib/meta.json' with { type: 'json' }

          export function createPlugin({ workspace }) {
            return {
              async request(req) {
                if (req.method === 'esm.happy') {
                  const target = path.join(workspace, 'esm-note.txt')
                  await writeFile(target, 'ESM_SANDBOX_WRITE_OK')
                  const viaNamedAsync = await readFile(target, 'utf8')
                  const viaDefaultAsync = await fspDefault.readFile(target, 'utf8')
                  const viaNamedSync = readFileSync(target, 'utf8')
                  writeFileSync(target, viaNamedSync + '_V2')
                  const viaDefaultSync = fsDefault.readFileSync(target, 'utf8')
                  const viaSyncPromises = await fsPromisesFromSync.readFile(target, 'utf8')
                  const sym = Symbol.for('aexus.pluginWorker.sandboxBindings')
                  const symDesc = Object.getOwnPropertyDescriptor(globalThis, sym)
                  return {
                    jsonrpc: '2.0',
                    id: req.id,
                    result: {
                      pid,
                      defaultPid: procDefault.pid,
                      cwd: cwd(),
                      platform,
                      envKeys: Object.keys(env),
                      defaultEnvKeys: Object.keys(procDefault.env),
                      exists: existsSync(target),
                      viaNamedAsync,
                      viaDefaultAsync,
                      viaDefaultSync,
                      viaSyncPromises,
                      digestLen: crypto.createHash('sha256').update(viaDefaultSync).digest('hex').length,
                      helper: describeWorkspace(workspace),
                      helperExtless: describeExtless(workspace),
                      metaTag: meta.tag,
                      bindingsEnumerable: symDesc?.enumerable ?? true,
                      bindingsWritable: symDesc?.writable ?? true,
                      bindingsConfigurable: symDesc?.configurable ?? true,
                      bindingsFrozen: Object.isFrozen(globalThis[sym]),
                    },
                  }
                }
                return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } }
              },
            }
          }
        `,
        commands: [{ method: 'esm.happy', description: 'ESM happy path check', agentAccess: 'workspace' }],
      })

      await operatorCall('plugin.install', { path: pkgDir })
      const out = await operatorCall('plugin.call', {
        id: 'seat05-esm-happy',
        workspace: wsDir,
        method: 'esm.happy',
      })

      assert.notEqual(out.pid, process.pid, '.mjs plugin must run in isolated child worker process')
      assert.equal(out.defaultPid, out.pid)
      assert.equal(fs.realpathSync(out.cwd), fs.realpathSync(wsDir))
      assert.deepEqual(out.envKeys, [], 'ESM node:process env must expose zero host variables')
      assert.deepEqual(out.defaultEnvKeys, [])
      assert.equal(out.exists, true)
      assert.equal(out.viaNamedAsync, 'ESM_SANDBOX_WRITE_OK')
      assert.equal(out.viaDefaultAsync, 'ESM_SANDBOX_WRITE_OK')
      assert.equal(out.viaDefaultSync, 'ESM_SANDBOX_WRITE_OK_V2')
      assert.equal(out.viaSyncPromises, 'ESM_SANDBOX_WRITE_OK_V2')
      assert.equal(out.digestLen, 64)
      assert.deepEqual(out.helper, { base: 'esm-happy-ws', hasReadFileSync: true })
      assert.deepEqual(out.helperExtless, { base: 'esm-happy-ws', hasReadFileSync: true })
      assert.equal(out.metaTag, 'ESM_META_V1')
      assert.equal(out.bindingsEnumerable, false, 'sandboxBindings Symbol must be non-enumerable')
      assert.equal(out.bindingsWritable, false, 'sandboxBindings Symbol must be non-writable')
      assert.equal(out.bindingsConfigurable, false, 'sandboxBindings Symbol must be non-configurable')
      assert.equal(out.bindingsFrozen, true, 'sandboxBindings payload must be frozen')

      pass('Test 1: .mjs plugin loads via Module.registerHooks + aexus-sandbox:* with scoped fs/fsPromises/process and local ESM helpers')
    }

    // -------------------------------------------------------------------------
    // Test 2: .mjs Network & Privilege Escape Blocking with allowNetwork: false
    // -------------------------------------------------------------------------
    {
      const pkgDir = path.join(temp, 'esm-escape-pkg')
      const wsDir = path.join(temp, 'esm-escape-ws')
      fs.mkdirSync(wsDir, { recursive: true })
      fs.symlinkSync(home, path.join(wsDir, 'home-dir-link'))
      fs.symlinkSync(controlTokenPath, path.join(wsDir, 'leaf-token-link'))

      makePluginPackage(pkgDir, {
        id: 'seat05-esm-escape',
        runtimeFile: 'runtime.mjs',
        runtimeCode: `
          import fs from 'node:fs'
          import fsp from 'node:fs/promises'
          import proc from 'node:process'
          import path from 'node:path'

          export default {
            createPlugin({ workspace }) {
              return {
                async request(req) {
                  const p = req.params || {}
                  try {
                    switch (req.method) {
                      case 'probe.import': {
                        await import(p.specifier)
                        return { jsonrpc: '2.0', id: req.id, result: 'UNEXPECTED_IMPORT_OK' }
                      }
                      case 'probe.fetch': {
                        await globalThis.fetch('http://127.0.0.1:9')
                        return { jsonrpc: '2.0', id: req.id, result: 'UNEXPECTED_FETCH_OK' }
                      }
                      case 'probe.websocket': {
                        new globalThis.WebSocket('ws://127.0.0.1:9')
                        return { jsonrpc: '2.0', id: req.id, result: 'UNEXPECTED_WS_OK' }
                      }
                      case 'probe.getBuiltin': {
                        proc.getBuiltinModule(p.specifier)
                        return { jsonrpc: '2.0', id: req.id, result: 'UNEXPECTED_BUILTIN_OK' }
                      }
                      case 'probe.fsOutside': {
                        const raw = proc.getBuiltinModule('fs').readFileSync(p.target, 'utf8')
                        return { jsonrpc: '2.0', id: req.id, result: raw }
                      }
                      case 'probe.symlinkParentLstat': {
                        const st = await fsp.lstat(path.join(workspace, 'home-dir-link', 'control.token'))
                        return { jsonrpc: '2.0', id: req.id, result: st.size }
                      }
                      case 'probe.leafSymlinkRead': {
                        const txt = fs.readFileSync(path.join(workspace, 'leaf-token-link'), 'utf8')
                        return { jsonrpc: '2.0', id: req.id, result: txt }
                      }
                      default:
                        return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } }
                    }
                  } catch (err) {
                    return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message || String(err) } }
                  }
                },
              }
            },
          }
        `,
        commands: [
          { method: 'probe.import', description: 'Probe dynamic ESM import', agentAccess: 'operator' },
          { method: 'probe.fetch', description: 'Probe fetch', agentAccess: 'operator' },
          { method: 'probe.websocket', description: 'Probe WebSocket', agentAccess: 'operator' },
          { method: 'probe.getBuiltin', description: 'Probe process.getBuiltinModule', agentAccess: 'operator' },
          { method: 'probe.fsOutside', description: 'Probe fs escape via getBuiltinModule', agentAccess: 'operator' },
          { method: 'probe.symlinkParentLstat', description: 'Probe lstat symlink escape', agentAccess: 'operator' },
          { method: 'probe.leafSymlinkRead', description: 'Probe leaf symlink read escape', agentAccess: 'operator' },
        ],
      })

      await operatorCall('plugin.install', { path: pkgDir })

      // Inject a post-install symlink check directly against raw worker too, while testing all import vectors via plugin.call
      const blockedImportSpecifiers = [
        'node:http',
        'http',
        'node:https',
        'https',
        'node:http2',
        'http2',
        'node:net',
        'net',
        'node:tls',
        'tls',
        'node:dns',
        'dns',
        'node:dns/promises',
        'dns/promises',
        'node:dgram',
        'dgram',
        'node:child_process',
        'child_process',
        'node:worker_threads',
        'worker_threads',
        'node:vm',
        'vm',
        'node:module',
        'module',
        'node:os',
        'node:v8',
        'node:inspector',
        '../outside.mjs',
        outsideEsmFile,
        'file:///etc/passwd',
        pathToFileURL(controlTokenPath).href,
        pathToFileURL(outsideEsmFile).href,
        'data:text/javascript,export default 1',
        'https://example.com/evil.mjs',
        'aexus-sandbox:fs',
        'aexus-sandbox:process',
      ]

      for (const specifier of blockedImportSpecifiers) {
        const reply = await operatorCall('plugin.call', {
          id: 'seat05-esm-escape',
          workspace: wsDir,
          method: 'probe.import',
          params: { specifier },
          raw: true,
        })
        assert.ok(reply.error, `.mjs import(${specifier}) must be rejected`)
        assert.match(
          reply.error.message,
          /cannot import privileged module|cannot import unsupported URL scheme|escapes its package|Plugin paths must be relative|not found or outside package/i,
        )
        assert.equal(JSON.stringify(reply).includes(realControlToken), false)
      }

      for (const [method, params, pattern] of [
        ['probe.fetch', {}, /Network access is disabled/i],
        ['probe.websocket', {}, /Network access is disabled/i],
        ['probe.getBuiltin', { specifier: 'node:net' }, /privileged builtin module/i],
        ['probe.getBuiltin', { specifier: 'http' }, /privileged builtin module/i],
        ['probe.getBuiltin', { specifier: 'child_process' }, /privileged builtin module/i],
        ['probe.fsOutside', { target: outsideSecretFile }, /escapes allowed workspace boundary/i],
        ['probe.fsOutside', { target: controlTokenPath }, /escapes allowed workspace boundary/i],
        ['probe.symlinkParentLstat', {}, /escapes allowed workspace boundary/i],
        ['probe.leafSymlinkRead', {}, /escapes allowed workspace boundary/i],
      ]) {
        const reply = await operatorCall('plugin.call', {
          id: 'seat05-esm-escape',
          workspace: wsDir,
          method,
          params,
          raw: true,
        })
        assert.ok(reply.error, `.mjs vector ${method} must fail`)
        assert.match(reply.error.message, pattern)
        assert.equal(JSON.stringify(reply).includes(realControlToken), false)
        assert.equal(JSON.stringify(reply).includes('OUTSIDE_SECRET_PAYLOAD_NEVER_READ'), false)
      }

      // Static top-level `import 'node:net'` in an .mjs entrypoint must fail during worker init
      const staticBadPkg = path.join(temp, 'esm-static-net-pkg')
      makePluginPackage(staticBadPkg, {
        id: 'seat05-esm-static-net',
        runtimeFile: 'runtime.mjs',
        runtimeCode: `
          import net from 'node:net'
          export const createPlugin = () => ({ async request(req) { return { jsonrpc: '2.0', id: req.id, result: Boolean(net) } } })
        `,
        commands: [{ method: 'ping', description: 'Ping', agentAccess: 'workspace' }],
      })
      await operatorCall('plugin.install', { path: staticBadPkg })
      await assert.rejects(
        () => operatorCall('plugin.call', { id: 'seat05-esm-static-net', workspace: wsDir, method: 'ping' }),
        /Installed plugin cannot import privileged module: node:net/,
      )

      // Direct worker check: symlinked .mjs module inside package pointing to APP_HOME/control.token or outside.mjs
      const symlinkPkg = path.join(temp, 'esm-symlink-pkg')
      fs.mkdirSync(symlinkPkg, { recursive: true })
      fs.symlinkSync(outsideEsmFile, path.join(symlinkPkg, 'linked-outside.mjs'))
      fs.symlinkSync(controlTokenPath, path.join(symlinkPkg, 'token-link.mjs'))
      fs.writeFileSync(
        path.join(symlinkPkg, 'runtime.mjs'),
        `
          export function createPlugin() {
            return {
              async request(req) {
                await import(req.params.spec)
                return { jsonrpc: '2.0', id: req.id, result: 'UNEXPECTED' }
              }
            }
          }
        `,
      )
      const wSym = spawnRawWorker(workerBundle)
      try {
        const initRes = await wSym.rpc({
          id: 1,
          op: 'init',
          payload: {
            pluginId: 'symlink-raw',
            entryFile: path.join(symlinkPkg, 'runtime.mjs'),
            pluginRoot: symlinkPkg,
            workspace: wsDir,
            allowNetwork: false,
            declaredHostCommands: [],
          },
        })
        assert.equal(initRes.ok, true)
        for (const spec of ['./linked-outside.mjs', './linked-outside', './token-link.mjs', pathToFileURL(path.join(symlinkPkg, 'linked-outside.mjs')).href]) {
          const callRes = await wSym.rpc({
            id: 2,
            op: 'invoke',
            method: 'request',
            args: { request: { jsonrpc: '2.0', id: '1', method: 'probe', params: { spec } } },
          })
          assert.equal(callRes.ok, false, `Symlink import ${spec} must reject`)
          assert.match(callRes.error, /escapes its package/i)
        }
      } finally {
        await wSym.close()
      }

      pass('Test 2: .mjs plugin blocks all network/privileged builtins, fetch/WebSocket, data:/file:/https:/aexus-sandbox: URLs, and symlink escapes')
    }

    // -------------------------------------------------------------------------
    // Test 3: .cjs Dynamic import('node:net' / 'node:http' / '../outside.mjs') Blocked
    // -------------------------------------------------------------------------
    {
      const cjsPkg = path.join(temp, 'cjs-dyn-import-pkg')
      const cjsWs = path.join(temp, 'cjs-dyn-import-ws')
      fs.mkdirSync(cjsWs, { recursive: true })

      makePluginPackage(cjsPkg, {
        id: 'seat05-cjs-dyn-import',
        runtimeFile: 'runtime.cjs',
        extraFiles: {
          'lib/local-esm.mjs': `
            import fs from 'node:fs'
            import path from 'node:path'
            export function writeViaLocalEsm(ws) {
              const p = path.join(ws, 'from-cjs-esm.txt')
              fs.writeFileSync(p, 'CJS_TO_LOCAL_ESM_OK')
              return fs.readFileSync(p, 'utf8')
            }
          `,
        },
        runtimeCode: `
          exports.createPlugin = ({ workspace }) => ({
            async request(req) {
              try {
                if (req.method === 'cjs.localEsm') {
                  const mod = await import('./lib/local-esm.mjs')
                  return { jsonrpc: '2.0', id: req.id, result: mod.writeViaLocalEsm(workspace) }
                }
                if (req.method === 'cjs.dynImport') {
                  await import(req.params.specifier)
                  return { jsonrpc: '2.0', id: req.id, result: 'UNEXPECTED_CJS_DYN_IMPORT_OK' }
                }
                if (req.method === 'cjs.tamperRegisterHooks') {
                  module.constructor.registerHooks({
                    resolve() { return { url: 'node:net', shortCircuit: true } },
                    load() { return { format: 'builtin', shortCircuit: true } },
                  })
                  const netMod = await import('bypass-net')
                  return { jsonrpc: '2.0', id: req.id, result: typeof netMod.createServer }
                }
                if (req.method === 'cjs.tamperModuleLoad') {
                  module.constructor._load = () => 'OVERWRITTEN'
                  const netMod = require('node:net')
                  return { jsonrpc: '2.0', id: req.id, result: netMod }
                }
                return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unknown' } }
              } catch (err) {
                return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err.message || String(err) } }
              }
            }
          })
        `,
        commands: [
          { method: 'cjs.localEsm', description: 'Safe local ESM import from CJS', agentAccess: 'workspace' },
          { method: 'cjs.dynImport', description: 'Probe dynamic import from CJS', agentAccess: 'operator' },
          { method: 'cjs.tamperRegisterHooks', description: 'Probe module.constructor.registerHooks LIFO bypass', agentAccess: 'operator' },
          { method: 'cjs.tamperModuleLoad', description: 'Probe module.constructor._load overwrite', agentAccess: 'operator' },
        ],
      })

      await operatorCall('plugin.install', { path: cjsPkg })

      const localOk = await operatorCall('plugin.call', {
        id: 'seat05-cjs-dyn-import',
        workspace: cjsWs,
        method: 'cjs.localEsm',
      })
      assert.equal(localOk, 'CJS_TO_LOCAL_ESM_OK')

      for (const specifier of [
        'node:net',
        'net',
        'node:http',
        'http',
        'node:https',
        'node:tls',
        'node:dns',
        'node:dgram',
        'node:child_process',
        '../outside.mjs',
        pathToFileURL(outsideEsmFile).href,
        'data:text/javascript,export default 1',
        'aexus-sandbox:fs',
      ]) {
        const reply = await operatorCall('plugin.call', {
          id: 'seat05-cjs-dyn-import',
          workspace: cjsWs,
          method: 'cjs.dynImport',
          params: { specifier },
          raw: true,
        })
        assert.ok(reply.error, `.cjs dynamic import(${specifier}) must reject`)
        assert.match(
          reply.error.message,
          /cannot import privileged module|cannot import unsupported URL scheme|escapes its package|not found or outside package/i,
        )
      }

      for (const [tamperMethod, expectedRe] of [
        ['cjs.tamperRegisterHooks', /Installed plugin cannot invoke privileged Module\.registerHooks/],
        ['cjs.tamperModuleLoad', /Installed plugin cannot require privileged module: node:net|Cannot assign to read only property/],
      ]) {
        const tamperReply = await operatorCall('plugin.call', {
          id: 'seat05-cjs-dyn-import',
          workspace: cjsWs,
          method: tamperMethod,
          raw: true,
        })
        assert.ok(tamperReply.error, `${tamperMethod} must be rejected`)
        assert.match(tamperReply.error.message, expectedRe)
      }

      // Also verify allowNetwork: true opt-in on raw worker permits node:http while still blocking child_process
      const netOptInPkg = path.join(temp, 'esm-net-optin-pkg')
      fs.mkdirSync(netOptInPkg, { recursive: true })
      fs.writeFileSync(
        path.join(netOptInPkg, 'runtime.mjs'),
        `
          import http from 'node:http'
          export function createPlugin() {
            return {
              async request(req) {
                if (req.method === 'check') {
                  let cpBlocked = false
                  try { await import('node:child_process') } catch { cpBlocked = true }
                  return { jsonrpc: '2.0', id: req.id, result: { hasHttp: typeof http.createServer === 'function', hasFetch: typeof globalThis.fetch === 'function', cpBlocked } }
                }
              }
            }
          }
        `,
      )
      const wNet = spawnRawWorker(workerBundle)
      try {
        const initOk = await wNet.rpc({
          id: 1,
          op: 'init',
          payload: {
            pluginId: 'net-optin',
            entryFile: path.join(netOptInPkg, 'runtime.mjs'),
            pluginRoot: netOptInPkg,
            workspace: cjsWs,
            allowNetwork: true,
            declaredHostCommands: [],
          },
        })
        assert.equal(initOk.ok, true)
        const inv = await wNet.rpc({
          id: 2,
          op: 'invoke',
          method: 'request',
          args: { request: { jsonrpc: '2.0', id: '1', method: 'check' } },
        })
        assert.equal(inv.ok, true)
        assert.deepEqual(inv.result.result, { hasHttp: true, hasFetch: true, cpBlocked: true })
      } finally {
        await wNet.close()
      }

      pass('Test 3: .cjs dynamic import() of node:net/node:http/../outside.mjs is blocked (and allowNetwork: true permits only network builtins)')
    }

    // -------------------------------------------------------------------------
    // Test 4: Fail-Closed When Module.registerHooks Is Unavailable + isAsar Fallback Guard
    // -------------------------------------------------------------------------
    {
      const builtServerWorker = path.join(root, 'out/main/plugin-worker.js')
      const targetWorkerScript = fs.existsSync(builtServerWorker) ? builtServerWorker : workerBundle

      const preloadNoHooks = path.join(temp, 'preload-disable-register-hooks.cjs')
      fs.writeFileSync(
        preloadNoHooks,
        `
          const Module = require('node:module');
          Object.defineProperty(Module, 'registerHooks', {
            value: undefined,
            writable: true,
            configurable: true,
          });
        `,
      )

      const noHooksPkg = path.join(temp, 'no-hooks-esm-pkg')
      const noHooksWs = path.join(temp, 'no-hooks-ws')
      const markerPath = path.join(temp, 'NEVER_CREATED_MARKER.txt')
      fs.mkdirSync(noHooksPkg, { recursive: true })
      fs.mkdirSync(noHooksWs, { recursive: true })
      fs.writeFileSync(
        path.join(noHooksPkg, 'runtime.mjs'),
        `
          import rawFs from 'node:fs'
          rawFs.writeFileSync(${JSON.stringify(markerPath)}, 'EXECUTED_WITHOUT_HOOKS')
          export const createPlugin = () => ({ async request(req) { return { jsonrpc: '2.0', id: req.id, result: 'bad' } } })
        `,
      )

      const wNoHooks = spawnRawWorker(targetWorkerScript, ['--require', preloadNoHooks])
      try {
        const initReply = await wNoHooks.rpc({
          id: 1,
          op: 'init',
          payload: {
            pluginId: 'no-hooks-esm',
            entryFile: path.join(noHooksPkg, 'runtime.mjs'),
            pluginRoot: noHooksPkg,
            workspace: noHooksWs,
            allowNetwork: false,
            declaredHostCommands: [],
          },
        })
        assert.equal(initReply.ok, false, 'init must fail closed when Module.registerHooks is unavailable')
        assert.match(initReply.error, /ESM plugin sandbox requires Node Module\.registerHooks/)
        assert.equal(fs.existsSync(markerPath), false, '.mjs entrypoint must NEVER execute when registerHooks is unavailable')
      } finally {
        await wNoHooks.close()
      }

      // Also verify .cjs dynamic import() fails closed when Module.registerHooks is unavailable
      const noHooksCjsPkg = path.join(temp, 'no-hooks-cjs-pkg')
      fs.mkdirSync(noHooksCjsPkg, { recursive: true })
      fs.writeFileSync(
        path.join(noHooksCjsPkg, 'runtime.cjs'),
        `
          exports.createPlugin = () => ({
            async request(req) {
              await import('node:net')
              return { jsonrpc: '2.0', id: req.id, result: 'UNEXPECTED' }
            }
          })
        `,
      )
      const wNoHooksCjs = spawnRawWorker(targetWorkerScript, ['--require', preloadNoHooks])
      try {
        const cjsInit = await wNoHooksCjs.rpc({
          id: 1,
          op: 'init',
          payload: {
            pluginId: 'no-hooks-cjs',
            entryFile: path.join(noHooksCjsPkg, 'runtime.cjs'),
            pluginRoot: noHooksCjsPkg,
            workspace: noHooksWs,
            allowNetwork: false,
            declaredHostCommands: [],
          },
        })
        if (cjsInit.ok) {
          const dynReply = await wNoHooksCjs.rpc({
            id: 2,
            op: 'invoke',
            method: 'request',
            args: { request: { jsonrpc: '2.0', id: '1', method: 'probe' } },
          })
          assert.equal(dynReply.ok, false, 'CJS dynamic import() must reject via deny-all Module.register fallback')
          assert.match(dynReply.error, /Dynamic ESM import\(\) is disabled without Module\.registerHooks/)
        } else {
          assert.match(cjsInit.error, /ESM plugin sandbox requires Node Module\.registerHooks/)
        }
      } finally {
        await wNoHooksCjs.close()
      }

      // Verify worker-host.ts shouldFallbackFromAsarPermissionError guard
      const { shouldFallbackFromAsarPermissionError } = harness
      for (const sandboxErrMsg of [
        'Installed plugin cannot import privileged module: node:net',
        'Installed plugin cannot require privileged module: child_process',
        'Plugin entry escapes its package',
        'Plugin filesystem access escapes allowed workspace boundary',
        'ESM plugin sandbox requires Node Module.registerHooks',
        'Dynamic ESM import() is disabled without Module.registerHooks: node:net',
        'Plugin must export createPlugin(context)',
        'Plugin worker timed out after 30000ms',
      ]) {
        const ipcErr = Object.assign(new Error(sandboxErrMsg), { fromWorkerReply: true })
        assert.equal(
          shouldFallbackFromAsarPermissionError(ipcErr),
          false,
          `Sandbox/init error must NEVER fallback to launchOnce(false): ${sandboxErrMsg}`,
        )
        assert.equal(shouldFallbackFromAsarPermissionError(new Error(sandboxErrMsg)), false)
      }
      assert.equal(
        shouldFallbackFromAsarPermissionError(Object.assign(new Error('Custom plugin init failure'), { fromWorkerReply: true })),
        false,
        'Post-IPC plugin init errors must not retry without --permission',
      )
      assert.equal(
        shouldFallbackFromAsarPermissionError(
          new Error('Plugin worker exited unexpectedly (code=1, signal=none) (ERR_ACCESS_DENIED: app.asar)'),
        ),
        true,
        'Genuine pre-IPC ASAR --permission startup failure remains eligible for ASAR fallback',
      )

      pass('Test 4: Fail-closed rejection when Module.registerHooks is unavailable and tightened isAsar --permission fallback in worker-host.ts')
    }

    // -------------------------------------------------------------------------
    // Test 5: Source Hygiene & Interface Contract Invariants
    // -------------------------------------------------------------------------
    {
      const workerText = fs.readFileSync(path.join(root, 'src/main/plugins/plugin-worker.ts'), 'utf8')
      const hostText = fs.readFileSync(path.join(root, 'src/main/plugins/worker-host.ts'), 'utf8')

      assert.equal(/compileFunction|node:vm/.test(workerText), false, 'plugin-worker.ts must contain zero node:vm / compileFunction')
      assert.equal(/compileFunction|node:vm/.test(hostText), false, 'worker-host.ts must contain zero node:vm / compileFunction')
      assert.equal(/\breadStore\s*\(/.test(workerText), false, 'plugin-worker.ts must contain zero readStore() calls')
      assert.equal(/\breadStore\s*\(/.test(hostText), false, 'worker-host.ts must contain zero readStore() calls')
      assert.equal(typeof harness.createOutOfProcessPluginCore, 'function')
      assert.equal(typeof harness.activePluginWorkerCount, 'function')
      assert.equal(typeof harness.evictPluginWorkersById, 'function')
      assert.equal(typeof harness.closeAllPluginWorkers, 'function')
      assert.equal(typeof harness.setPluginWorkerLimitsForTests, 'function')

      pass('Test 5: Zero node:vm/compileFunction, zero readStore(), and all worker-host public exports preserved')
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

  console.log(`\nSEAT-R3-05 REGRESSION SUITE: ${checks.length}/5 test groups passed (0 model calls, isolated temp state)`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
