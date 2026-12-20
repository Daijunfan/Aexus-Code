// Seat 04 Round 4 Regression Suite (R4-REL-01):
// Verifies bounded teardown & error rollback in src/main/bot-bridge/electron-host-fetch.ts (installNetworkTap)
// so frozen/crashed WebContents never wedge entry.tapQueue or leak attached debuggers.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const root = path.resolve(import.meta.dirname, '..')

const tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r4-04-home-')))
const savedEnv = { ...process.env }
process.env.AEXUS_BOT_HOME = tempHome
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

let passed = 0
function pass(label) {
  passed += 1
  console.log(`PASS [${passed}] ${label}`)
}

function createStubbedView(key = 'web:test-tap', providerId = 'chatgpt') {
  const wcEmitter = new EventEmitter()
  const dbgEmitter = new EventEmitter()

  let destroyed = false
  let attached = false
  const executedScripts = []
  const cdpCommands = []
  let attachCalls = 0
  let detachCalls = 0

  let jsImpl = async (script) => {
    executedScripts.push(script)
    return true
  }
  let cdpImpl = async (method, params) => {
    cdpCommands.push({ method, params })
    return {}
  }
  let isAttachedOverride = null

  const dbg = {
    on: dbgEmitter.on.bind(dbgEmitter),
    once: dbgEmitter.once.bind(dbgEmitter),
    removeListener: dbgEmitter.removeListener.bind(dbgEmitter),
    emit: dbgEmitter.emit.bind(dbgEmitter),
    listenerCount: dbgEmitter.listenerCount.bind(dbgEmitter),
    isAttached() {
      if (isAttachedOverride) return isAttachedOverride()
      return attached
    },
    attach(version) {
      assert.equal(version, '1.3')
      attachCalls += 1
      attached = true
    },
    detach() {
      detachCalls += 1
      attached = false
    },
    sendCommand(method, params) {
      return Promise.resolve().then(() => cdpImpl(method, params))
    },
  }

  const wc = {
    on: wcEmitter.on.bind(wcEmitter),
    once: wcEmitter.once.bind(wcEmitter),
    removeListener: wcEmitter.removeListener.bind(wcEmitter),
    emit: wcEmitter.emit.bind(wcEmitter),
    listenerCount: wcEmitter.listenerCount.bind(wcEmitter),
    debugger: dbg,
    isDestroyed() {
      return destroyed
    },
    executeJavaScript(script, userGesture) {
      assert.equal(userGesture, true)
      return Promise.resolve().then(() => jsImpl(script))
    },
    executeJavaScriptInIsolatedWorld(_worldId, scripts) {
      return Promise.resolve().then(() => jsImpl(scripts?.[0]?.code ?? ''))
    },
  }

  const entry = {
    key,
    providerId,
    partition: 'persist:chats-chatgpt',
    view: { webContents: wc },
    url: 'https://chatgpt.com/',
    createdAt: new Date().toISOString(),
    lastUsedAt: Date.now(),
    attached: false,
    debuggerAttached: false,
    focusEmulationHeld: 0,
    networkEnabled: false,
    wsBridgeReady: false,
    streamTapBindingReady: false,
    streamTapInjected: false,
    taps: new Map(),
    webSockets: new Map(),
    requestsById: new Map(),
    wsUrlsById: new Map(),
    activeTapStreamsByUrl: new Map(),
    recentTapUrls: new Map(),
    tapQueue: Promise.resolve(),
    debuggerListener: undefined,
    detachListener: undefined,
  }

  const views = new Map([[key, entry]])
  const ctx = {
    views,
  }

  return {
    ctx,
    entry,
    wc,
    dbg,
    executedScripts,
    cdpCommands,
    getStats: () => ({ attachCalls, detachCalls, attached, destroyed }),
    setJsImpl: (fn) => {
      jsImpl = fn
    },
    setCdpImpl: (fn) => {
      cdpImpl = fn
    },
    setIsAttachedOverride: (fn) => {
      isAttachedOverride = fn
    },
    setDestroyed: (val) => {
      destroyed = val
    },
    setAttachedRaw: (val) => {
      attached = val
    },
  }
}

