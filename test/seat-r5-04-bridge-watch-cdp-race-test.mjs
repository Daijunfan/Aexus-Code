// Seat 04 Round 5 Regression Suite (R5-REL-02, R5-REL-05):
// 1. R5-REL-02: dot-native-watch.ts closing a CONNECTING ws settles cleanly with 0 uncaught 'error'
//    exceptions and 0 unsettled promises; synchronous throws in sendSubscriptions produce 0 unhandled rejections.
// 2. R5-REL-05: Concurrent withTransientFocusEmulation exiting while installNetworkTap (or openWebSocketInView)
//    awaits CDP setup never detaches wc.debugger mid-setup, and failed tap rollback never detaches under active focus emulation.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import v8 from 'node:v8'
import { build as esbuild } from 'esbuild'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const root = path.resolve(import.meta.dirname, '..')

const tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-r5-04-home-')))
const savedEnv = { ...process.env }
process.env.AEXUS_BOT_HOME = tempHome
process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS = '1'

let passed = 0
function pass(label) {
  passed += 1
  console.log(`PASS [${passed}] ${label}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const uncaughtExceptions = []
const unhandledRejections = []
const onUncaughtException = (err) => {
  uncaughtExceptions.push(err)
}
const onUnhandledRejection = (reason) => {
  unhandledRejections.push(reason)
}
process.on('uncaughtException', onUncaughtException)
process.on('unhandledRejection', onUnhandledRejection)

function assertZeroProcessErrors(context) {
  assert.equal(
    uncaughtExceptions.length,
    0,
    `Expected 0 uncaughtException during ${context}, got: ${uncaughtExceptions.map((e) => e?.stack || String(e)).join('\n')}`,
  )
  assert.equal(
    unhandledRejections.length,
    0,
    `Expected 0 unhandledRejection during ${context}, got: ${unhandledRejections.map((e) => e?.stack || String(e)).join('\n')}`,
  )
}

function createStrictStubbedView(key = 'web:r5-04-race', providerId = 'chatgpt') {
  const wcEmitter = new EventEmitter()
  const dbgEmitter = new EventEmitter()

  let destroyed = false
  let attached = false
  let attachCalls = 0
  let detachCalls = 0
  const cdpCommands = []
  const executedScripts = []

  let jsImpl = async (script) => {
    executedScripts.push(script)
    if (script.includes('pickEl')) {
      return { x: 24, y: 16 }
    }
    return true
  }
  let cdpImpl = async (method, params) => {
    cdpCommands.push({ method, params })
    return {}
  }

  const dbg = {
    on: dbgEmitter.on.bind(dbgEmitter),
    once: dbgEmitter.once.bind(dbgEmitter),
    removeListener: dbgEmitter.removeListener.bind(dbgEmitter),
    emit: dbgEmitter.emit.bind(dbgEmitter),
    listenerCount: dbgEmitter.listenerCount.bind(dbgEmitter),
    isAttached() {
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
      return Promise.resolve().then(async () => {
        if (!attached) {
          throw new Error(`Debugger is not attached to the web contents (during ${method})`)
        }
        const out = await cdpImpl(method, params)
        if (!attached && method !== 'Emulation.setFocusEmulationEnabled' && method !== 'Network.disable') {
          throw new Error(`Debugger detached mid-command (${method})`)
        }
        return out
      })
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

  const ctx = {
    views: new Map([[key, entry]]),
  }

  return {
    ctx,
    entry,
    wc,
    dbg,
    cdpCommands,
    executedScripts,
    getStats: () => ({ attachCalls, detachCalls, attached, destroyed }),
    setJsImpl: (fn) => {
      jsImpl = fn
    },
    setCdpImpl: (fn) => {
      cdpImpl = fn
    },
  }
}

const serversToClose = []

try {
  // Bundle owned modules into a single CJS artifact for deterministic Node testing
  const entryTs = path.join(tempHome, 'seat-r5-04-entry.ts')
  const bundleCjs = path.join(tempHome, 'seat-r5-04-bundle.cjs')
  fs.writeFileSync(
    entryTs,
    `
export { default as WebSocket, WebSocketServer } from 'ws'
export { runDotNativeWatch } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/dot-native-watch.ts'))}
export * as hostFetch from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host-fetch.ts'))}
export * as hostViews from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host-views.ts'))}
`,
  )
  await esbuild({
    entryPoints: [entryTs],
    outfile: bundleCjs,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    nodePaths: [path.join(root, 'node_modules')],
    plugins: [
      {
        name: 'stub-electron-in-node',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub-electron' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-electron' }, () => ({
            contents: 'module.exports = {}',
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'silent',
  })
  const { WebSocket, WebSocketServer, runDotNativeWatch, hostFetch, hostViews } = require(bundleCjs)

  // ===========================================================================
  // 1. R5-REL-02a: Closing dot-native-watch while ws is CONNECTING
  //    - 0 uncaught 'error' exceptions
  //    - 0 unsettled connect() promises
  //    - 0 post-stop error callbacks
  // ===========================================================================
  {
    const upgradeSockets = []
    let upgradeReceived = deferred()
    const hangingWsServer = http.createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    hangingWsServer.on('upgrade', (_req, socket) => {
      socket.on('error', () => {})
      socket.on('end', () => socket.destroy())
      upgradeSockets.push(socket)
      upgradeReceived.resolve(socket)
      // Deliberately hold handshake in CONNECTING (no 101 response yet)
    })
    await new Promise((resolve) => hangingWsServer.listen(0, '127.0.0.1', resolve))
    serversToClose.push(hangingWsServer)
    const wsPort = hangingWsServer.address().port

    // Track promises created inside runDotNativeWatch / connect() via v8.promiseHooks
    const binding = {
      provider: 'dots',
      remoteId: 'room-connecting-1',
      nativeId: 'room-connecting-1',
      kind: 'private',
      role: 'worker',
    }
    const errors = []
    const streamEvents = []

    const trackedPromises = new Set()
    const settledPromises = new Set()
    let trackingActive = false
    const stopHooks = v8.promiseHooks.createHook({
      init(promise) {
        if (trackingActive) trackedPromises.add(promise)
      },
       settled(promise) {
        if (trackedPromises.has(promise)) settledPromises.add(promise)
      },
    })

    trackingActive = true
    const stopWatch = await runDotNativeWatch(
      {
        getOrigin: () => `http://127.0.0.1:${wsPort}`,
        useNativeHost: () => false,
        resolveRoomId: async () => 'room-connecting-1',
        fetchWsEndpoint: async () => ({
          wsUrl: `ws://127.0.0.1:${wsPort}/celsius/ws/user`,
          session: { accessToken: 'tok', userId: 'u-1' },
        }),
        history: async () => [],
      },
      binding,
      {
        onError: (err) => errors.push(err),
        onStream: (ev) => streamEvents.push(ev),
      },
    )

    const serverSock = await upgradeReceived.promise
    trackingActive = false

    const sockClosed = new Promise((resolve) => serverSock.once('close', resolve))
    // Close while ws client is strictly in WebSocket.CONNECTING (readyState === 0)
    stopWatch()
    await stopWatch.ready
    await sockClosed
    await sleep(80)
    stopHooks()

    assertZeroProcessErrors('closing CONNECTING WebSocket via stopWatch()')
    assert.equal(errors.length, 0, 'stopWatch() during CONNECTING must not fire spurious onError')
    const unsettledCount = [...trackedPromises].filter((p) => p !== stopWatch.ready && !settledPromises.has(p)).length
    assert.equal(unsettledCount, 0, `All internal connect() promises must settle on close (unsettled=${unsettledCount})`)

    // Also test aborting via AbortSignal while CONNECTING
    upgradeReceived = deferred()
    const abortCtl = new AbortController()
    const stopWatchAbort = await runDotNativeWatch(
      {
        getOrigin: () => `http://127.0.0.1:${wsPort}`,
        useNativeHost: () => false,
        resolveRoomId: async () => 'room-connecting-2',
        fetchWsEndpoint: async () => ({
          wsUrl: `ws://127.0.0.1:${wsPort}/celsius/ws/user`,
          session: { accessToken: 'tok', userId: 'u-1' },
        }),
        history: async () => [],
      },
      binding,
      {
        signal: abortCtl.signal,
        onError: (err) => errors.push(err),
      },
    )
    const serverSock2 = await upgradeReceived.promise
    const sock2Closed = new Promise((resolve) => serverSock2.once('close', resolve))
    abortCtl.abort()
    await stopWatchAbort.ready
    await sock2Closed
    await sleep(80)

    assertZeroProcessErrors('closing CONNECTING WebSocket via AbortSignal')
    assert.equal(errors.length, 0, 'AbortSignal during CONNECTING must not fire spurious onError')

    // Also test stopping while fetchWsEndpoint() is still pending -> must NOT initiate WebSocket at all
    let upgradesBefore = upgradeSockets.length
    const endpointGate = deferred()
    const stopBeforeWs = await runDotNativeWatch(
      {
        getOrigin: () => `http://127.0.0.1:${wsPort}`,
        useNativeHost: () => false,
        resolveRoomId: async () => 'room-pre-ws',
        fetchWsEndpoint: async () => {
          await endpointGate.promise
          return {
            wsUrl: `ws://127.0.0.1:${wsPort}/celsius/ws/user`,
            session: { accessToken: 'tok', userId: 'u-1' },
          }
        },
        history: async () => [],
      },
      binding,
      { onError: (err) => errors.push(err) },
    )
    stopBeforeWs()
    endpointGate.resolve()
    await sleep(80)
    assert.equal(upgradeSockets.length, upgradesBefore, 'Stopped watch must not open a WebSocket after fetchWsEndpoint resolves')
    assertZeroProcessErrors('stopping before WebSocket creation')

    for (const s of upgradeSockets) {
      try {
        s.destroy()
      } catch {}
    }
    pass('R5-REL-02a: Closing dot-native-watch while ws is CONNECTING settles all promises with 0 uncaught errors')
  }

  // ===========================================================================
  // 2. R5-REL-02b: sock.send throwing during sendSubscriptions produces 0 unhandled rejections
  // ===========================================================================
  {
    const httpServer = http.createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const wss = new WebSocketServer({ server: httpServer })
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    serversToClose.push(httpServer)
    const wsPort = httpServer.address().port

    const origSend = WebSocket.prototype.send
    let sendCount = 0
    const reportedErrors = []

    try {
      // Case 2a: sock.send throws synchronously on 2nd subscription frame while watch is active
      WebSocket.prototype.send = function patchedSend(data, ...rest) {
        sendCount += 1
        if (sendCount === 2) {
          throw new Error('Simulated synchronous sock.send failure onclosing socket')
        }
        return origSend.call(this, data, ...rest)
      }

      const binding = {
        provider: 'dots',
        remoteId: 'room-sub-throw',
        nativeId: 'room-sub-throw',
        kind: 'private',
        role: 'worker',
      }
      const stopWatch = await runDotNativeWatch(
        {
          getOrigin: () => `http://127.0.0.1:${wsPort}`,
          useNativeHost: () => false,
          resolveRoomId: async () => 'room-sub-throw',
          fetchWsEndpoint: async () => ({
            wsUrl: `ws://127.0.0.1:${wsPort}/ws`,
            session: { accessToken: 'tok', userId: 'u-1' },
          }),
          history: async () => [],
        },
        binding,
        {
          onError: (err) => reportedErrors.push(err),
        },
      )

      await stopWatch.ready
      await sleep(80)
      assertZeroProcessErrors('synchronous sock.send throw in sendSubscriptions (active)')
      assert.equal(reportedErrors.length, 1, 'Active watch must forward sendSubscriptions error to options.onError')
      assert.match(reportedErrors[0].message, /Simulated synchronous sock\.send failure/)
      stopWatch()
      await sleep(40)

      // Case 2b: watch stops mid-sendSubscriptions before frame 2 throws -> 0 unhandledRejection & 0 post-stop onError
      const postStopErrors = []
      let stopWatch2 = null
      let sendCount2 = 0
      WebSocket.prototype.send = function patchedSendAfterStop(data, ...rest) {
        sendCount2 += 1
        if (sendCount2 === 1) {
          const r = origSend.call(this, data, ...rest)
          queueMicrotask(() => stopWatch2?.())
          return r
        }
        throw new Error('WebSocket is not open: readyState 2 (CLOSING)')
      }

      stopWatch2 = await runDotNativeWatch(
        {
          getOrigin: () => `http://127.0.0.1:${wsPort}`,
          useNativeHost: () => false,
          resolveRoomId: async () => 'room-sub-stop',
          fetchWsEndpoint: async () => ({
            wsUrl: `ws://127.0.0.1:${wsPort}/ws`,
            session: { accessToken: 'tok', userId: 'u-1' },
          }),
          history: async () => [],
        },
        binding,
        {
          onError: (err) => postStopErrors.push(err),
        },
      )
      await stopWatch2.ready
      await sleep(80)
      assertZeroProcessErrors('synchronous sock.send throw in sendSubscriptions after stopWatch()')
      assert.equal(postStopErrors.length, 0, 'Stopped watch must suppress post-stop sendSubscriptions error callback')
    } finally {
      WebSocket.prototype.send = origSend
      try {
        wss.close()
      } catch {}
    }
    pass('R5-REL-02b: sock.send throwing during sendSubscriptions produces 0 unhandled rejections and respects stop state')
  }

  // ===========================================================================
  // 3. R5-REL-05a: Deterministic CDP Interleaving — withTransientFocusEmulation
  //    exiting during installNetworkTap (Network.enable & Runtime.enable) and
  //    failed tap rollback during active withTransientFocusEmulation
  // ===========================================================================
  {
    // 3a. withTransientFocusEmulation exits while installNetworkTap awaits Network.enable
    {
      const h = createStrictStubbedView('web:race-network-enable')
      const workGate = deferred()
      const workEntered = deferred()
      const networkEnableStarted = deferred()
      const networkEnableGate = deferred()

      h.setCdpImpl(async (method, params) => {
        h.cdpCommands.push({ method, params })
        if (method === 'Network.enable') {
          networkEnableStarted.resolve()
          await networkEnableGate.promise
        }
        return {}
      })

      const focusPromise = hostViews.withTransientFocusEmulation(h.ctx, 'web:race-network-enable', async () => {
        workEntered.resolve()
        await workGate.promise
        return 'focus-ok'
      })
      await workEntered.promise
      assert.equal(h.entry.debuggerAttached, true)
      assert.equal(h.entry.focusEmulationHeld, 1)

      const capturedEvents = []
      const tapPromise = hostFetch.installNetworkTap(
        h.ctx,
        'web:race-network-enable',
        { urlPatterns: ['https://chatgpt.com/backend-api/*'] },
        (ev) => capturedEvents.push(ev),
      )
      await networkEnableStarted.promise

      // Let withTransientFocusEmulation exit completely while installNetworkTap is suspended in Network.enable!
      workGate.resolve()
      const focusRes = await focusPromise
      assert.equal(focusRes, 'focus-ok')
      assert.equal(h.entry.focusEmulationHeld, 0)
      assert.equal(h.getStats().attached, true, 'wc.debugger MUST remain attached while installNetworkTap is in flight')
      assert.equal(h.getStats().detachCalls, 0, 'maybeReleaseDebugger must NOT detach during installNetworkTap setup')

      // Resume Network.enable -> Runtime.enable & Runtime.addBinding must succeed on the same attached debugger
      networkEnableGate.resolve()
      const removeTap = await tapPromise
      assert.equal(h.entry.debuggerAttached, true)
      assert.equal(h.entry.networkEnabled, true)
      assert.equal(h.entry.taps.size, 1)
      assert.equal(h.getStats().attachCalls, 1)
      assert.equal(h.getStats().detachCalls, 0)

      h.dbg.emit('message', {}, 'Network.requestWillBeSent', {
        requestId: 'r-1',
        request: { url: 'https://chatgpt.com/backend-api/conversation', method: 'POST' },
      })
      assert.equal(capturedEvents.length, 1)

      removeTap()
      await h.entry.tapQueue
      assert.equal(h.getStats().attached, false)
      assert.equal(h.getStats().detachCalls, 1)
    }

    // 3b. clickInView (withTransientFocusEmulation) exits while installNetworkTap awaits Runtime.enable
    {
      const h = createStrictStubbedView('web:race-runtime-enable')
      const clickJsEntered = deferred()
      const clickJsGate = deferred()
      const runtimeEnableStarted = deferred()
      const runtimeEnableGate = deferred()

      h.setJsImpl(async (script) => {
        h.executedScripts.push(script)
        if (script.includes('querySelectorAll')) {
          clickJsEntered.resolve()
          await clickJsGate.promise
          return { x: 40, y: 20 }
        }
        return true
      })
      h.setCdpImpl(async (method, params) => {
        h.cdpCommands.push({ method, params })
        if (method === 'Runtime.enable') {
          runtimeEnableStarted.resolve()
          await runtimeEnableGate.promise
        }
        return {}
      })

      const clickPromise = hostViews.clickInView(h.ctx, 'web:race-runtime-enable', '#send')
      await clickJsEntered.promise
      assert.equal(h.entry.focusEmulationHeld, 1)

      const tapPromise = hostFetch.installNetworkTap(
        h.ctx,
        'web:race-runtime-enable',
        { urlPatterns: ['*'] },
        () => {},
      )
      await runtimeEnableStarted.promise

      // Finish clickInView (and its withTransientFocusEmulation finally block) while Runtime.enable is pending
      clickJsGate.resolve()
      const clicked = await clickPromise
      assert.equal(clicked, true)
      assert.equal(h.entry.focusEmulationHeld, 0)
      assert.equal(h.getStats().attached, true, 'wc.debugger MUST remain attached during Runtime.enable')
      assert.equal(h.getStats().detachCalls, 0)

      runtimeEnableGate.resolve()
      const removeTap = await tapPromise
      assert.equal(h.entry.taps.size, 1)
      assert.equal(h.getStats().detachCalls, 0)

      removeTap()
      await h.entry.tapQueue
      assert.equal(h.getStats().attached, false)
      assert.equal(h.getStats().detachCalls, 1)
    }

    // 3c. Reverse race: installNetworkTap fails & rolls back while withTransientFocusEmulation is active,
    //     plus removeTap() runs while withTransientFocusEmulation is active -> debugger released only when BOTH finish
    {
      const h = createStrictStubbedView('web:race-reverse-rollback')
      const focusEntered = deferred()
      const focusGate = deferred()

      h.setCdpImpl(async (method, params) => {
        h.cdpCommands.push({ method, params })
        if (method === 'Runtime.enable') {
          throw new Error('Simulated Runtime.enable failure during active focus emulation')
        }
        return {}
      })

      const focusPromise = hostViews.withTransientFocusEmulation(h.ctx, 'web:race-reverse-rollback', async (_entry, wc) => {
        focusEntered.resolve()
        await focusGate.promise
        // Debugger must still be attached here so Input.insertText succeeds!
        await wc.debugger.sendCommand('Input.insertText', { text: 'still-attached' })
        return 'typed-ok'
      })
      await focusEntered.promise
      assert.equal(h.entry.focusEmulationHeld, 1)

      await assert.rejects(
        () => hostFetch.installNetworkTap(h.ctx, 'web:race-reverse-rollback', { urlPatterns: ['*'] }, () => {}),
        /Simulated Runtime\.enable failure/,
      )
      assert.equal(h.entry.taps.size, 0)
      assert.equal(h.entry.networkEnabled, false)
      assert.equal(h.getStats().attached, true, 'Failed tap rollback must NOT detach debugger held by active focus emulation')
      assert.equal(h.getStats().detachCalls, 0)

      focusGate.resolve()
      const typedRes = await focusPromise
      assert.equal(typedRes, 'typed-ok')
      assert.equal(h.entry.focusEmulationHeld, 0)
      assert.equal(h.getStats().attached, false, 'Debugger must detach once focus emulation finishes')
      assert.equal(h.getStats().detachCalls, 1)
    }

    // 3d. withTransientFocusEmulation exiting while openWebSocketInView awaits Runtime.enable
    {
      const h = createStrictStubbedView('web:race-ws-open')
      const focusEntered = deferred()
      const focusGate = deferred()
      const wsRuntimeStarted = deferred()
      const wsRuntimeGate = deferred()

      h.setCdpImpl(async (method, params) => {
        h.cdpCommands.push({ method, params })
        if (method === 'Runtime.enable') {
          wsRuntimeStarted.resolve()
          await wsRuntimeGate.promise
        }
        return {}
      })

      const focusPromise = hostViews.withTransientFocusEmulation(h.ctx, 'web:race-ws-open', async () => {
        focusEntered.resolve()
        await focusGate.promise
      })
      await focusEntered.promise

      const wsPromise = hostFetch.openWebSocketInView(h.ctx, 'web:race-ws-open', 'wss://chatgpt.com/ws', undefined, {})
      await wsRuntimeStarted.promise

      focusGate.resolve()
      await focusPromise
      assert.equal(h.getStats().attached, true, 'wc.debugger must stay attached during openWebSocketInView setup')
      assert.equal(h.getStats().detachCalls, 0)

      wsRuntimeGate.resolve()
      const wsHandle = await wsPromise
      assert.equal(h.entry.webSockets.size, 1)
      await wsHandle.close()
      assert.equal(h.entry.webSockets.size, 0)
      assert.equal(h.getStats().attached, false)
      assert.equal(h.getStats().detachCalls, 1)
    }

    assertZeroProcessErrors('deterministic CDP race tests')
    pass('R5-REL-05a: Deterministic CDP interleaving confirms focus emulation and installNetworkTap/openWebSocketInView never detach each other')
  }

  // ===========================================================================
  // 4. R5-REL-05b: Real Hidden Electron WebContentsView Concurrent Focus Emulation + Network Tap E2E
  // ===========================================================================
  {
    const localServer = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1')
      if (u.pathname === '/race-page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body>
          <div id="editor" contenteditable="true" style="width:240px;height:40px;">seed</div>
          <button id="send-btn" style="width:100px;height:32px;">Send</button>
          <script>
            window.__clickCount = 0;
            document.getElementById('send-btn').addEventListener('click', () => {
              window.__clickCount += 1;
            });
          </script>
        </body></html>`)
        return
      }
      if (u.pathname.startsWith('/api/echo')) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, tag: u.searchParams.get('tag') || '' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve))
    serversToClose.push(localServer)
    const baseUrl = `http://127.0.0.1:${localServer.address().port}`

    const runnerTs = path.join(tempHome, 'seat-r5-04-electron-runner.ts')
    const runnerCjs = path.join(tempHome, 'seat-r5-04-electron-runner.cjs')
    fs.writeFileSync(
      runnerTs,
      `
import assert from 'node:assert/strict'
import path from 'node:path'
import { app, BrowserWindow } from 'electron'
import { ElectronNativeWebHost } from ${JSON.stringify(path.join(root, 'src/main/bot-bridge/electron-host.ts'))}

const HOME_DIR = process.env.AEXUS_BOT_HOME!
const BASE_URL = process.env.SEAT_R5_04_BASE!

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
    await host.ensureView('web:r5-04', 'chatgpt', \`\${BASE_URL}/race-page\`)
    assertAllWindowsHidden('after ensureView')

    const entry = (host as any).views.get('web:r5-04')
    assert.ok(entry)

    const chunks: string[] = []
    // Overlap transient focus emulation actions directly with installNetworkTap setup across 3 rounds
    for (let round = 1; round <= 3; round += 1) {
      const [removeTap, clicked] = await Promise.all([
        host.installNetworkTap(
          'web:r5-04',
          { urlPatterns: [\`\${BASE_URL}/api/echo*\`] },
          (ev) => {
            if (ev.chunk) chunks.push(ev.chunk)
          },
        ),
        (async () => {
          await host.replaceFocusedTextInView('web:r5-04', \`round-\${round}\`, '#editor')
          return await host.clickInView('web:r5-04', '#send-btn')
        })(),
      ])

      assert.equal(clicked, true)
      assert.equal(entry.debuggerAttached, true)
      assert.equal(entry.view.webContents.debugger.isAttached(), true)
      assert.equal(entry.focusEmulationHeld, 0)

      await host.executeInView(
        'web:r5-04',
        \`fetch(\${JSON.stringify(\`\${BASE_URL}/api/echo?tag=r\${round}\`)}).then((r) => r.text())\`,
      )
      await new Promise((r) => setTimeout(r, 80))
      assert.ok(chunks.some((c) => c.includes(\`"tag":"r\${round}"\`)), \`Tap must capture round \${round}\`)

      removeTap()
      await entry.tapQueue
      assert.equal(entry.debuggerAttached, false)
      assert.equal(entry.view.webContents.debugger.isAttached(), false)
    }

    const clickCount = await host.executeInView<number>('web:r5-04', 'window.__clickCount')
    assert.equal(clickCount, 3)

    assertAllWindowsHidden('final')
    host.dispose()
    mainWin.destroy()
    console.log('SEAT_R5_04_ELECTRON_OK')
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
      SEAT_R5_04_BASE: baseUrl,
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
        reject(new Error(`Hidden Electron race test timed out.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`))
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
      `Hidden Electron race runner failed (code=${res.code}, signal=${res.signal}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    )
    assert.ok(res.stdout.includes('SEAT_R5_04_ELECTRON_OK'))
    pass('R5-REL-05b: Real hidden Electron WebContentsView concurrent focus emulation + installNetworkTap verified with 0 visible windows')
  }

  console.log(`\nALL ${passed} CHECKS PASSED in test/seat-r5-04-bridge-watch-cdp-race-test.mjs`)
} finally {
  process.removeListener('uncaughtException', onUncaughtException)
  process.removeListener('unhandledRejection', onUnhandledRejection)
  for (const srv of serversToClose) {
    try {
      srv.close()
    } catch {}
  }
  Object.keys(process.env).forEach((k) => {
    if (!(k in savedEnv)) delete process.env[k]
  })
  Object.assign(process.env, savedEnv)
  fs.rmSync(tempHome, { recursive: true, force: true })
}
