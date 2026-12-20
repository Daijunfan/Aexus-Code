// Seat 07 Round 3 regression suite (R3-PRF-01):
// 1. acquireRuntimeLockAsync() & acquireRuntimeLock() socket-probe throw/rejection cleanup (never leaks runtime.lock or exit listeners)
// 2. startRuntimeAsync() & StartRuntimeOptions non-blocking startup (0 child_process.spawnSync calls on stale socket, migration ordering, injected releaseLock & throw cleanup)
// 3. daemon.ts shutdown-during-startup race (SIGTERM and IPC { type: 'aexus-bot:shutdown' } mid-await exit cleanly with code 0 & no leaked runtime.lock)
// 4. index.ts Electron stoppingHost / preparingQuit quit-during-startup guard (before-quit & SIGTERM mid-await run stopFn(), delete runtime.lock, and construct 0 BrowserWindows)
// Runs 100% in isolated temporary AEXUS_BOT_HOME directories with 0 visible windows and 0 billed model calls.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const controlEndpoint = require(path.join(root, 'bin', 'platform.cjs')).controlEndpoint

// Keep temp base path short under /tmp so Unix domain sockets stay < 104 bytes on macOS
const temp = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'aex-r307-')))
fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log('PASS ' + label)
}

/**
 * Seeds a real stale Unix socket inode on disk by binding a net.Server in a short-lived
 * helper process that immediately exits without closing/unlinking the socket file.
 */