try {
  // ---------------------------------------------------------------------------
  // 1. Static Hygiene & LOC Bound Check
  // ---------------------------------------------------------------------------
  const fetchSrcPath = path.join(root, 'src/main/bot-bridge/electron-host-fetch.ts')
  const fetchSrc = fs.readFileSync(fetchSrcPath, 'utf8')
  const fetchLoc = fetchSrc.split('\n').length
  assert.ok(fetchLoc <= 799, `electron-host-fetch.ts must remain <= 799 LOC (got ${fetchLoc})`)

  const installTapSlice = fetchSrc.slice(fetchSrc.indexOf('export async function installNetworkTap'))
  assert.ok(installTapSlice.length > 0, 'installNetworkTap export must exist')
  assert.equal(
    /wc\.executeJavaScript\s*\(/.test(installTapSlice),
    false,
    'installNetworkTap must never invoke unbounded wc.executeJavaScript directly',
  )
  assert.equal(
    /wc\.debugger\.sendCommand\s*\(/.test(installTapSlice),
    false,
    'installNetworkTap must never invoke unbounded wc.debugger.sendCommand directly',
  )
  pass('Static check: electron-host-fetch.ts <= 799 LOC and installNetworkTap contains zero raw unbounded wc calls')

  // Bundle electron-host-fetch.ts for deterministic Node execution
  const bundleOut = path.join(tempHome, 'seat-r4-04-fetch.cjs')
  await esbuild({
    entryPoints: [fetchSrcPath],
    outfile: bundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    logLevel: 'silent',
  })
  const hostFetch = require(bundleOut)
  assert.equal(typeof hostFetch.installNetworkTap, 'function')

  // ---------------------------------------------------------------------------
  // 2. Healthy Lifecycle: install -> dispatch events -> idempotent removeTap -> release debugger
  // ---------------------------------------------------------------------------
  {
    const h = createStubbedView('web:healthy')
    const events = []
    const removeTap = await hostFetch.installNetworkTap(
      h.ctx,
      'web:healthy',
      { urlPatterns: ['https://chatgpt.com/backend-api/*'] },
      (ev) => events.push(ev),
    )
    assert.equal(h.entry.debuggerAttached, true)
    assert.equal(h.entry.networkEnabled, true)
    assert.equal(h.entry.taps.size, 1)

    h.dbg.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'req-1',
      request: { url: 'https://chatgpt.com/backend-api/conversation', method: 'POST' },
    })
    assert.equal(events.length, 1)
    assert.equal(events[0].kind, 'request')

    removeTap()
    removeTap() // idempotent second call
    await h.entry.tapQueue

    assert.equal(h.entry.taps.size, 0)
    assert.equal(h.entry.networkEnabled, false)
    assert.equal(h.entry.debuggerAttached, false)
    assert.equal(h.getStats().attached, false)
    assert.equal(h.getStats().detachCalls, 1)
    assert.ok(h.executedScripts.includes('window.__aexusNetStreamTapActive = false'))
    assert.ok(h.cdpCommands.some((c) => c.method === 'Network.disable'))
    pass('Healthy installNetworkTap -> dispatch -> removeTap disables Network and detaches debugger cleanly')
  }

  // ---------------------------------------------------------------------------
  // 3. Frozen wc.executeJavaScript on removeTap settles <= 4s and does NOT wedge tapQueue
  // ---------------------------------------------------------------------------
  {
    const h = createStubbedView('web:frozen-js')
    const removeTap1 = await hostFetch.installNetworkTap(
      h.ctx,
      'web:frozen-js',
      { urlPatterns: ['*'] },
      () => {},
    )
    assert.equal(h.entry.debuggerAttached, true)
    assert.equal(h.entry.networkEnabled, true)

    // Simulate renderer main-thread freeze during teardown executeJavaScript
    h.setJsImpl(
      (script) =>
        new Promise(() => {
          h.executedScripts.push(`HUNG:${script}`)
        }),
    )

    const t0 = Date.now()
    removeTap1()
    await h.entry.tapQueue
    const elapsedMs = Date.now() - t0

    assert.ok(
      elapsedMs >= 1800 && elapsedMs <= 4000,
      `Frozen executeJavaScript in removeTap must time out cleanly within <= 4000ms (got ${elapsedMs}ms)`,
    )
    assert.equal(h.entry.networkEnabled, false, 'entry.networkEnabled must be cleared after JS timeout')
    assert.equal(h.entry.debuggerAttached, false, 'maybeReleaseDebugger must detach debugger after JS timeout')
    assert.equal(h.getStats().attached, false, 'wc.debugger must be detached')
    assert.ok(
      h.cdpCommands.some((c) => c.method === 'Network.disable'),
      'Network.disable must still execute when executeJavaScript times out',
    )
    assert.equal(h.wc.listenerCount('did-navigate'), 0, 'executeJsWithGuard must clean up did-navigate listener')
    assert.equal(h.wc.listenerCount('render-process-gone'), 0, 'executeJsWithGuard must clean up crash listener')

    // Restore responsive JS and verify subsequent installNetworkTap on SAME entry is NOT wedged!
    h.setJsImpl(async (script) => {
      h.executedScripts.push(script)
      return true
    })
    const events2 = []
    const tReinstall = Date.now()
    const removeTap2 = await hostFetch.installNetworkTap(
      h.ctx,
      'web:frozen-js',
      { urlPatterns: ['https://chatgpt.com/*'] },
      (ev) => events2.push(ev),
    )
    assert.ok(Date.now() - tReinstall < 1000, 'Subsequent installNetworkTap must execute immediately without tapQueue wedge')
    assert.equal(h.entry.debuggerAttached, true)
    assert.equal(h.entry.networkEnabled, true)

    h.dbg.emit('message', {}, 'Network.requestWillBeSent', {
      requestId: 'req-after-js-freeze',
      request: { url: 'https://chatgpt.com/backend-api/me', method: 'GET' },
    })
    assert.equal(events2.length, 1)

    removeTap2()
    await h.entry.tapQueue
    assert.equal(h.entry.debuggerAttached, false)
    pass(`Frozen wc.executeJavaScript during removeTap settled in ${elapsedMs}ms (<= 4s), detached debugger, and allowed subsequent tap`)
  }

  // ---------------------------------------------------------------------------
  // 4. Frozen wc.debugger.sendCommand('Network.disable') on removeTap settles <= 4s and does NOT wedge tapQueue
  // ---------------------------------------------------------------------------
  {
    const h = createStubbedView('web:frozen-cdp')
    const removeTap1 = await hostFetch.installNetworkTap(
      h.ctx,
      'web:frozen-cdp',
      { urlPatterns: ['*'] },
      () => {},
    )
    assert.equal(h.entry.debuggerAttached, true)
    assert.equal(h.entry.networkEnabled, true)

    // Make Network.disable return a never-settling promise
    h.setCdpImpl((method, params) => {
      h.cdpCommands.push({ method, params })
      if (method === 'Network.disable') {
        return new Promise(() => {})
      }
      return Promise.resolve({})
    })

    const t0 = Date.now()
    removeTap1()
    await h.entry.tapQueue
    const elapsedMs = Date.now() - t0

    assert.ok(
      elapsedMs >= 2800 && elapsedMs <= 4000,
      `Frozen Network.disable in removeTap must time out cleanly within <= 4000ms (got ${elapsedMs}ms)`,
    )
    assert.equal(h.entry.networkEnabled, false)
    assert.equal(h.entry.debuggerAttached, false, 'maybeReleaseDebugger must run in finally after CDP timeout')
    assert.equal(h.getStats().attached, false, 'wc.debugger must be detached after CDP timeout')

    // Restore responsive CDP and prove entry.tapQueue is NOT wedged
    h.setCdpImpl(async (method, params) => {
      h.cdpCommands.push({ method, params })
      return {}
    })
    const tReinstall = Date.now()
    const removeTap2 = await hostFetch.installNetworkTap(
      h.ctx,
      'web:frozen-cdp',
      { urlPatterns: ['*'] },
      () => {},
    )
    assert.ok(Date.now() - tReinstall < 1000, 'Subsequent installNetworkTap must execute immediately after CDP timeout')
    assert.equal(h.entry.debuggerAttached, true)
    assert.equal(h.entry.networkEnabled, true)

    removeTap2()
    await h.entry.tapQueue
    assert.equal(h.entry.debuggerAttached, false)
    pass(`Frozen Network.disable during removeTap settled in ${elapsedMs}ms (<= 4s), detached debugger, and allowed subsequent tap`)
  }

  // ---------------------------------------------------------------------------
  // 5. Renderer crash (render-process-gone) mid-removeTap aborts immediately (< 500ms)
  // ---------------------------------------------------------------------------
  {
    const h = createStubbedView('web:crash-mid-remove')
    const removeTap = await hostFetch.installNetworkTap(
      h.ctx,
      'web:crash-mid-remove',
      { urlPatterns: ['*'] },
      () => {},
    )

    h.setJsImpl(() => new Promise(() => {}))
    h.setCdpImpl((method) => {
      if (method === 'Network.disable') return new Promise(() => {})
      return Promise.resolve({})
    })

    const t0 = Date.now()
    removeTap()
    setTimeout(() => {
      h.setAttachedRaw(false)
      h.wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    }, 60)

    await h.entry.tapQueue
    const elapsedMs = Date.now() - t0
    assert.ok(elapsedMs < 600, `Crash mid-teardown must abort immediately without waiting full timeout (got ${elapsedMs}ms)`)
    assert.equal(h.entry.networkEnabled, false)
    assert.equal(h.entry.debuggerAttached, false)
    pass(`render-process-gone mid-teardown aborted fast (${elapsedMs}ms) and released debugger state`)
  }

  // ---------------------------------------------------------------------------
  // 6. Error rollback on initial installNetworkTap failure uses bounded Network.disable & releases debugger
  // ---------------------------------------------------------------------------
  {
    const h = createStubbedView('web:rollback-bounded')

    // 6a. Fast rollback when Runtime.enable fails and Network.disable hangs forever
    h.setCdpImpl((method, params) => {
      h.cdpCommands.push({ method, params })
      if (method === 'Runtime.enable') {
        return Promise.reject(new Error('Simulated Runtime.enable failure'))
      }
      if (method === 'Network.disable') {
        return new Promise(() => {})
      }
      return Promise.resolve({})
    })

    const t0 = Date.now()
    await assert.rejects(
      () => hostFetch.installNetworkTap(h.ctx, 'web:rollback-bounded', { urlPatterns: ['*'] }, () => {}),
      /Simulated Runtime\.enable failure/,
    )
    const elapsedMs = Date.now() - t0

    assert.ok(
      elapsedMs >= 2800 && elapsedMs <= 4000,
      `Error rollback with hung Network.disable must settle within <= 4000ms (got ${elapsedMs}ms)`,
    )
    assert.equal(h.entry.taps.size, 0)
    assert.equal(h.entry.networkEnabled, false, 'Rollback must reset entry.networkEnabled = false')
    assert.equal(h.entry.debuggerAttached, false, 'Rollback must invoke maybeReleaseDebugger in finally')
    assert.equal(h.getStats().attached, false, 'Rollback must detach wc.debugger')

    // 6b. Prove entry.tapQueue is unblocked after failed installNetworkTap rollback
    h.setCdpImpl(async (method, params) => {
      h.cdpCommands.push({ method, params })
      return {}
    })
    const removeTapRecovered = await hostFetch.installNetworkTap(
      h.ctx,
      'web:rollback-bounded',
      { urlPatterns: ['*'] },
      () => {},
    )
    assert.equal(h.entry.debuggerAttached, true)
    assert.equal(h.entry.networkEnabled, true)
    assert.equal(h.entry.taps.size, 1)

    removeTapRecovered()
    await h.entry.tapQueue
    assert.equal(h.entry.debuggerAttached, false)
    pass(`Initial installNetworkTap error rollback with hung Network.disable settled in ${elapsedMs}ms (<= 4s), detached debugger, and kept tapQueue unblocked`)
  }

  // ---------------------------------------------------------------------------
  // 7. finally { maybeReleaseDebugger(entry) } guarantee on unexpected synchronous throw in removeTap
  // ---------------------------------------------------------------------------
  {
    const h = createStubbedView('web:finally-guard')
    const removeTap = await hostFetch.installNetworkTap(
      h.ctx,
      'web:finally-guard',
      { urlPatterns: ['*'] },
      () => {},
    )
    let threwOnce = false
    h.setIsAttachedOverride(() => {
      if (!threwOnce) {
        threwOnce = true
        throw new Error('Unexpected synchronous debugger.isAttached error')
      }
      return true
    })

    removeTap()
    await h.entry.tapQueue.catch(() => {})
    h.setIsAttachedOverride(null)

    assert.equal(threwOnce, true)
    assert.equal(h.entry.debuggerAttached, false, 'finally block must still run maybeReleaseDebugger(entry)')
    assert.equal(h.getStats().attached, false)

    // Subsequent tap still works
    const removeTap2 = await hostFetch.installNetworkTap(
      h.ctx,
      'web:finally-guard',
      { urlPatterns: ['*'] },
      () => {},
    )
    assert.equal(h.entry.debuggerAttached, true)
    removeTap2()
    await h.entry.tapQueue
    assert.equal(h.entry.debuggerAttached, false)
    pass('try/finally guarantee in removeTap always executes maybeReleaseDebugger(entry) even on unexpected throws')
  }

  // ---------------------------------------------------------------------------
  // 8. Real Hidden Electron CDP installNetworkTap -> removeTap -> re-install E2E (zero visible windows)
  // ---------------------------------------------------------------------------
  {
    const localServer = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      if (u.pathname === '/tap-page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><div id="ok">tap</div></body></html>')
        return
      }
      if (u.pathname.startsWith('/api/ping')) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, seq: u.searchParams.get('seq') || '0' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${localServer.address().port}`

    try {
      const runnerTs = path.join(tempHome, 'seat-r4-04-electron-runner.ts')
      const runnerCjs = path.join(tempHome, 'seat-r4-04-electron-runner.cjs')
      fs.writeFileSync(
        runnerTs,
        `
import assert from 'node:assert/strict'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import { ElectronNativeWebHost } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host.ts'))}

const HOME_DIR = process.env.AEXUS_BOT_HOME!
const BASE_URL = process.env.SEAT_R4_04_BASE!

app.setPath('userData', path.join(HOME_DIR, 'electron-user-data'))
app.dock?.hide?.()

function assertAllWindowsHidden(stage: string) {
  for (const w of BrowserWindow.getAllWindows()) {
    assert.equal(w.isVisible(), false, \`Visible window detected at \${stage}\`)
  }
}

app.whenReady().then(async () => {
  const mainWin = new BrowserWindow({
    width: 800,
    height: 600,
    show: false,
    webPreferences: { sandbox: true },
  })
  assertAllWindowsHidden('startup')

  const host = new ElectronNativeWebHost({
    getMainWindow: () => mainWin,
    isHiddenMode: () => true,
  })

  try {
    await host.ensureView('web:r4-04', 'chatgpt', \`\${BASE_URL}/tap-page\`)
    assertAllWindowsHidden('after ensureView')

    const entry = (host as any).views.get('web:r4-04')
    assert.ok(entry, 'ManagedView entry must exist')

    const seen1: string[] = []
    const removeTap1 = await host.installNetworkTap(
      'web:r4-04',
      { urlPatterns: [\`\${BASE_URL}/api/ping*\`] },
      (ev) => {
        if (ev.chunk) seen1.push(ev.chunk)
      },
    )
    assert.equal(entry.debuggerAttached, true)
    assert.equal(entry.view.webContents.debugger.isAttached(), true)

    await host.executeInView('web:r4-04', \`fetch(\${JSON.stringify(\`\${BASE_URL}/api/ping?seq=1\`)})\`).then((r: any) => r)
    await host.executeInView('web:r4-04', \`fetch(\${JSON.stringify(\`\${BASE_URL}/api/ping?seq=1a\`)}).then((r) => r.text())\`)
    await new Promise((r) => setTimeout(r, 80))
    assert.ok(seen1.some((c) => c.includes('"seq":"1')), 'First network tap must capture stream chunk')

    removeTap1()
    await entry.tapQueue
    assert.equal(entry.networkEnabled, false)
    assert.equal(entry.debuggerAttached, false)
    assert.equal(entry.view.webContents.debugger.isAttached(), false)
    const activeFlagAfterRemove = await host.executeInView<boolean>('web:r4-04', 'Boolean(window.__aexusNetStreamTapActive)')
    assert.equal(activeFlagAfterRemove, false, 'removeTap must set window.__aexusNetStreamTapActive = false')

    // Re-install tap on same view and verify debugger re-attaches and captures seq=2
    const seen2: string[] = []
    const removeTap2 = await host.installNetworkTap(
      'web:r4-04',
      { urlPatterns: [\`\${BASE_URL}/api/ping*\`] },
      (ev) => {
        if (ev.chunk) seen2.push(ev.chunk)
      },
    )
    assert.equal(entry.debuggerAttached, true)
    assert.equal(entry.view.webContents.debugger.isAttached(), true)
    await host.executeInView('web:r4-04', \`fetch(\${JSON.stringify(\`\${BASE_URL}/api/ping?seq=2\`)}).then((r) => r.text())\`)
    await new Promise((r) => setTimeout(r, 80))
    assert.ok(seen2.some((c) => c.includes('"seq":"2"')), 'Re-installed network tap must capture seq=2')

    removeTap2()
    await entry.tapQueue
    assert.equal(entry.debuggerAttached, false)
    assert.equal(entry.view.webContents.debugger.isAttached(), false)

    assertAllWindowsHidden('final')
    host.dispose()
    mainWin.destroy()
    console.log('SEAT_R4_04_ELECTRON_OK')
    app.exit(0)
  } catch (err) {
    console.error(err)
    host.dispose()
    if (!mainWin.isDestroyed()) mainWin.destroy()
    app.exit(1)
  }
})
`,
      )

      await esbuild({
        entryPoints: [runnerTs],
        outfile: runnerCjs,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node22',
        external: ['electron'],
        logLevel: 'silent',
      })

      const electronEnv = {
        ...process.env,
        AEXUS_BOT_HOME: tempHome,
        AEXUS_BOT_HIDDEN: '1',
        SEAT_R4_04_BASE: baseUrl,
      }
      delete electronEnv.ELECTRON_RUN_AS_NODE
      delete electronEnv.AEXUS_BOT_HEADLESS

      const res = await new Promise((resolve, reject) => {
        const child = spawn(electronPath, [runnerCjs], {
          env: electronEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (d) => {
          stdout += d.toString('utf8')
        })
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8')
        })
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error(`Hidden Electron tap test timed out.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`))
        }, 25_000)
        child.on('exit', (code, signal) => {
          clearTimeout(timer)
          resolve({ code, signal, stdout, stderr })
        })
        child.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })

      assert.equal(
        res.code,
        0,
        `Hidden Electron tap runner failed (code=${res.code}, signal=${res.signal}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
      )
      assert.ok(res.stdout.includes('SEAT_R4_04_ELECTRON_OK'))
      pass('Real hidden Electron WebContentsView CDP installNetworkTap -> removeTap -> re-install verified with zero visible windows')
    } finally {
      try {
        localServer.close()
      } catch {
        // ignore
      }
    }
  }

  console.log(`\nALL ${passed} CHECKS PASSED in test/seat-r4-04-tap-teardown-test.mjs`)
} finally {
  Object.keys(process.env).forEach((k) => {
    if (!(k in savedEnv)) delete process.env[k]
  })
  Object.assign(process.env, savedEnv)
  fs.rmSync(tempHome, { recursive: true, force: true })
}
