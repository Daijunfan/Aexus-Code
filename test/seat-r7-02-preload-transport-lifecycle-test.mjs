// Seat 02 Round 7 verification suite:
// 1. R7-XPORT-01: Reusable preload bridge factory (`src/preload/bridge.ts` & `src/preload/index.ts`)
//    with full `channelPrefix` parity, error code preservation, remote invoke prefix stripping, and listener teardown.
// 2. R7-XPORT-01: StrictMode-safe token-stacked `configureApiTransport` (`src/renderer/src/api.ts`)
//    preserving navigation coalescing, RPC stats, and restoring prior `activeTransport` + `window.agents`.
// 3. R7-STORE-01 & R7-XPORT-01: Zero module-load leaks and clean teardown across `readSnapshot.ts`,
//    `sessionStore.ts` (including implicit module-bind handoff), `scrollbars.ts`, `surfaceMotion.ts`
//    (scoping `data-window-hidden` to `rootEl` in embedded mode), and `hubRouter.ts`.
// 4. R7-UI-02: `src/renderer/src/web/clientId.ts` delegates directly to `web/transport.ts` across
//    sandboxed `sessionStorage` and WebSocket `4000` client conflict rotation.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-r7-seat02-'))
process.env.AEXUS_BOT_HOME = path.join(tempHome, 'home')
fs.mkdirSync(process.env.AEXUS_BOT_HOME, { recursive: true })

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r7-02] ${label}`)
}

async function bundleCjs(entryRel, outName, external = ['electron']) {
  const outfile = path.join(tempHome, outName)
  await build({
    entryPoints: [path.join(root, entryRel)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external,
    define: {
      __APP_VERSION__: '"0.58.1-test"',
    },
    logLevel: 'silent',
  })
  return outfile
}

function createMockElement(tagName = 'DIV', ownerDoc = null) {
  const listeners = new Map()
  const attrs = new Map()
  const dataset = new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop !== 'string') return undefined
        const kebab = 'data-' + prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
        return attrs.get(kebab)
      },
      set(_t, prop, value) {
        if (typeof prop !== 'string') return true
        const kebab = 'data-' + prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
        attrs.set(kebab, String(value))
        el._notifyMutation(kebab)
        return true
      },
      deleteProperty(_t, prop) {
        if (typeof prop !== 'string') return true
        const kebab = 'data-' + prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
        const existed = attrs.delete(kebab)
        if (existed) el._notifyMutation(kebab)
        return true
      },
      has(_t, prop) {
        if (typeof prop !== 'string') return false
        const kebab = 'data-' + prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
        return attrs.has(kebab)
      },
    },
  )

  const classSet = new Set()
  const observers = new Set()
  const children = []

  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    ownerDocument: ownerDoc,
    parentElement: null,
    children,
    get firstElementChild() {
      return children[0] ?? null
    },
    scrollWidth: 100,
    clientWidth: 100,
    offsetWidth: 100,
    scrollHeight: 100,
    clientHeight: 100,
    offsetHeight: 100,
    isConnected: true,
    dataset,
    style: {
      setProperty() {},
      getPropertyValue() {
        return ''
      },
    },
    classList: {
      add: (...names) => names.forEach((n) => classSet.add(n)),
      remove: (...names) => names.forEach((n) => classSet.delete(n)),
      contains: (n) => classSet.has(n),
    },
    appendChild(child) {
      child.parentElement = el
      child.ownerDocument = el.ownerDocument
      children.push(child)
      return child
    },
    contains(node) {
      let cur = node
      while (cur) {
        if (cur === el) return true
        cur = cur.parentElement ?? null
      }
      return false
    },
    closest(selector) {
      let cur = el
      while (cur) {
        if (cur.matches && cur.matches(selector)) return cur
        cur = cur.parentElement
      }
      return null
    },
    matches(selector) {
      if (selector === ':hover' || selector === ':focus-visible') return Boolean(el._hovered)
      const parts = selector.split(',').map((s) => s.trim())
      for (const part of parts) {
        if (part.startsWith('.') && !part.includes(' ') && !part.includes('>')) {
          if (classSet.has(part.slice(1))) return true
        }
        if (part === '.scroll-area > :first-child') {
          if (el.parentElement?.classList.contains('scroll-area') && el.parentElement.firstElementChild === el) {
            return true
          }
        }
      }
      return false
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: el.offsetWidth, height: el.offsetHeight }
    },
    setAttribute(name, value) {
      attrs.set(name, String(value))
      el._notifyMutation(name)
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null
    },
    removeAttribute(name) {
      const existed = attrs.delete(name)
      if (existed) el._notifyMutation(name)
    },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const key = `${type}:${capture ? '1' : '0'}`
      if (!listeners.has(key)) listeners.set(key, new Set())
      listeners.get(key).add(fn)
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const key = `${type}:${capture ? '1' : '0'}`
      listeners.get(key)?.delete(fn)
    },
    dispatchEvent(event) {
      if (!event.target) event.target = el
      for (const key of [`${event.type}:1`, `${event.type}:0`]) {
        const set = listeners.get(key)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
      }
      return true
    },
    listenerCount() {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
    _observers: observers,
    _notifyMutation(attributeName) {
      for (const obs of [...observers]) {
        obs._trigger([{ type: 'attributes', attributeName, target: el }])
      }
    },
  }
  return el
}

function createDomSandbox({ throwSessionStorage = false, initialAgents = undefined } = {}) {
  const docListeners = new Map()
  const winListeners = new Map()
  const activeIntervals = new Map()
  const activeTimeouts = new Map()
  let nextTimerId = 1

  const storageMap = new Map()
  const sessionStorage = {
    getItem(k) {
      if (throwSessionStorage) {
        const err = new Error('The operation is insecure.')
        err.name = 'SecurityError'
        throw err
      }
      return storageMap.has(k) ? storageMap.get(k) : null
    },
    setItem(k, v) {
      if (throwSessionStorage) {
        const err = new Error('The operation is insecure.')
        err.name = 'SecurityError'
        throw err
      }
      storageMap.set(k, String(v))
    },
    removeItem(k) {
      if (throwSessionStorage) throw new Error('SecurityError')
      storageMap.delete(k)
    },
  }

  const documentElement = createMockElement('HTML', null)
  const body = createMockElement('BODY', null)

  const document = {
    nodeType: 9,
    hidden: false,
    visibilityState: 'visible',
    documentElement,
    body,
    defaultView: null,
    createElement(tag) {
      return createMockElement(tag, document)
    },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const key = `${type}:${capture ? '1' : '0'}`
      if (!docListeners.has(key)) docListeners.set(key, new Set())
      docListeners.get(key).add(fn)
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const key = `${type}:${capture ? '1' : '0'}`
      docListeners.get(key)?.delete(fn)
    },
    dispatchEvent(event) {
      for (const key of [`${event.type}:1`, `${event.type}:0`]) {
        const set = docListeners.get(key)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
      }
      return true
    },
    listenerCount(typeFilter) {
      let total = 0
      for (const [key, set] of docListeners.entries()) {
        if (!typeFilter || key.startsWith(`${typeFilter}:`)) total += set.size
      }
      return total
    },
  }
  documentElement.ownerDocument = document
  body.ownerDocument = document

  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb
      this._target = null
    }
    observe(target, options) {
      this.disconnect()
      this._target = target
      this._filter = options?.attributeFilter ?? null
      target._observers?.add(this)
    }
    disconnect() {
      if (this._target) {
        this._target._observers?.delete(this)
        this._target = null
      }
    }
    _trigger(records) {
      const filtered = this._filter
        ? records.filter((r) => this._filter.includes(r.attributeName))
        : records
      if (filtered.length > 0) this._cb(filtered, this)
    }
  }

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type
      this.detail = init.detail
    }
  }

  const mockWebSockets = []
  class MockWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url) {
      this.url = String(url)
      this.readyState = MockWebSocket.CONNECTING
      this.sent = []
      mockWebSockets.push(this)
    }
    send(data) {
      this.sent.push(data)
    }
    close(code = 1000, reason = '') {
      this.readyState = MockWebSocket.CLOSED
      this.onclose?.({ code, reason })
    }
  }

  const windowObj = {
    document,
    sessionStorage,
    localStorage: sessionStorage,
    location: {
      href: 'http://127.0.0.1:43123/',
      protocol: 'http:',
      search: '',
    },
    navigator: { onLine: true, language: 'en-US' },
    CustomEvent: MockCustomEvent,
    MutationObserver: MockMutationObserver,
    WebSocket: MockWebSocket,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const key = `${type}:${capture ? '1' : '0'}`
      if (!winListeners.has(key)) winListeners.set(key, new Set())
      winListeners.get(key).add(fn)
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture)
      const key = `${type}:${capture ? '1' : '0'}`
      winListeners.get(key)?.delete(fn)
    },
    dispatchEvent(event) {
      for (const key of [`${event.type}:1`, `${event.type}:0`]) {
        const set = winListeners.get(key)
        if (set) {
          for (const fn of [...set]) fn(event)
        }
      }
      return true
    },
    listenerCount(typeFilter) {
      let total = 0
      for (const [key, set] of winListeners.entries()) {
        if (!typeFilter || key.startsWith(`${typeFilter}:`)) total += set.size
      }
      return total
    },
    setTimeout: null,
    clearTimeout: null,
    setInterval: null,
    clearInterval: null,
  }
  if (initialAgents !== undefined) {
    windowObj.agents = initialAgents
  }
  document.defaultView = windowObj

  function setIntervalTracked(fn, ms) {
    const id = nextTimerId++
    activeIntervals.set(id, { fn, ms })
    return id
  }
  function clearIntervalTracked(id) {
    activeIntervals.delete(id)
  }
  function setTimeoutTracked(fn, ms = 0) {
    const id = nextTimerId++
    activeTimeouts.set(id, { fn, ms })
    return id
  }
  function clearTimeoutTracked(id) {
    activeTimeouts.delete(id)
  }

  windowObj.setInterval = setIntervalTracked
  windowObj.clearInterval = clearIntervalTracked
  windowObj.setTimeout = setTimeoutTracked
  windowObj.clearTimeout = clearTimeoutTracked

  const context = vm.createContext({
    console,
    process,
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    crypto,
    window: windowObj,
    self: windowObj,
    globalThis: null,
    document,
    sessionStorage,
    localStorage: sessionStorage,
    location: windowObj.location,
    navigator: windowObj.navigator,
    CustomEvent: MockCustomEvent,
    MutationObserver: MockMutationObserver,
    WebSocket: MockWebSocket,
    setInterval: setIntervalTracked,
    clearInterval: clearIntervalTracked,
    setTimeout: setTimeoutTracked,
    clearTimeout: clearTimeoutTracked,
    queueMicrotask,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, data: { csrf: 'csrf-1', server: { os: 'macos', hostname: 'test' } } }),
    }),
  })
  context.globalThis = context

  function loadBundle(bundlePath) {
    const code = fs.readFileSync(bundlePath, 'utf8')
    const mod = { exports: {} }
    const wrapper = new vm.Script(
      `(function(exports, require, module, __filename, __dirname) { ${code}\n})`,
      { filename: bundlePath },
    )
    const fn = wrapper.runInContext(context)
    fn(mod.exports, require, mod, bundlePath, path.dirname(bundlePath))
    return mod.exports
  }

  return {
    context,
    window: windowObj,
    document,
    activeIntervals,
    activeTimeouts,
    mockWebSockets,
    storageMap,
    loadBundle,
  }
}

try {
  // ---------------------------------------------------------------------------
  // 1. Preload Bridge Factory (`src/preload/bridge.ts` & `src/preload/index.ts`)
  // ---------------------------------------------------------------------------
  {
    const bridgeSrc = fs.readFileSync(path.join(root, 'src/preload/bridge.ts'), 'utf8')
    assert.equal(
      bridgeSrc.includes('exposeInMainWorld'),
      false,
      'src/preload/bridge.ts must not invoke contextBridge.exposeInMainWorld',
    )
    const preloadIndexSrc = fs.readFileSync(path.join(root, 'src/preload/index.ts'), 'utf8')
    assert.ok(
      preloadIndexSrc.includes('createAexusBotPreloadApi') &&
        preloadIndexSrc.includes('createAexusBotQuitBridge'),
      'src/preload/index.ts must delegate to createAexusBotPreloadApi and createAexusBotQuitBridge',
    )

    const bridgeBundle = await bundleCjs('src/preload/bridge.ts', 'preload-bridge.cjs')
    const { createAexusBotPreloadApi, createAexusBotQuitBridge } = require(bridgeBundle)

    const sent = []
    const invoked = []
    const listeners = new Map()
    let nextInvokeMode = 'ok'

    const mockIpc = {
      send(channel, payload) {
        sent.push({ channel, payload })
      },
      async invoke(channel, payload) {
        invoked.push({ channel, payload })
        if (nextInvokeMode === 'reply-error') {
          return { ok: false, error: 'Denied by policy', code: 'PERMISSION_DENIED' }
        }
        if (nextInvokeMode === 'remote-throw') {
          throw new Error(`Error invoking remote method '${channel}': Error: Remote failure`)
        }
        if (channel.endsWith('shell:openExternal')) return undefined
        if (channel.endsWith('desktop:prepare-image-drag')) return { token: 'drag-tok-1' }
        return { ok: true, data: { echoed: payload } }
      },
      on(channel, fn) {
        if (!listeners.has(channel)) listeners.set(channel, new Set())
        listeners.get(channel).add(fn)
      },
      off(channel, fn) {
        listeners.get(channel)?.delete(fn)
        if (listeners.get(channel)?.size === 0) listeners.delete(channel)
      },
      emit(channel, payload) {
        for (const fn of [...(listeners.get(channel) ?? [])]) {
          fn({}, payload)
        }
      },
    }
    const mockWebUtils = {
      getPathForFile(file) {
        return `/tmp/mock/${file.name}`
      },
    }

    const prefixed = createAexusBotPreloadApi(mockIpc, mockWebUtils, 'embed-1:')
    const quitBridge = createAexusBotQuitBridge(mockIpc, 'embed-1:')

    assert.equal(prefixed.mode, 'desktop')
    assert.equal(prefixed.filePath({ name: 'doc.md' }), '/tmp/mock/doc.md')

    prefixed.rendererReady()
    assert.deepEqual(sent.at(-1), { channel: 'embed-1:renderer:ready', payload: undefined })

    const callRes = await prefixed.call('view.get', { a: 1 })
    assert.deepEqual(invoked.at(-1), {
      channel: 'embed-1:api:request',
      payload: { cmd: 'view.get', args: { a: 1 } },
    })
    assert.deepEqual(callRes, { echoed: { cmd: 'view.get', args: { a: 1 } } })

    const snapRes = await prefixed.snapshot('session.snapshot', { id: 's1' }, 'tok-base')
    assert.deepEqual(invoked.at(-1), {
      channel: 'embed-1:api:request',
      payload: { cmd: 'session.snapshot', args: { id: 's1' }, snapshot: { version: 1, base: 'tok-base' } },
    })
    assert.ok(snapRes)

    // Preserve reply.code on Core error reply
    nextInvokeMode = 'reply-error'
    await assert.rejects(
      () => prefixed.call('session.list'),
      (err) => err.message === 'Denied by policy' && err.code === 'PERMISSION_DENIED',
    )
    await assert.rejects(
      () => prefixed.snapshot('session.snapshot', { id: 's1' }),
      (err) => err.message === 'Denied by policy' && err.code === 'PERMISSION_DENIED',
    )

    // Strip arbitrary prefixed remote invoke wrapper message
    nextInvokeMode = 'remote-throw'
    await assert.rejects(
      () => prefixed.call('session.list'),
      (err) => err.message === 'Remote failure',
    )
    await assert.rejects(
      () => prefixed.snapshot('session.snapshot', { id: 's1' }),
      (err) => err.message === 'Remote failure',
    )
    nextInvokeMode = 'ok'

    prefixed.answerUi({ id: 'req-1', data: true })
    assert.deepEqual(sent.at(-1), {
      channel: 'embed-1:ui:response',
      payload: { id: 'req-1', data: true },
    })

    await prefixed.openExternal('https://example.com')
    assert.deepEqual(invoked.at(-1), {
      channel: 'embed-1:shell:openExternal',
      payload: 'https://example.com',
    })

    const dragPrep = await prefixed.prepareImageDrag({ src: 'a.png' })
    assert.deepEqual(dragPrep, { token: 'drag-tok-1' })
    assert.equal(invoked.at(-1).channel, 'embed-1:desktop:prepare-image-drag')

    prefixed.startImageDrag({ token: 'drag-tok-1' })
    assert.deepEqual(sent.at(-1), {
      channel: 'embed-1:desktop:start-image-drag',
      payload: { token: 'drag-tok-1' },
    })

    const seenEvents = []
    const seenUi = []
    const seenDragEnd = []
    const seenQuit = []

    const offEvent = prefixed.onEvent((e) => seenEvents.push(e))
    const offUi = prefixed.onUiRequest((r) => seenUi.push(r))
    const offDrag = prefixed.onImageDragEnd((d) => seenDragEnd.push(d))
    const offQuit = quitBridge.onState((s) => seenQuit.push(s))

    assert.equal(listeners.get('embed-1:api:event')?.size, 1)
    assert.equal(listeners.get('embed-1:ui:request')?.size, 1)
    assert.equal(listeners.get('embed-1:desktop:image-drag-end')?.size, 1)
    assert.equal(listeners.get('embed-1:desktop:quit-state')?.size, 1)

    mockIpc.emit('embed-1:api:event', { channel: 'store:changed' })
    mockIpc.emit('embed-1:ui:request', { id: 'u1', op: 'flush' })
    mockIpc.emit('embed-1:desktop:image-drag-end', { token: 'drag-tok-1' })
    mockIpc.emit('embed-1:desktop:quit-state', { quitting: true })

    assert.equal(seenEvents.length, 1)
    assert.equal(seenUi.length, 1)
    assert.equal(seenDragEnd.length, 1)
    assert.equal(seenQuit.length, 1)

    offEvent()
    offUi()
    offDrag()
    offQuit()
    assert.equal(listeners.size, 0, 'All prefixed preload IPC listeners must detach cleanly')

    pass('R7-XPORT-01a: createAexusBotPreloadApi & createAexusBotQuitBridge enforce full channelPrefix parity, error code retention, and clean off() teardown')
  }

  // ---------------------------------------------------------------------------
  // 2. StrictMode-Safe `configureApiTransport` (`src/renderer/src/api.ts`)
  // ---------------------------------------------------------------------------
  {
    const apiBundle = await bundleCjs('src/renderer/src/api.ts', 'renderer-api.cjs')
    const priorHostAgents = {
      mode: 'desktop',
      platform: 'macos',
      filePath: () => '/prior',
      rendererReady() {},
      call: async (cmd) => ({ source: 'prior-host', cmd }),
      onEvent: () => () => {},
      onUiRequest: () => () => {},
      answerUi() {},
      openExternal: async () => {},
    }
    const dom = createDomSandbox({ initialAgents: priorHostAgents })
    const { api, configureApiTransport } = dom.loadBundle(apiBundle)

    assert.equal(dom.window.agents, priorHostAgents, 'Initial host window.agents preserved before configureApiTransport')
    assert.deepEqual(await api.call('status'), { source: 'prior-host', cmd: 'status' })

    const calls1 = []
    const custom1 = {
      mode: 'desktop',
      platform: 'linux',
      filePath: () => '/custom1',
      rendererReady() {},
      call: async (cmd, args) => {
        calls1.push({ cmd, args })
        if (cmd === 'fail.plain') throw { message: 'Bridge error', code: 'E_BRIDGE' }
        return { source: 'custom1', cmd, args }
      },
      snapshot: async (cmd, args, base) => ({ source: 'snap1', cmd, args, base }),
      onEvent: () => () => {},
      onUiRequest: () => () => {},
      answerUi() {},
      openExternal: async () => {},
    }

    const custom2 = {
      ...custom1,
      platform: 'windows',
      call: async (cmd, args) => ({ source: 'custom2', cmd, args }),
    }

    // Simulate StrictMode sequential mount -> cleanup -> remount
    const cleanupMount1 = configureApiTransport(custom1)
    assert.equal(api.platform, 'linux')
    assert.equal(dom.window.agents, api)
    cleanupMount1()
    assert.equal(dom.window.agents, priorHostAgents, 'Cleanup restores prior window.agents')

    const cleanupRemount = configureApiTransport(custom1)
    assert.equal(api.platform, 'linux')
    assert.deepEqual(await api.call('status'), { source: 'custom1', cmd: 'status', args: undefined })

    // Plain object errors from contextBridge normalize to Error with `.code`
    await assert.rejects(
      () => api.call('fail.plain'),
      (err) =>
        typeof err?.stack === 'string' &&
        err?.name === 'Error' &&
        err.message === 'Bridge error' &&
        err.code === 'E_BRIDGE',
    )

    // Simulate overlapping mount / prop swap (T2 configured during render BEFORE T1 layout cleanup runs!)
    const cleanupSwap2 = configureApiTransport(custom2)
    assert.equal(api.platform, 'windows')
    cleanupRemount() // Out-of-order cleanup of T1 must NOT clobber T2!
    assert.equal(api.platform, 'windows')
    assert.deepEqual(await api.call('status'), { source: 'custom2', cmd: 'status', args: undefined })

    // Idempotent double call of disposed cleanup1 must do nothing
    cleanupRemount()
    assert.equal(api.platform, 'windows')

    // Final unmount restores defaultTransport and prior window.agents
    cleanupSwap2()
    assert.equal(dom.window.agents, priorHostAgents)
    assert.equal(api.platform, 'macos')
    assert.deepEqual(await api.call('status'), { source: 'prior-host', cmd: 'status' })
    assert.ok(dom.window.__aexusRpcStats.counts.status >= 3, 'RPC stats preserved')

    pass('R7-XPORT-01b: configureApiTransport is StrictMode-safe across sequential, overlapping, and out-of-order swaps and restores prior window.agents')
  }

  // ---------------------------------------------------------------------------
  // 3. Teardown Hygiene (`readSnapshot`, `sessionStore`, `scrollbars`, `surfaceMotion`, `hubRouter`)
  // ---------------------------------------------------------------------------
  {
    const lifecycleEntry = path.join(tempHome, 'lifecycle-entry.ts')
    fs.writeFileSync(
      lifecycleEntry,
      `
      export { attachSnapshotTransport, readSnapshot } from ${JSON.stringify(path.join(root, 'src/renderer/src/readSnapshot.ts'))}
      export { sessionStore, attachSessionDeltaTransport } from ${JSON.stringify(path.join(root, 'src/renderer/src/state/sessionStore.ts'))}
      export { installTransientScrollbars } from ${JSON.stringify(path.join(root, 'src/renderer/src/scrollbars.ts'))}
      export {
        attachSurfaceMotionTransport,
        setSurfaceMotionScopeElement,
        isOsWindowHidden,
        motionAllowed,
      } from ${JSON.stringify(path.join(root, 'src/renderer/src/chat/surfaceMotion.ts'))}
      export {
        HUB_OPEN_ENTITY_EVENT,
        installGlobalHubEntityEventListener,
        getHubSplitState,
        closeHubSplit,
      } from ${JSON.stringify(path.join(root, 'src/renderer/src/navigation/hubRouter.ts'))}
      export { SnapshotEncoder } from ${JSON.stringify(path.join(root, 'src/shared/snapshot-wire.ts'))}
      `,
    )
    const lifecycleBundle = path.join(tempHome, 'lifecycle-bundle.cjs')
    await build({
      entryPoints: [lifecycleEntry],
      outfile: lifecycleBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      define: { __APP_VERSION__: '"0.58.1-test"' },
      logLevel: 'silent',
    })

    // Seed an initial window.agents BEFORE module evaluation to test sessionStore implicit module-load bind handoff!
    const priorListeners = new Set()
    const priorAgents = {
      mode: 'desktop',
      platform: 'macos',
      filePath: () => '',
      rendererReady() {},
      call: async () => undefined,
      onEvent(fn) {
        priorListeners.add(fn)
        return () => priorListeners.delete(fn)
      },
      onUiRequest: () => () => {},
      answerUi() {},
      openExternal: async () => {},
    }

    const dom = createDomSandbox({ initialAgents: priorAgents })
    const mod = dom.loadBundle(lifecycleBundle)

    // Verify ZERO module-load intervals, ZERO hubRouter window listeners, ZERO surfaceMotion/readSnapshot listeners!
    assert.equal(dom.activeIntervals.size, 0, 'Zero setInterval timers at module evaluation time')
    assert.equal(
      dom.window.listenerCount(mod.HUB_OPEN_ENTITY_EVENT),
      0,
      'hubRouter must not permanently bind HUB_OPEN_ENTITY_EVENT at module load',
    )
    // Only sessionStore's implicit backward-compat fallback subscribed to priorAgents (1 listener)
    assert.equal(priorListeners.size, 1, 'Only sessionStore implicit fallback initially bound')

    // --- 3a. sessionStore implicit handoff + StrictMode + zero-leak unmount ---
    const customListeners = new Set()
    const snapshotCalls = []
    const customTransport = {
      onEvent(fn) {
        customListeners.add(fn)
        return () => customListeners.delete(fn)
      },
      async call(cmd, args) {
        snapshotCalls.push({ cmd, args })
        return {
          id: args.id,
          cardId: 'card-1',
          title: 'Recovered',
          engine: 'claude',
          group: '',
          createdAt: 1,
          deltaRevision: 5,
          items: [{ role: 'assistant', id: 'm1', blocks: [{ kind: 'text', text: 'recovered' }] }],
          commands: [],
          models: [],
          permissionMode: 'default',
          thinking: false,
          thinkingSupported: false,
          busy: false,
        }
      },
    }

    const offDelta1 = mod.attachSessionDeltaTransport(customTransport)
    assert.equal(priorListeners.size, 0, 'Explicit attachSessionDeltaTransport must detach implicit module-load listener')
    assert.equal(customListeners.size, 1, 'Explicit attachSessionDeltaTransport binds once to customTransport')

    // Overlapping StrictMode double-attach must NOT duplicate listener
    const offDelta2 = mod.attachSessionDeltaTransport(customTransport)
    assert.equal(customListeners.size, 1, 'Nested/StrictMode attach must not register duplicate delta listener')
    offDelta1()
    assert.equal(customListeners.size, 1, 'Remaining ref-counted consumer keeps delta listener active')

    // Seed session and dispatch delta + gap fallback
    mod.sessionStore.applyFullSnapshot({
      id: 'sess-1',
      cardId: 'card-1',
      title: 'Live',
      engine: 'claude',
      group: '',
      createdAt: 1,
      deltaRevision: 1,
      items: [{ role: 'assistant', id: 'a1', blocks: [{ kind: 'text', text: 'Hello' }] }],
      commands: [],
      models: [],
      permissionMode: 'default',
      thinking: false,
      thinkingSupported: false,
      busy: true,
    })
    for (const fn of customListeners) {
      fn({
        channel: 'session:delta',
        payload: { sessionId: 'sess-1', baseRevision: 1, nextRevision: 2, op: 'append-text', textDelta: ' world' },
      })
    }
    assert.equal(mod.sessionStore.getById('sess-1').items[0].blocks[0].text, 'Hello world')

    // Gap triggers fallback through attached customTransport
    for (const fn of customListeners) {
      fn({
        channel: 'session:delta',
        payload: { sessionId: 'sess-1', baseRevision: 99, nextRevision: 100, op: 'append-text', textDelta: '!' },
      })
    }
    await new Promise((r) => setImmediate(r))
    assert.equal(snapshotCalls.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(snapshotCalls[0])), {
      cmd: 'session.snapshot',
      args: { id: 'sess-1' },
    })

    offDelta2()
    assert.equal(customListeners.size, 0, 'Unmounting all sessionStore attachments leaves 0 leaked listeners')
    assert.equal(priorListeners.size, 0, 'Implicit listener remains detached after unmount')

    // --- 3b. readSnapshot attachSnapshotTransport + interval & listener teardown ---
    const rootEl = dom.document.createElement('div')
    rootEl.classList.add('aexus-bot-root')
    rootEl.dataset.hostMode = 'embedded'
    dom.document.body.appendChild(rootEl)

    let snapTokenSeq = 1
    const encoder = new mod.SnapshotEncoder(() => `snap-tok-${snapTokenSeq++}`)
    const snapEvents = new Set()
    const snapCalls = []
    const snapTransport = {
      onEvent(fn) {
        snapEvents.add(fn)
        return () => snapEvents.delete(fn)
      },
      async snapshot(cmd, args, base) {
        snapCalls.push({ cmd, args, base })
        return encoder.encode(
          'client-1',
          cmd,
          args,
          {
            id: args.id,
            items: [
              {
                role: 'assistant',
                id: 'turn-1',
                blocks: [{ kind: 'text', text: base ? 'hello delta' : 'hello' }],
              },
            ],
          },
          base,
        )
      },
      async call(cmd, args) {
        return { fallback: true, cmd, args }
      },
    }

    const offSnap = mod.attachSnapshotTransport(snapTransport, rootEl)
    assert.equal(snapEvents.size, 1)
    assert.equal(dom.activeIntervals.size, 1, 'attachSnapshotTransport installs 30s prune interval')

    const firstRead = await mod.readSnapshot('session.snapshot', { id: 's-snap' })
    assert.equal(snapCalls[0].base, undefined)
    assert.equal(firstRead.items[0].blocks[0].text, 'hello')

    const secondRead = await mod.readSnapshot('session.snapshot', { id: 's-snap' })
    assert.equal(snapCalls[1].base, 'snap-tok-1', 'Second read sends cached snapshot base token')
    assert.equal(secondRead.items[0].blocks[0].text, 'hello delta')

    // Client reconnect event resets decoder base token
    for (const fn of snapEvents) fn({ channel: 'client:connected', payload: {} })
    await mod.readSnapshot('session.snapshot', { id: 's-snap' })
    assert.equal(snapCalls[2].base, undefined, 'client:connected resets snapshot decoder generation & cache')

    // Execute interval callback while hidden vs visible
    rootEl.dataset.windowHidden = 'true'
    for (const timer of dom.activeIntervals.values()) timer.fn()
    delete rootEl.dataset.windowHidden
    for (const timer of dom.activeIntervals.values()) timer.fn()

    offSnap()
    offSnap() // idempotent
    assert.equal(snapEvents.size, 0, 'attachSnapshotTransport cleanup unsubscribes onEvent')
    assert.equal(dom.activeIntervals.size, 0, 'attachSnapshotTransport cleanup clears 30s interval')

    // --- 3c. surfaceMotion embedded root scoping vs standalone mirroring ---
    const motionEvents = new Set()
    const motionTransport = {
      onEvent(fn) {
        motionEvents.add(fn)
        return () => motionEvents.delete(fn)
      },
    }
    const childEl = dom.document.createElement('div')
    rootEl.appendChild(childEl)

    const offMotion = mod.attachSurfaceMotionTransport(motionTransport, rootEl)
    assert.equal(motionEvents.size, 1)
    assert.equal(mod.isOsWindowHidden(), false)
    assert.equal(mod.isOsWindowHidden(childEl), false)

    for (const fn of motionEvents) {
      fn({ channel: 'desktop:visibility', payload: { visible: false } })
    }
    assert.equal(rootEl.dataset.windowHidden, 'true', 'Embedded rootEl receives data-window-hidden="true"')
    assert.equal(
      dom.document.documentElement.dataset.windowHidden,
      undefined,
      'Embedded surfaceMotion MUST NEVER write data-window-hidden onto document.documentElement',
    )
    assert.equal(mod.isOsWindowHidden(), true)
    assert.equal(mod.isOsWindowHidden(childEl), true)
    assert.equal(mod.motionAllowed(childEl), false)

    offMotion()
    assert.equal(motionEvents.size, 0, 'attachSurfaceMotionTransport cleanup detaches onEvent')
    assert.equal(rootEl.dataset.windowHidden, undefined, 'Cleanup clears data-window-hidden on rootEl')
    assert.equal(dom.document.documentElement.dataset.windowHidden, undefined)

    // Standalone root mirrors onto document.documentElement and cleans up both
    const standaloneRoot = dom.document.createElement('div')
    standaloneRoot.classList.add('aexus-bot-root')
    standaloneRoot.dataset.hostMode = 'standalone'
    const offStandaloneMotion = mod.attachSurfaceMotionTransport(motionTransport, standaloneRoot)
    for (const fn of motionEvents) {
      fn({ channel: 'desktop:visibility', payload: { visible: false } })
    }
    assert.equal(standaloneRoot.dataset.windowHidden, 'true')
    assert.equal(dom.document.documentElement.dataset.windowHidden, 'true')
    offStandaloneMotion()
    assert.equal(standaloneRoot.dataset.windowHidden, undefined)
    assert.equal(dom.document.documentElement.dataset.windowHidden, undefined)

    // --- 3d. scrollbars scoped listeners + timer teardown ---
    const scrollArea = dom.document.createElement('div')
    scrollArea.classList.add('scroll-area')
    const scroller = dom.document.createElement('div')
    scroller.scrollHeight = 600
    scroller.clientHeight = 200
    scrollArea.appendChild(scroller)
    rootEl.appendChild(scrollArea)

    const docBefore = dom.document.listenerCount()
    const winBefore = dom.window.listenerCount()
    const offScroll1 = mod.installTransientScrollbars(rootEl)
    const offScroll2 = mod.installTransientScrollbars(rootEl) // Ref-counted duplicate guard
    assert.ok(rootEl.listenerCount() >= 7, 'Scoped scrollbar listeners bound to rootEl')

    rootEl.dispatchEvent({ type: 'wheel', target: scroller })
    assert.equal(scroller.getAttribute('data-scroll-active'), 'true')
    assert.equal(dom.activeTimeouts.size, 1, 'Reveal timeout scheduled')

    offScroll1()
    assert.ok(rootEl.listenerCount() >= 7, 'Ref-counted second handle keeps listeners alive')
    offScroll2()
    assert.equal(rootEl.listenerCount(), 0, 'All rootEl scrollbar listeners removed on teardown')
    assert.equal(dom.document.listenerCount(), docBefore, 'All document pointerup/cancel listeners removed')
    assert.equal(dom.window.listenerCount(), winBefore, 'Window blur listener removed')
    assert.equal(dom.activeTimeouts.size, 0, 'Pending scrollbar reveal timers cleared on teardown')
    assert.equal(scroller.getAttribute('data-scroll-active'), null, 'Active scroll attribute cleared on teardown')

    // --- 3e. hubRouter ref-counted global event listener ---
    const offHub1 = mod.installGlobalHubEntityEventListener()
    const offHub2 = mod.installGlobalHubEntityEventListener()
    assert.equal(
      dom.window.listenerCount(mod.HUB_OPEN_ENTITY_EVENT),
      1,
      'installGlobalHubEntityEventListener deduplicates window listener under ref-counting',
    )

    dom.window.dispatchEvent(
      new dom.window.CustomEvent(mod.HUB_OPEN_ENTITY_EVENT, {
        detail: {
          ref: { kind: 'library', section: 'files', title: 'Spec' },
          mode: 'peek',
        },
      }),
    )
    assert.equal(mod.getHubSplitState().open, true, 'HUB_OPEN_ENTITY_EVENT opens Quick Peek split while mounted')
    mod.closeHubSplit()

    offHub1()
    assert.equal(dom.window.listenerCount(mod.HUB_OPEN_ENTITY_EVENT), 1)
    offHub2()
    assert.equal(
      dom.window.listenerCount(mod.HUB_OPEN_ENTITY_EVENT),
      0,
      'HUB_OPEN_ENTITY_EVENT listener removed when refCount hits 0',
    )

    pass('R7-STORE-01 & R7-XPORT-01c: readSnapshot, sessionStore, scrollbars, surfaceMotion, and hubRouter have 0 module-load leaks and 100% clean teardown')
  }

  // ---------------------------------------------------------------------------
  // 4. R7-UI-02: `web/clientId.ts` synchronized with `web/transport.ts`
  // ---------------------------------------------------------------------------
  {
    const clientEntry = path.join(tempHome, 'clientid-entry.ts')
    fs.writeFileSync(
      clientEntry,
      `
      export { getWebClientId as getClientIdFromHelper } from ${JSON.stringify(path.join(root, 'src/renderer/src/web/clientId.ts'))}
      export {
        getWebClientId as getClientIdFromTransport,
        getWebTransportDebugState,
        initializeWeb,
      } from ${JSON.stringify(path.join(root, 'src/renderer/src/web/transport.ts'))}
      `,
    )
    const clientBundle = path.join(tempHome, 'clientid-bundle.cjs')
    await build({
      entryPoints: [clientEntry],
      outfile: clientBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      define: { __APP_VERSION__: '"0.58.1-test"' },
      logLevel: 'silent',
    })

    // 4a. Sandboxed sessionStorage throwing SecurityError + WS 4000 rotation!
    const sandboxDom = createDomSandbox({ throwSessionStorage: true })
    const clientMod = sandboxDom.loadBundle(clientBundle)

    const initialId = clientMod.getClientIdFromHelper()
    assert.ok(initialId.length >= 16, 'getWebClientId() returns live in-memory UUID even when sessionStorage throws')
    assert.equal(
      initialId,
      clientMod.getClientIdFromTransport(),
      'web/clientId.ts matches web/transport.ts under sandboxed sessionStorage',
    )
    assert.equal(initialId, clientMod.getWebTransportDebugState().clientId)

    // Authenticate & trigger WS close code 4000 conflict rotation -> clientId rotates in memory!
    await clientMod.initializeWeb()
    assert.equal(sandboxDom.mockWebSockets.length, 1)
    const ws1 = sandboxDom.mockWebSockets[0]
    assert.ok(ws1.url.includes(`client=${encodeURIComponent(initialId)}`))
    ws1.close(4000, 'client conflict')

    const rotatedId = clientMod.getClientIdFromHelper()
    assert.notEqual(rotatedId, initialId, 'WS 4000 conflict must rotate live clientId')
    assert.equal(
      rotatedId,
      clientMod.getClientIdFromTransport(),
      'web/clientId.ts immediately reflects WS 4000 rotated clientId even when sessionStorage is blocked',
    )
    assert.equal(rotatedId, clientMod.getWebTransportDebugState().clientId)

    // Clear pending backoff timer in sandbox
    sandboxDom.activeTimeouts.clear()

    pass('R7-UI-02: web/clientId.ts delegates directly to web/transport.ts across sandboxed storage and WS 4000 conflict rotation')
  }

  console.log(`\nSeat 02 Round 7 verification passed (${checks.length}/4 groups).`)
} finally {
  fs.rmSync(tempHome, { recursive: true, force: true })
}