async function createStaleUnixSocket(socketPath) {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 })
  fs.rmSync(socketPath, { force: true })
  await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const net = require('node:net'); const s = net.createServer(); s.listen(process.argv[1], () => process.exit(0)); s.on('error', (e) => { console.error(e); process.exit(1); });`,
        socketPath,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    let err = ''
    child.stderr.on('data', (d) => {
      err += d.toString('utf8')
    })
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`Failed to seed stale socket (${code}): ${err}`))
    })
  })
  assert.equal(fs.existsSync(socketPath), true, 'Stale Unix socket inode must exist on disk')
  assert.equal(fs.lstatSync(socketPath).isSocket(), true, 'Seeded path must be a Unix domain socket')
}

function baseIsolatedEnv(homeDir, extra = {}) {
  const workDir = path.join(homeDir, '_work')
  const sharedDir = path.join(homeDir, '_shared')
  const projectsDir = path.join(homeDir, '_projects')
  fs.mkdirSync(workDir, { recursive: true })
  fs.mkdirSync(sharedDir, { recursive: true })
  fs.mkdirSync(projectsDir, { recursive: true })
  return {
    ...process.env,
    AEXUS_BOT_HOME: homeDir,
    AEXUS_BOT_WORKSPACES: workDir,
    AEXUS_BOT_EMPLOYEE_WORKSPACES: workDir,
    AEXUS_BOT_SHARED_DIR: sharedDir,
    AEXUS_BOT_PROJECTS: projectsDir,
    AEXUS_BOT_PACKAGE_ROOT: root,
    AEXUS_BOT_BUILTIN_PLUGINS: path.join(temp, 'empty-plugins'),
    AEXUS_BOT_PLUGIN_DIRS: '',
    AEXUS_BOT_DISABLE_LOCAL_APP_CREDS: '1',
    AEXUS_BOT_HIDDEN: '1',
    ...extra,
  }
}

try {
  // ===========================================================================
  // Test 1 (R3-PRF-01 Gap 1): acquireRuntimeLockAsync() & acquireRuntimeLock()
  // release runtime.lock and exit listeners when socket probing throws/rejects
  // ===========================================================================
  {
    const lockBundle = path.join(temp, 'runtime-lock.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/runtime-lock.ts')],
      outfile: lockBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })
    const lockMod = require(lockBundle)

    // 1A: Live listening Unix socket rejects and cleans up runtime.lock
    const home1A = path.join(temp, 'h1a')
    const sock1A = path.join(temp, 's1a.sock')
    const lockFile1A = path.join(home1A, 'runtime.lock')
    const srv = net.createServer()
    await new Promise((resolve) => srv.listen(sock1A, resolve))
    const exitListenersBefore = process.listenerCount('exit')
    try {
      await assert.rejects(
        () => lockMod.acquireRuntimeLockAsync({ homeDir: home1A, socketPath: sock1A, probeTimeoutMs: 250 }),
        /An existing service owns or is probing this data directory/,
      )
      assert.equal(fs.existsSync(lockFile1A), false, 'Live socket rejection must remove runtime.lock')
      assert.equal(process.listenerCount('exit'), exitListenersBefore, 'Exit listener must be cleaned up on rejection')
    } finally {
      await new Promise((resolve) => srv.close(resolve))
      fs.rmSync(sock1A, { force: true })
    }

    // 1B: Synchronous throw inside net.createConnection during acquireRuntimeLockAsync releases runtime.lock
    const home1B = path.join(temp, 'h1b')
    const sock1B = path.join(temp, 's1b.sock')
    const lockFile1B = path.join(home1B, 'runtime.lock')
    await createStaleUnixSocket(sock1B)

    const origCreateConnection = net.createConnection
    net.createConnection = () => {
      // At this exact moment, acquireLockFileCoreSync MUST have already created runtime.lock
      assert.equal(fs.existsSync(lockFile1B), true, 'runtime.lock should be held while socket probe begins')
      throw new Error('Synthetic sun_path / probe failure')
    }
    try {
      await assert.rejects(
        () => lockMod.acquireRuntimeLockAsync({ homeDir: home1B, socketPath: sock1B, probeTimeoutMs: 250 }),
        /Synthetic sun_path \/ probe failure/,
      )
      assert.equal(fs.existsSync(lockFile1B), false, 'Unexpected probe throw in acquireRuntimeLockAsync MUST release runtime.lock')
      assert.equal(process.listenerCount('exit'), exitListenersBefore, 'Exit listener must not leak after probe throw')
    } finally {
      net.createConnection = origCreateConnection
    }

    // Also verify fs.existsSync throwing on socketPath releases runtime.lock in BOTH async and sync variants
    const origExistsSync = fs.existsSync
    fs.existsSync = function (p) {
      if (String(p) === sock1B) {
        const err = new Error('EACCES: permission denied probing socketPath')
        err.code = 'EACCES'
        throw err
      }
      return origExistsSync.call(fs, p)
    }
    try {
      await assert.rejects(
        () => lockMod.acquireRuntimeLockAsync({ homeDir: home1B, socketPath: sock1B, probeTimeoutMs: 250 }),
        /EACCES: permission denied probing socketPath/,
      )
      assert.equal(fs.existsSync(lockFile1B), false, 'fs.existsSync throw in acquireRuntimeLockAsync MUST release runtime.lock')

      assert.throws(
        () => lockMod.acquireRuntimeLock({ homeDir: home1B, socketPath: sock1B, probeTimeoutMs: 250 }),
        /EACCES: permission denied probing socketPath/,
      )
      assert.equal(fs.existsSync(lockFile1B), false, 'fs.existsSync throw in acquireRuntimeLock MUST release runtime.lock')
      assert.equal(process.listenerCount('exit'), exitListenersBefore, 'Exit listeners must remain balanced')
    } finally {
      fs.existsSync = origExistsSync
      fs.rmSync(sock1B, { force: true })
    }

    // Confirm subsequent clean acquisition succeeds on the same home1B directory (proving zero stale residue)
    const releaseAfterThrow = await lockMod.acquireRuntimeLockAsync({
      homeDir: home1B,
      socketPath: sock1B,
      probeTimeoutMs: 250,
    })
    assert.equal(fs.existsSync(lockFile1B), true)
    releaseAfterThrow()
    assert.equal(fs.existsSync(lockFile1B), false)

    pass('Test 1 (R3-PRF-01 Gap 1): acquireRuntimeLockAsync & acquireRuntimeLock release runtime.lock on live-socket rejection and unexpected probe throws')
  }

  // ===========================================================================
  // Test 2 (R3-PRF-01 Gap 2): startRuntimeAsync() non-blocking startup (0 spawnSync)
  // & startRuntime(notify, { releaseLock }) contract + startup-throw lock cleanup
  // ===========================================================================
  {
    const home2 = path.join(temp, 'h2')
    fs.mkdirSync(home2, { recursive: true, mode: 0o700 })
    const sock2 = controlEndpoint(home2)
    await createStaleUnixSocket(sock2)

    const runtimeHarness = path.join(temp, 'runtime-harness.cjs')
    await build({
      stdin: {
        resolveDir: root,
        loader: 'ts',
        contents: `
          export { startRuntime, startRuntimeAsync } from './src/main/runtime'
          export { handleRequest } from './src/main/server'
          export { operatorContext } from './src/main/authorization'
          export * as channelsMod from './src/main/channels'
        `,
      },
      outfile: runtimeHarness,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      external: ['electron'],
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const runnerScript = path.join(temp, 'run-test2.cjs')
    fs.writeFileSync(
      runnerScript,
      `
      const assert = require('node:assert/strict')
      const cp = require('node:child_process')
      const fs = require('node:fs')
      const path = require('node:path')

      let spawnSyncCalls = 0
      const origSpawnSync = cp.spawnSync
      cp.spawnSync = function (...args) {
        spawnSyncCalls++
        throw new Error('Unexpected blocking child_process.spawnSync during startRuntimeAsync: ' + JSON.stringify(args[0]))
      }

      ;(async () => {
        const homeDir = process.env.AEXUS_BOT_HOME
        const lockFile = path.join(homeDir, 'runtime.lock')
        const mod = require(${JSON.stringify(runtimeHarness)})

        // 2A: startRuntimeAsync() with pre-existing stale Unix socket uses non-blocking probe (0 spawnSync)
        const stop = await mod.startRuntimeAsync()
        assert.equal(spawnSyncCalls, 0, 'startRuntimeAsync must not invoke child_process.spawnSync')
        assert.equal(fs.existsSync(lockFile), true, 'runtime.lock must exist while runtime is active')

        const sessions = await mod.handleRequest(
          { id: 'r3-t2', cmd: 'session.list', args: { live: true, summary: true } },
          mod.operatorContext(),
        )
        assert.equal(Array.isArray(sessions), true, 'Core server must answer requests after startRuntimeAsync')

        let savedCallbackRan = false
        await stop(() => { savedCallbackRan = true })
        assert.equal(savedCallbackRan, true, 'StopRuntime must invoke optional saved() callback')
        assert.equal(fs.existsSync(lockFile), false, 'await stop() must remove runtime.lock')
        assert.equal(spawnSyncCalls, 0, 'Full startRuntimeAsync -> stop lifecycle must execute 0 spawnSync calls')

        // 2B: startRuntime(notify, { releaseLock }) uses injected releaseLock without calling acquireRuntimeLock()
        let injectedReleased = 0
        const customRelease = () => { injectedReleased++ }
        const stopInjected = mod.startRuntime(() => {}, { releaseLock: customRelease })
        assert.equal(spawnSyncCalls, 0, 'Injected releaseLock must bypass acquireRuntimeLock()')
        assert.equal(fs.existsSync(lockFile), false, 'Injected releaseLock must not create disk runtime.lock')
        await stopInjected()
        assert.equal(injectedReleased, 1, 'stop() must invoke injected releaseLock()')

        cp.spawnSync = origSpawnSync
        process.stdout.write('TEST2_OK\\n')
      })().catch((err) => {
        console.error(err)
        process.exit(1)
      })
      `,
    )

    const res2 = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [runnerScript], {
        env: baseIsolatedEnv(home2),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => (out += d.toString('utf8')))
      child.stderr.on('data', (d) => (err += d.toString('utf8')))
      child.on('exit', (code) => {
        if (code === 0 && out.includes('TEST2_OK')) resolve(out)
        else reject(new Error(`Test 2 child failed (code=${code}):\nSTDOUT:\n${out}\nSTDERR:\n${err}`))
      })
    })
    assert.ok(res2.includes('TEST2_OK'))

    // 2C standalone subprocess: verify synchronous throw inside startRuntime releases lock immediately
    const home2C = path.join(temp, 'h2c')
    fs.mkdirSync(home2C, { recursive: true, mode: 0o700 })
    // Place a directory where sessions.json should be OR make channels directory a regular file so startChannels() throws ENOTDIR/EEXIST!
    fs.writeFileSync(path.join(home2C, 'channels'), 'not-a-directory')
    const runner2C = path.join(temp, 'run-test2c.cjs')
    fs.writeFileSync(
      runner2C,
      `
      const assert = require('node:assert/strict')
      const fs = require('node:fs')
      const path = require('node:path')
      ;(async () => {
        const homeDir = process.env.AEXUS_BOT_HOME
        const lockFile = path.join(homeDir, 'runtime.lock')
        const mod = require(${JSON.stringify(runtimeHarness)})

        let customReleased = 0
        assert.throws(() => mod.startRuntime(() => {}, { releaseLock: () => { customReleased++ } }))
        assert.equal(customReleased, 1, 'startRuntime must call injected releaseLock when synchronous init throws')

        await assert.rejects(() => mod.startRuntimeAsync())
        assert.equal(fs.existsSync(lockFile), false, 'startRuntimeAsync must release runtime.lock when startRuntime throws')
        process.stdout.write('TEST2C_OK\\n')
      })().catch((err) => {
        console.error(err)
        process.exit(1)
      })
      `,
    )
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [runner2C], {
        env: baseIsolatedEnv(home2C),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => (out += d.toString('utf8')))
      child.stderr.on('data', (d) => (err += d.toString('utf8')))
      child.on('exit', (code) => {
        if (code === 0 && out.includes('TEST2C_OK')) resolve()
        else reject(new Error(`Test 2C child failed (code=${code}):\nSTDOUT:\n${out}\nSTDERR:\n${err}`))
      })
    })

    // 2D standalone subprocess: verify ensureHomeMigrated() runs BEFORE acquireRuntimeLockAsync() creates ~/.aexus-bot
    const fakeUserHome = path.join(temp, 'u2d')
    const aux2D = path.join(temp, 'aux2d')
    const legacyDir = path.join(fakeUserHome, 'AgentsCompany')
    const migratedDir = path.join(fakeUserHome, '.aexus-bot')
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(
      path.join(legacyDir, 'sessions.json'),
      JSON.stringify({ revision: 7, sessions: [], teams: [], preferences: { theme: 'space' } }) + '\n',
      { mode: 0o600 },
    )
    assert.equal(fs.existsSync(migratedDir), false, 'Precondition: ~/.aexus-bot must not exist before startRuntimeAsync')
    const runner2D = path.join(temp, 'run-test2d.cjs')
    fs.writeFileSync(
      runner2D,
      `
      const assert = require('node:assert/strict')
      const fs = require('node:fs')
      ;(async () => {
        const mod = require(${JSON.stringify(runtimeHarness)})
        const stop = await mod.startRuntimeAsync()
        assert.equal(fs.existsSync(${JSON.stringify(legacyDir)}), false, 'Legacy ~/AgentsCompany must be moved before lock creates ~/.aexus-bot')
        assert.equal(fs.existsSync(${JSON.stringify(path.join(migratedDir, 'migration.json'))}), true, 'migration.json must be written into ~/.aexus-bot')
        assert.equal(fs.existsSync(${JSON.stringify(path.join(migratedDir, 'runtime.lock'))}), true, 'runtime.lock must be held in migrated ~/.aexus-bot')
        await stop()
        assert.equal(fs.existsSync(${JSON.stringify(path.join(migratedDir, 'runtime.lock'))}), false, 'stop() must remove runtime.lock in migrated ~/.aexus-bot')
        process.stdout.write('TEST2D_OK\\n')
      })().catch((err) => {
        console.error(err)
        process.exit(1)
      })
      `,
    )
    await new Promise((resolve, reject) => {
      const env2D = baseIsolatedEnv(aux2D)
      delete env2D.AEXUS_BOT_HOME
      env2D.HOME = fakeUserHome
      env2D.USERPROFILE = fakeUserHome
      const child = spawn(process.execPath, [runner2D], {
        env: env2D,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => (out += d.toString('utf8')))
      child.stderr.on('data', (d) => (err += d.toString('utf8')))
      child.on('exit', (code) => {
        if (code === 0 && out.includes('TEST2D_OK')) resolve()
        else reject(new Error(`Test 2D child failed (code=${code}):\nSTDOUT:\n${out}\nSTDERR:\n${err}`))
      })
    })

    pass('Test 2 (R3-PRF-01 Gap 2): startRuntimeAsync starts Core with 0 spawnSync calls on stale socket, preserves migration-before-lock ordering, supports StartRuntimeOptions.releaseLock, and cleans lock on init throw')
  }

  // ===========================================================================
  // Test 3 (R3-PRF-01 Gap 3a): daemon.ts shutdown-during-startup race
  // (SIGTERM and IPC { type: 'aexus-bot:shutdown' } while startRuntimeAsync awaits)
  // ===========================================================================
  {
    const daemonBundle = path.join(temp, 'daemon-r3.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/daemon.ts')],
      outfile: daemonBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      define: { __AGENTS_PROJECT_ROOT__: 'undefined' },
      logLevel: 'silent',
    })

    // Preload hook delaying the initial stale-socket net.createConnection probe by 120ms
    // so SIGTERM / IPC shutdown deterministically lands mid-await while runtime.lock is held.
    const delayProbePreload = path.join(temp, 'delay-probe-preload.cjs')
    fs.writeFileSync(
      delayProbePreload,
      `
      const net = require('node:net')
      const origCreateConnection = net.createConnection
      let delayedOnce = false
      net.createConnection = function (...args) {
        if (!delayedOnce && typeof args[0] === 'string' && args[0].endsWith('.sock')) {
          delayedOnce = true
          const sock = new net.Socket()
          setTimeout(() => {
            const real = origCreateConnection.apply(net, args)
            real.on('connect', () => { real.destroy(); sock.emit('connect') })
            real.on('error', (err) => { sock.emit('error', err) })
          }, 120)
          return sock
        }
        return origCreateConnection.apply(net, args)
      }
      `,
    )

    for (const trigger of ['SIGTERM', 'IPC']) {
      const dHome = path.join(temp, `hd-${trigger.toLowerCase()}`)
      fs.mkdirSync(dHome, { recursive: true, mode: 0o700 })
      const dSock = controlEndpoint(dHome)
      const dLock = path.join(dHome, 'runtime.lock')
      await createStaleUnixSocket(dSock)

      const child = spawn(process.execPath, ['-r', delayProbePreload, daemonBundle], {
        env: baseIsolatedEnv(dHome),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => (out += d.toString('utf8')))
      child.stderr.on('data', (d) => (err += d.toString('utf8')))

      // Wait until acquireLockFileCoreSync has created runtime.lock and probe is suspended in the 120ms window
      const lockDeadline = Date.now() + 5000
      while (Date.now() < lockDeadline && !fs.existsSync(dLock)) {
        await delay(10)
      }
      assert.equal(fs.existsSync(dLock), true, `[daemon ${trigger}] runtime.lock must exist mid-startup probe`)

      // Trigger shutdown WHILE startRuntimeAsync() is still awaiting acquireRuntimeLockAsync()!
      if (trigger === 'SIGTERM') {
        child.kill('SIGTERM')
      } else {
        child.send({ type: 'aexus-bot:shutdown' })
      }

      const exitResult = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error(`Daemon ${trigger} hung during startup-abort:\nSTDOUT:${out}\nSTDERR:${err}`))
        }, 10000)
        child.on('exit', (code, signal) => {
          clearTimeout(timer)
          resolve({ code, signal })
        })
      })

      assert.equal(
        exitResult.code,
        0,
        `[daemon ${trigger}] Expected clean exit code 0, got code=${exitResult.code} signal=${exitResult.signal}\nSTDERR:\n${err}`,
      )
      assert.doesNotMatch(err, /TypeError|ReferenceError|UnhandledPromiseRejection/i)
      assert.equal(fs.existsSync(dLock), false, `[daemon ${trigger}] runtime.lock must NOT be leaked after startup-abort`)
      assert.equal(
        out.includes('Aexus Bot CLI service:'),
        false,
        `[daemon ${trigger}] Aborted startup must stop before announcing ready service`,
      )
    }

    pass('Test 3 (R3-PRF-01 Gap 3a): daemon.ts cleanly aborts mid-startup on SIGTERM and IPC shutdown without leaking runtime.lock')
  }

  // ===========================================================================
  // Test 4 (R3-PRF-01 Gap 3b): Electron index.ts stoppingHost / preparingQuit
  // quit-during-startup race guard (before-quit & SIGTERM mid-await + normal startup sanity)
  // ===========================================================================
  {
    const indexBundle = path.join(temp, 'index-r3.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/index.ts')],
      outfile: indexBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      packages: 'external',
      external: ['electron'],
      define: { __AGENTS_PROJECT_ROOT__: JSON.stringify(root) },
      logLevel: 'silent',
    })

    const electronHarnessRunner = path.join(temp, 'run-electron-index-test.cjs')
    fs.writeFileSync(
      electronHarnessRunner,
      `
      const assert = require('node:assert/strict')
      const { EventEmitter } = require('node:events')
      const fs = require('node:fs')
      const Module = require('node:module')
      const net = require('node:net')
      const path = require('node:path')
      const cp = require('node:child_process')

      const scenario = process.argv[2] // 'before-quit' | 'sigterm' | 'normal'
      const homeDir = process.env.AEXUS_BOT_HOME
      const lockFile = path.join(homeDir, 'runtime.lock')

      // Spy on spawnSync to prove Electron index.ts startup never invokes blocking spawnSync
      let spawnSyncCalls = 0
      cp.spawnSync = function (...args) {
        spawnSyncCalls++
        throw new Error('Unexpected blocking spawnSync in Electron index.ts startup: ' + args[0])
      }

      // Delay initial socket probe by 120ms so quit signal lands deterministically mid-await
      const origCreateConnection = net.createConnection
      let delayedOnce = false
      net.createConnection = function (...args) {
        if (!delayedOnce && typeof args[0] === 'string' && args[0].endsWith('.sock')) {
          delayedOnce = true
          const sock = new net.Socket()
          setTimeout(() => {
            const real = origCreateConnection.apply(net, args)
            real.on('connect', () => { real.destroy(); sock.emit('connect') })
            real.on('error', (err) => { sock.emit('error', err) })
          }, 120)
          return sock
        }
        return origCreateConnection.apply(net, args)
      }

      // Minimal event-faithful Electron mock for index.ts lifecycle testing (0 visible UI)
      const appEmitter = new EventEmitter()
      let readyResolve
      const readyPromise = new Promise((r) => { readyResolve = r })
      const allWindows = []
      let createdWindows = 0
      let finalQuitReached = false
      let resolveFinalQuit
      const finalQuitPromise = new Promise((r) => { resolveFinalQuit = r })

      class MockWebContents extends EventEmitter {
        constructor() {
          super()
          this.id = ++MockWebContents._seq
          this._destroyed = false
          this._zoom = 1
        }
        isDestroyed() { return this._destroyed }
        isCrashed() { return false }
        isFocused() { return false }
        send() {}
        setZoomFactor(z) { this._zoom = z }
        getZoomFactor() { return this._zoom }
        async setVisualZoomLevelLimits() {}
        setWindowOpenHandler() {}
        getBackgroundThrottling() { return false }
        setBackgroundThrottling() {}
      }
      MockWebContents._seq = 0

      class MockBrowserWindow extends EventEmitter {
        constructor(opts) {
          super()
          createdWindows++
          this.opts = opts
          this._destroyed = false
          this.webContents = new MockWebContents()
          allWindows.push(this)
        }
        static getAllWindows() { return allWindows.filter((w) => !w._destroyed) }
        isDestroyed() { return this._destroyed }
        isVisible() { return false }
        isFocused() { return false }
        isMinimized() { return false }
        show() {}
        showInactive() {}
        hide() {}
        focus() {}
        setBackgroundColor() {}
        getNormalBounds() { return { x: 0, y: 0, width: 1168, height: 1096 } }
        async loadURL() {}
        async loadFile() {}
        close() { this.destroy() }
        destroy() {
          if (this._destroyed) return
          this._destroyed = true
          this.webContents._destroyed = true
          this.webContents.emit('destroyed')
          this.emit('closed')
        }
      }

      const appMock = Object.assign(appEmitter, {
        setActivationPolicy() {},
        getPath(name) { return path.join(homeDir, '_electron_' + name) },
        setPath() {},
        requestSingleInstanceLock() { return true },
        whenReady() { return readyPromise },
        dock: { hide: async () => {}, show: async () => {} },
        show() {},
        quit() {
          let prevented = false
          const ev = { preventDefault() { prevented = true } }
          appEmitter.emit('before-quit', ev)
          if (!prevented) {
            finalQuitReached = true
            resolveFinalQuit()
          }
        },
        exit(_code) {
          finalQuitReached = true
          resolveFinalQuit()
        },
      })

      const ipcMainMock = Object.assign(new EventEmitter(), {
        handle() {},
        removeHandler() {},
      })
      const powerMonitorMock = new EventEmitter()
      const protocolMock = {
        registerSchemesAsPrivileged() {},
        handle() {},
        unhandle() {},
      }
      const nativeImageMock = {
        createFromBitmap() { return { setTemplateImage() {}, isEmpty: () => false } },
        createFromPath() { return { setTemplateImage() {}, isEmpty: () => false } },
        createEmpty() { return { setTemplateImage() {}, isEmpty: () => true } },
      }
      const menuMock = {
        buildFromTemplate: (tpl) => ({ items: tpl }),
        setApplicationMenu() {},
      }
      class MockTray extends EventEmitter {
        setToolTip() {}
        setContextMenu() {}
        destroy() {}
      }
      const electronMock = {
        app: appMock,
        BrowserWindow: MockBrowserWindow,
        powerMonitor: powerMonitorMock,
        protocol: protocolMock,
        shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder() {} },
        ipcMain: ipcMainMock,
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
        nativeImage: nativeImageMock,
        Menu: menuMock,
        Tray: MockTray,
        powerSaveBlocker: { start: () => 1, stop() {}, isStarted: () => false },
        screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1440, height: 900 } }) },
        session: { fromPartition: () => ({ protocol: protocolMock, webRequest: { onBeforeSendHeaders() {}, onHeadersReceived() {} }, setPermissionRequestHandler() {} }) },
        WebContentsView: class extends EventEmitter {},
      }

      const origLoad = Module._load
      Module._load = function (request, parent, isMain) {
        if (request === 'electron') return electronMock
        return origLoad.call(this, request, parent, isMain)
      }

      require(${JSON.stringify(indexBundle)})

      ;(async () => {
        readyResolve()
        // Wait until acquireRuntimeLockAsync acquires runtime.lock on disk and suspends on the 120ms probe
        const deadline = Date.now() + 5000
        while (Date.now() < deadline && !fs.existsSync(lockFile)) {
          await new Promise((r) => setTimeout(r, 10))
        }
        assert.equal(fs.existsSync(lockFile), true, '[' + scenario + '] runtime.lock must exist mid-startup')

        if (scenario === 'before-quit') {
          assert.equal(createdWindows, 0, 'No window should exist while startRuntimeAsync is pending')
          appMock.quit()
          await finalQuitPromise
          assert.equal(finalQuitReached, true)
          assert.equal(createdWindows, 0, '[before-quit] BrowserWindow MUST NOT be constructed when quit starts mid-await')
          assert.equal(fs.existsSync(lockFile), false, '[before-quit] stopFn() must release runtime.lock')
          assert.equal(spawnSyncCalls, 0, '[before-quit] 0 spawnSync calls')
        } else if (scenario === 'sigterm') {
          assert.equal(createdWindows, 0, 'No window should exist while startRuntimeAsync is pending')
          process.emit('SIGTERM', 'SIGTERM')
          await finalQuitPromise
          assert.equal(finalQuitReached, true)
          assert.equal(createdWindows, 0, '[sigterm] BrowserWindow MUST NOT be constructed when SIGTERM fires mid-await')
          assert.equal(fs.existsSync(lockFile), false, '[sigterm] stopFn() must release runtime.lock')
          assert.equal(spawnSyncCalls, 0, '[sigterm] 0 spawnSync calls')
        } else if (scenario === 'normal') {
          // Wait for normal startup to finish and construct hidden mainWindow
          const winDeadline = Date.now() + 5000
          while (Date.now() < winDeadline && createdWindows === 0) {
            await new Promise((r) => setTimeout(r, 15))
          }
          assert.equal(createdWindows, 1, '[normal] Hidden mainWindow must be created on normal non-aborted startup')
          assert.equal(allWindows[0].opts.show, false, '[normal] BrowserWindow must start hidden (show: false)')
          assert.equal(fs.existsSync(lockFile), true, '[normal] runtime.lock held while running')
          assert.equal(spawnSyncCalls, 0, '[normal] 0 spawnSync calls during Electron startup')

          // Now quit normally via SIGTERM (stoppingHost = true -> app.quit()) and verify clean teardown
          process.emit('SIGTERM', 'SIGTERM')
          await finalQuitPromise
          assert.equal(fs.existsSync(lockFile), false, '[normal] Quit after startup releases runtime.lock')
        }

        process.stdout.write('ELECTRON_SCENARIO_OK:' + scenario + '\\n')
        process.exit(0)
      })().catch((err) => {
        console.error(err)
        process.exit(1)
      })
      `,
    )

    for (const scenario of ['before-quit', 'sigterm', 'normal']) {
      const eHome = path.join(temp, `he-${scenario}`)
      fs.mkdirSync(eHome, { recursive: true, mode: 0o700 })
      await createStaleUnixSocket(controlEndpoint(eHome))

      await new Promise((resolve, reject) => {
        // Note: AEXUS_BOT_HIDDEN=1 is set and AEXUS_BOT_HEADLESS is NOT set so createWindow() is exercised!
        const env = baseIsolatedEnv(eHome)
        delete env.AEXUS_BOT_HEADLESS
        const child = spawn(process.execPath, [electronHarnessRunner, scenario], {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (d) => (out += d.toString('utf8')))
        child.stderr.on('data', (d) => (err += d.toString('utf8')))
        child.on('exit', (code) => {
          if (code === 0 && out.includes(`ELECTRON_SCENARIO_OK:${scenario}`)) resolve()
          else reject(new Error(`Electron scenario ${scenario} failed (code=${code}):\nSTDOUT:\n${out}\nSTDERR:\n${err}`))
        })
      })
      assert.equal(fs.existsSync(path.join(eHome, 'runtime.lock')), false)
    }

    pass('Test 4 (R3-PRF-01 Gap 3b): Electron index.ts aborts startup cleanly on mid-await before-quit & SIGTERM (createdWindows === 0, runtime.lock deleted, 0 spawnSync) and creates hidden window on normal startup')
  }

  console.log('\nALL SEAT-07 ROUND-3 REGRESSION CHECKS PASSED (' + checks.length + ' suites)')
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
