// Round 7 Seat 09 — Internal Embed Barrels & Host-App Sibling-View E2E Verification (R7-EMBED-05):
// 1. Static & Architectural Barrel Audit:
//    - src/main/electron/embed.ts: never imports ../index, zero top-level app.whenReady /
//      requestSingleInstanceLock / BrowserWindow side effects under mock-Electron evaluation,
//      idempotent registerAgentsMediaScheme(), and createEmbeddedBotHost() re-export.
//    - src/preload/embed.ts: zero top-level contextBridge.exposeInMainWorld calls, isolated
//      channel-prefixed APIs via createAexusBotPreloadApi(mockIpc, mockWebUtils, 'aexus:').
//    - src/renderer/src/embed.ts: bundles cleanly via esbuild with @layer embedStyles WITHOUT
//      pulling in standalone-reset.css, plugin-access.css, desktop-quit.css, web/web.css, or main.tsx.
//    - test/architecture-boundaries-test.mjs (cycles: []) & test/language-coverage-test.mjs pass.
// 2. Full Host-App Sibling-View E2E Simulation (--web headless Chromium):
//    - Side-by-side #host-build-pane & #host-work-pane inside a 1280x820 flex shell mounting
//      <AexusBotRoot ref={botRef} host={...} /> from src/renderer/src/embed.ts.
//    - Verifies all 7 sibling-view invariants:
//      (1) Non-collapsed bounded container (height > 400px, zero container-type: size collapse)
//      (2) Embedded toolbar (.company-header[data-embedded-toolbar="true"], paddingLeft 12px, no-drag)
//      (3) Theme, CSS & shortcut isolation (0 html token/theme/zoom/lang leaks; light <-> dark toggle)
//      (4) Portal containment (menus & modals inside .aexus-bot-portal-host, 0 body escapes)
//      (5) Visibility toggle (visible: false -> data-host-visible="false", surface pause, bot.webview-detach -> resume)
//      (6) Host callbacks & handle (onReady, onOpenFileInEditor, hasDirtyState + onDirtyStateChange without
//          window beforeunload, flush(), ErrorBoundary onReloadRequested without window.location.reload())
//      (7) Clean unmount teardown (restores prior window.agents, 0 leaked onEvent listeners, intervals, or body nodes)
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r7-09-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const passed = []
function pass(label) {
  passed.push(label)
  console.log(`PASS [seat-r7-09] ${label}`)
}

let f
let browser
try {
  // =========================================================================
  // PHASE 1: Static & Architectural Barrel Audit
  // =========================================================================
  const mainEmbedPath = path.join(ROOT, 'src/main/electron/embed.ts')
  const preloadEmbedPath = path.join(ROOT, 'src/preload/embed.ts')
  const rendererEmbedPath = path.join(ROOT, 'src/renderer/src/embed.ts')

  const mainEmbedSrc = fs.readFileSync(mainEmbedPath, 'utf8')
  const preloadEmbedSrc = fs.readFileSync(preloadEmbedPath, 'utf8')
  const rendererEmbedSrc = fs.readFileSync(rendererEmbedPath, 'utf8')

  assert.doesNotMatch(
    mainEmbedSrc,
    /from\s+['"](?:\.\.\/index|\.\/index|.*src\/main\/index)['"]/,
    'src/main/electron/embed.ts must never import src/main/index.ts',
  )
  assert.doesNotMatch(
    preloadEmbedSrc,
    /contextBridge|exposeInMainWorld|from\s+['"]\.\/index['"]/,
    'src/preload/embed.ts must never import ./index or invoke contextBridge.exposeInMainWorld',
  )
  assert.doesNotMatch(
    rendererEmbedSrc,
    /standalone-reset\.css|plugin-access\.css|desktop-quit\.css|web\/web\.css|from\s+['"]\.\/main(?:\.tsx)?['"]|createRoot/,
    'src/renderer/src/embed.ts must never import standalone-reset.css, plugin-access.css, web/web.css, or main.tsx',
  )

  // 1A: Mock-Electron runtime evaluation of src/main/electron/embed.ts
  const mainBundleOut = path.join(tempRoot, 'main-embed-check.cjs')
  await build({
    entryPoints: [mainEmbedPath],
    outfile: mainBundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    logLevel: 'silent',
  })

  const nodeModulesPath = path.join(ROOT, 'node_modules')
  const mainCheckScript = path.join(tempRoot, 'run-main-embed-check.cjs')
  fs.writeFileSync(
    mainCheckScript,
    `
      const assert = require('node:assert/strict')
      const Module = require('node:module')
      process.env.NODE_PATH = ${JSON.stringify(nodeModulesPath)}
      Module._initPaths()
      const stats = {
        whenReadyCalls: 0,
        singleInstanceCalls: 0,
        quitCalls: 0,
        exitCalls: 0,
        browserWindowConstructs: 0,
        privilegedSchemes: [],
      }
      const mockElectron = {
        app: {
          whenReady: () => { stats.whenReadyCalls++; return Promise.resolve() },
          requestSingleInstanceLock: () => { stats.singleInstanceCalls++; return true },
          quit: () => { stats.quitCalls++ },
          exit: () => { stats.exitCalls++ },
          getPath: () => process.env.AEXUS_BOT_HOME,
          setPath: () => {},
          setActivationPolicy: () => {},
          on: () => {},
          isPackaged: false,
        },
        protocol: {
          registerSchemesAsPrivileged: (schemes) => { stats.privilegedSchemes.push(schemes) },
          handle: () => {},
          unhandle: () => {},
        },
        ipcMain: {
          handle: () => {},
          removeHandler: () => {},
          on: () => {},
          removeListener: () => {},
        },
        BrowserWindow: Object.assign(
          function MockBrowserWindow() { stats.browserWindowConstructs++ },
          { getAllWindows: () => [] },
        ),
        WebContentsView: function MockWebContentsView() {},
        shell: { openExternal: async () => {}, showItemInFolder: () => {}, openPath: async () => '' },
        nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromDataURL: () => ({ isEmpty: () => true }) },
        clipboard: { readImage: () => ({ isEmpty: () => true }) },
        session: { fromPartition: () => ({ cookies: { get: async () => [], set: async () => {} } }) },
      }
      const origLoad = Module._load
      Module._load = function (request, parent, isMain) {
        if (request === 'electron') return mockElectron
        return origLoad.call(this, request, parent, isMain)
      }
      const mainEmbed = require(${JSON.stringify(mainBundleOut)})
      assert.equal(stats.whenReadyCalls, 0, 'Importing main/electron/embed must not call app.whenReady')
      assert.equal(stats.singleInstanceCalls, 0, 'Importing main/electron/embed must not call app.requestSingleInstanceLock')
      assert.equal(stats.quitCalls, 0, 'Importing main/electron/embed must not call app.quit')
      assert.equal(stats.browserWindowConstructs, 0, 'Importing main/electron/embed must not construct BrowserWindow')
      assert.equal(stats.privilegedSchemes.length, 0, 'Importing main/electron/embed must not register scheme eagerly')

      mainEmbed.registerAgentsMediaScheme()
      mainEmbed.registerAgentsMediaScheme()
      assert.equal(stats.privilegedSchemes.length, 1, 'registerAgentsMediaScheme must be idempotent')
      assert.equal(stats.privilegedSchemes[0][0].scheme, 'agents-media')
      assert.deepEqual(stats.privilegedSchemes[0][0].privileges, {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      })

      const host = mainEmbed.createEmbeddedBotHost({
        getWindow: () => undefined,
        isHiddenMode: () => true,
        ipcChannelPrefix: 'aexus:',
      })
      for (const method of ['start', 'attachWindow', 'detachNativeViews', 'flush', 'wake', 'reapplyNativeViewBounds', 'stop']) {
        assert.equal(typeof host[method], 'function', 'EmbeddedBotHost must expose ' + method)
      }
      assert.equal(stats.whenReadyCalls, 0)
      assert.equal(stats.singleInstanceCalls, 0)
      console.log('MAIN_EMBED_OK')
    `,
    'utf8',
  )
  const mainCheckOut = execFileSync(process.execPath, [mainCheckScript], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  assert.match(mainCheckOut, /MAIN_EMBED_OK/)
  pass('Main embed barrel (src/main/electron/embed.ts) verified side-effect-free & idempotent')

  // 1B: Preload embed barrel unit check (src/preload/embed.ts)
  const preloadBundleOut = path.join(tempRoot, 'preload-embed-check.cjs')
  await build({
    entryPoints: [preloadEmbedPath],
    outfile: preloadBundleOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    logLevel: 'silent',
  })

  const preloadCheckScript = path.join(tempRoot, 'run-preload-embed-check.cjs')
  fs.writeFileSync(
    preloadCheckScript,
    `
      ;(async () => {
      const assert = require('node:assert/strict')
      const Module = require('node:module')
      process.env.NODE_PATH = ${JSON.stringify(nodeModulesPath)}
      Module._initPaths()
      let exposeCalls = 0
      const origLoad = Module._load
      Module._load = function (request, parent, isMain) {
        if (request === 'electron') {
          return {
            contextBridge: { exposeInMainWorld: () => { exposeCalls++; throw new Error('Unexpected exposeInMainWorld') } },
          }
        }
        return origLoad.call(this, request, parent, isMain)
      }
      const preloadEmbed = require(${JSON.stringify(preloadBundleOut)})
      assert.equal(exposeCalls, 0, 'src/preload/embed.ts must not call exposeInMainWorld at module load')
      assert.equal(typeof preloadEmbed.createAexusBotPreloadApi, 'function')

      const sent = []
      const invoked = []
      const listeners = new Map()
      const mockIpc = {
        send: (ch, payload) => sent.push({ ch, payload }),
        invoke: async (ch, payload) => {
          invoked.push({ ch, payload })
          if (payload && payload.cmd === 'fail.test') {
            return { ok: false, error: 'Denied by policy', code: 'AUTHZ_DENIED' }
          }
          if (ch.endsWith('shell:openExternal')) return undefined
          if (ch.endsWith('desktop:prepare-image-drag')) return { ok: true, token: 'drag-1' }
          return { ok: true, data: { echoedCmd: payload?.cmd, snapshot: payload?.snapshot } }
        },
        on: (ch, fn) => {
          if (!listeners.has(ch)) listeners.set(ch, new Set())
          listeners.get(ch).add(fn)
        },
        off: (ch, fn) => {
          listeners.get(ch)?.delete(fn)
        },
      }
      const mockWebUtils = { getPathForFile: (f) => '/mock/' + f.name }
      const api = preloadEmbed.createAexusBotPreloadApi(mockIpc, mockWebUtils, 'aexus:')

      assert.equal(api.mode, 'desktop')
      assert.equal(api.filePath({ name: 'doc.md' }), '/mock/doc.md')
      api.rendererReady()
      assert.equal(sent.at(-1).ch, 'aexus:renderer:ready')

      const okRes = await api.call('view.get')
      assert.equal(invoked.at(-1).ch, 'aexus:api:request')
      assert.equal(okRes.echoedCmd, 'view.get')

      const snapRes = await api.snapshot('session.snapshot', { id: 's1' }, 'base-tok')
      assert.equal(invoked.at(-1).ch, 'aexus:api:request')
      assert.deepEqual(snapRes.snapshot, { version: 1, base: 'base-tok' })

      await assert.rejects(() => api.call('fail.test'), (err) => err.message === 'Denied by policy' && err.code === 'AUTHZ_DENIED')

      const receivedEvents = []
      const offEvent = api.onEvent((ev) => receivedEvents.push(ev))
      assert.equal(listeners.get('aexus:api:event')?.size, 1)
      for (const fn of listeners.get('aexus:api:event')) fn({}, { channel: 'view:changed', payload: { revision: 2 } })
      assert.equal(receivedEvents.length, 1)
      offEvent()
      assert.equal(listeners.get('aexus:api:event')?.size, 0)

      const offUi = api.onUiRequest(() => {})
      assert.equal(listeners.get('aexus:ui:request')?.size, 1)
      offUi()
      assert.equal(listeners.get('aexus:ui:request')?.size, 0)

      api.answerUi({ id: 'u1', data: true })
      assert.equal(sent.at(-1).ch, 'aexus:ui:response')

      await api.openExternal('https://example.com')
      assert.equal(invoked.at(-1).ch, 'aexus:shell:openExternal')

      await api.prepareImageDrag({ src: 'agents-media://asset/x.png' })
      assert.equal(invoked.at(-1).ch, 'aexus:desktop:prepare-image-drag')

      api.startImageDrag({ token: 'drag-1' })
      assert.equal(sent.at(-1).ch, 'aexus:desktop:start-image-drag')

      const offDrag = api.onImageDragEnd(() => {})
      assert.equal(listeners.get('aexus:desktop:image-drag-end')?.size, 1)
      offDrag()
      assert.equal(listeners.get('aexus:desktop:image-drag-end')?.size, 0)

      console.log('PRELOAD_EMBED_OK')
      })().catch((err) => {
        console.error(err)
        process.exit(1)
      })
    `,
    'utf8',
  )
  const preloadCheckOut = execFileSync(process.execPath, [preloadCheckScript], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  assert.match(preloadCheckOut, /PRELOAD_EMBED_OK/)
  pass('Preload embed barrel (src/preload/embed.ts) verified prefix-isolated & side-effect-free')

  // 1C: Renderer embed barrel esbuild metafile check + architecture-boundaries + language-coverage
  const viteAssetQueryPlugin = {
    name: 'vite-asset-query',
    setup(b) {
      b.onResolve({ filter: /\?(?:raw|url(?:&.*)?)$/ }, (args) => {
        const [cleanSpec, query] = args.path.split('?')
        const resolved = cleanSpec.startsWith('.')
          ? path.resolve(args.resolveDir, cleanSpec)
          : path.resolve(ROOT, 'node_modules', cleanSpec)
        return {
          path: resolved,
          namespace: query === 'raw' ? 'vite-raw' : 'vite-url',
        }
      })
      b.onLoad({ filter: /.*/, namespace: 'vite-raw' }, (args) => ({
        contents: fs.readFileSync(args.path, 'utf8'),
        loader: 'text',
      }))
      b.onLoad({ filter: /.*/, namespace: 'vite-url' }, (args) => ({
        contents: `export default ${JSON.stringify('file://' + args.path)}`,
        loader: 'js',
      }))
    },
  }

  const rendererCheckOut = path.join(tempRoot, 'renderer-embed-meta.js')
  const metaBuild = await build({
    entryPoints: [rendererEmbedPath],
    outfile: rendererCheckOut,
    bundle: true,
    metafile: true,
    jsx: 'automatic',
    plugins: [viteAssetQueryPlugin],
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      '.svg': 'dataurl',
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.jpeg': 'dataurl',
      '.webp': 'dataurl',
    },
    logLevel: 'silent',
  })
  const bundledInputs = Object.keys(metaBuild.metafile.inputs)
  assert.ok(
    bundledInputs.some((p) => p.endsWith('src/renderer/src/runtime/embedStyles.ts')),
    'Renderer embed bundle must include runtime/embedStyles.ts',
  )
  assert.ok(
    bundledInputs.some((p) => p.endsWith('src/renderer/src/styles/tokens.css')),
    'Renderer embed bundle must include styles/tokens.css',
  )
  assert.ok(
    bundledInputs.some((p) => p.endsWith('src/renderer/src/styles/base.css')),
    'Renderer embed bundle must include styles/base.css',
  )
  for (const forbidden of [
    'standalone-reset.css',
    'plugin-access.css',
    'desktop-quit.css',
    'web/web.css',
    'src/renderer/src/main.tsx',
  ]) {
    assert.ok(
      !bundledInputs.some((p) => p.endsWith(forbidden)),
      `Renderer embed bundle must NOT pull in ${forbidden}`,
    )
  }

  const archOut = execFileSync(process.execPath, [path.join(ROOT, 'test/architecture-boundaries-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report cycles: []')

  const langOut = execFileSync(process.execPath, [path.join(ROOT, 'test/language-coverage-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  assert.match(langOut, /^PASS interface copy:/m, 'language-coverage-test.mjs must pass cleanly')
  pass('Renderer embed barrel metafile exclusion, zero architecture cycles, and i18n coverage verified')

  // =========================================================================
  // PHASE 2: Full Host-App Sibling-View E2E Simulation (--web headless Chromium)
  // =========================================================================
  f = await fixtureCore()
  const core = async (cmd, args = {}) => {
    const r = await f.request(null, cmd, args)
    assert.ok(r.ok, `${cmd} failed: ${r.error}`)
    return r.data
  }
  await core('settings.set', { language: 'en' })
  const alpha = await f.create('Embed Alpha', 'secretary')
  const beta = await f.create('Embed Beta', 'employee')
  const grp = await core('chat.create', {
    name: 'Embed Engineering Room',
    members: [alpha.id, beta.id],
  })
  const alphaToken = await f.token(alpha.id)
  const postRes = await f.request(alphaToken, 'chat.post', {
    id: grp.id,
    text: 'Please inspect [src/auth.ts:42](file:///workspace/project/src/auth.ts#L42) in the host editor.',
  })
  assert.ok(postRes.ok, `chat.post failed: ${postRes.error}`)

  const hostHarnessSrc = `
    import React, { useEffect, useMemo, useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    import { AexusBotRoot, setInterfaceLanguage } from './embed'
    import { computeMessageSurfaceVisible } from './chat/useMessageSurfaceVisible'
    import { sessionStore } from './state/sessionStore'

    // Set host document attributes prior to mounting AexusBotRoot
    document.documentElement.lang = 'fr'
    document.documentElement.dataset.hostShell = 'active'

    // Track beforeunload listeners & active intervals for lifecycle hygiene audit
    const beforeUnloadFns = new Set()
    const origAddWindowListener = window.addEventListener.bind(window)
    const origRemoveWindowListener = window.removeEventListener.bind(window)
    window.addEventListener = function (type, listener, options) {
      if (type === 'beforeunload' && listener) beforeUnloadFns.add(listener)
      return origAddWindowListener(type, listener, options)
    }
    window.removeEventListener = function (type, listener, options) {
      if (type === 'beforeunload' && listener) beforeUnloadFns.delete(listener)
      return origRemoveWindowListener(type, listener, options)
    }

    const trackedIntervals = new Set()
    let trackIntervalsEnabled = false
    const origSetInterval = window.setInterval.bind(window)
    const origClearInterval = window.clearInterval.bind(window)
    window.setInterval = function (fn, ms, ...rest) {
      const id = origSetInterval(fn, ms, ...rest)
      if (trackIntervalsEnabled) trackedIntervals.add(id)
      return id
    }
    window.clearInterval = function (id) {
      trackedIntervals.delete(id)
      return origClearInterval(id)
    }

    // Prior host window.agents sentinel (must be restored on <AexusBotRoot> unmount)
    const priorHostAgents = {
      __hostSentinel: 'prior-host-agents',
      mode: 'desktop',
      platform: 'macos',
      filePath: () => '',
      rendererReady: () => {},
      call: async () => ({}),
      onEvent: () => () => {},
      onUiRequest: () => () => {},
      answerUi: () => {},
      openExternal: async () => {},
    }
    window.agents = priorHostAgents

    const DOT_BOT_ID = 'bot-dots-e2e'
    const dotBotGroup = {
      id: DOT_BOT_ID,
      name: 'Dot Cloud Worker',
      memberIds: [],
      members: [],
      unread: false,
      createdAt: 1700000005000,
      updatedAt: 1700000005000,
      revision: 1,
      readSequence: 0,
      lastIncomingSequence: 0,
      bot: {
        provider: 'dots',
        remoteId: 'dot-e2e-1',
        nativeId: 'dot-e2e-1',
        kind: 'private',
        role: 'worker',
        connection: 'error',
        browserUrl: 'https://chatgpt.com/dots/home',
      },
    }

    const eventListeners = new Set()
    const uiListeners = new Set()
    const webviewCalls = []
    let syntheticRev = 2000
    let localBotViewOverride = null

    const customTransport = {
      mode: 'desktop',
      platform: 'macos',
      filePath: (file) => file?.name || '',
      rendererReady: () => {},
      onEvent: (fn) => {
        eventListeners.add(fn)
        return () => {
          eventListeners.delete(fn)
        }
      },
      onUiRequest: (fn) => {
        uiListeners.add(fn)
        return () => {
          uiListeners.delete(fn)
        }
      },
      answerUi: () => {},
      openExternal: async () => {},
      call: async (cmd, args = {}) => {
        if (cmd === 'bot.webview-status') {
          return { nativeWebViewAvailable: true }
        }
        if (cmd === 'bot.webview-attach' || cmd === 'bot.webview-bounds' || cmd === 'bot.webview-detach' || cmd === 'bot.webview-navigate') {
          webviewCalls.push({ cmd, args })
          return { ok: true, url: args?.url || 'https://chatgpt.com/dots/home' }
        }
        if (cmd === 'chat.list') {
          const list = await window.__hostCoreCall('chat.list', args)
          return Array.isArray(list) ? [...list, dotBotGroup] : [dotBotGroup]
        }
        if (cmd === 'chat.get' && args?.id === DOT_BOT_ID) {
          return dotBotGroup
        }
        if (cmd === 'chat.history' && args?.id === DOT_BOT_ID) {
          return { messages: [], nextBefore: null }
        }
        if ((cmd === 'chat.topics' || cmd === 'bot.composer-options') && args?.id === DOT_BOT_ID) {
          return cmd === 'chat.topics' ? [] : { items: [] }
        }
        if (cmd === 'chat.read' && args?.id === DOT_BOT_ID) {
          return { ok: true, readSequence: 0 }
        }
        if (cmd === 'conversation.files' && args?.conversation === 'group:' + DOT_BOT_ID) {
          return { files: [] }
        }
        if (cmd === 'conversation.details' && args?.conversation === 'group:' + DOT_BOT_ID) {
          return { polls: [], checklists: [], questions: [], notes: [] }
        }
        if (cmd === 'view.get' && localBotViewOverride) {
          return localBotViewOverride
        }
        if (cmd === 'view.open' && args?.chatId === DOT_BOT_ID) {
          localBotViewOverride = { kind: 'messages', chatId: DOT_BOT_ID, revision: ++syntheticRev }
          for (const fn of [...eventListeners]) {
            fn({ channel: 'view:changed', payload: localBotViewOverride })
          }
          return localBotViewOverride
        }
        const data = await window.__hostCoreCall(cmd, args)
        if (cmd === 'view.open' || cmd === 'view.select' || cmd === 'view.close') {
          localBotViewOverride = null
          if (data && typeof data === 'object' && typeof data.revision === 'number') {
            data.revision = Math.max(data.revision, ++syntheticRev)
            for (const fn of [...eventListeners]) {
              fn({ channel: 'view:changed', payload: data })
            }
          }
        }
        return data
      },
    }

    let crashEnabled = false
    const editorRequests = []
    const dirtyEvents = []
    let reloadRequests = 0
    let readyHandle = null

    function HostShell() {
      const [tab, setTab] = useState('work')
      const [hostTheme, setHostTheme] = useState('light')
      const [workMounted, setWorkMounted] = useState(true)
      const [strictModeWrap, setStrictModeWrap] = useState(false)
      const [hostShortcutHits, setHostShortcutHits] = useState(0)
      const botRef = useRef(null)

      useEffect(() => {
        const hostBeforeUnload = (e) => {
          if (window.__hostHasUnsavedBuild) {
            e.preventDefault()
            e.returnValue = ''
          }
        }
        window.addEventListener('beforeunload', hostBeforeUnload)
        return () => window.removeEventListener('beforeunload', hostBeforeUnload)
      }, [])

      const callbacks = useMemo(
        () => ({
          onOpenFileInEditor: (req) => {
            editorRequests.push(req)
          },
          onDirtyStateChange: (dirty) => {
            dirtyEvents.push(dirty)
          },
          onReloadRequested: () => {
            reloadRequests += 1
            crashEnabled = false
            sessionStore.setSummaries([])
          },
          onReady: (handle) => {
            readyHandle = handle
          },
        }),
        [],
      )

      const hostConfig = useMemo(
        () => ({
          mode: 'embedded',
          visible: tab === 'work',
          chrome: {
            showWindowHeader: false,
            showWorkspaceToolbar: true,
            showTrafficLights: false,
            showGlobalSearch: false,
          },
          themeSource: 'host',
          hostTheme,
          shortcuts: {
            captureCommandPalette: false,
            captureHistory: false,
            captureZoom: false,
            captureSettings: false,
          },
          transport: customTransport,
          callbacks,
        }),
        [tab, hostTheme, callbacks],
      )

      window.__r709 = {
        setTabSync: (next) => flushSync(() => setTab(next)),
        setHostThemeSync: (next) => flushSync(() => setHostTheme(next)),
        setWorkMountedSync: (next, strict = false) => {
          flushSync(() => {
            setStrictModeWrap(Boolean(strict))
            setWorkMounted(next)
          })
        },
        setLangSync: (lang) => flushSync(() => setInterfaceLanguage(lang)),
        getBotRef: () => botRef.current,
        getReadyHandle: () => readyHandle,
        hasDirtyState: () => Boolean(botRef.current?.hasDirtyState()),
        flush: () => botRef.current.flush(),
        getView: () => botRef.current.getView(),
        navigate: (cmd, args) => botRef.current.navigate(cmd, args),
        getEditorRequests: () => editorRequests.slice(),
        getDirtyEvents: () => dirtyEvents.slice(),
        getReloadRequests: () => reloadRequests,
        getHostShortcutHits: () => hostShortcutHits,
        getBeforeUnloadCount: () => beforeUnloadFns.size,
        getWebviewCalls: () => webviewCalls.slice(),
        clearWebviewCalls: () => { webviewCalls.length = 0 },
        isMessageSurfaceVisible: () => {
          const el = document.querySelector('#host-work-pane .message-view')
          return computeMessageSurfaceVisible(el, true)
        },
        triggerRenderCrash: () => {
          crashEnabled = true
          const approvals = {}
          Object.defineProperty(approvals, 'length', {
            configurable: true,
            get() {
              if (crashEnabled) {
                throw new Error('Synthetic embedded sibling-view render crash')
              }
              return 0
            },
          })
          flushSync(() => {
            sessionStore.setSummaries([{ id: 'crash-probe', busy: false, approvals }])
          })
        },
        getTeardownStats: () => ({
          eventListeners: eventListeners.size,
          uiListeners: uiListeners.size,
          trackedIntervals: trackedIntervals.size,
          windowAgentsRestored: window.agents === priorHostAgents,
          aexusEmbeddedAttr: document.documentElement.dataset.aexusEmbedded ?? null,
          extraBodyNodes: [...document.body.children]
            .filter((el) => el.id !== 'host-app-root' && el.tagName !== 'SCRIPT')
            .map((el) => el.tagName + '.' + el.className),
        }),
      }

      const buildBg = hostTheme === 'dark' ? 'rgb(18, 26, 42)' : 'rgb(241, 245, 249)'
      const buildFg = hostTheme === 'dark' ? 'rgb(226, 232, 240)' : 'rgb(15, 23, 42)'

      return (
        <div
          id="host-shell"
          style={{
            width: '1280px',
            height: '820px',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            fontFamily: 'system-ui, sans-serif',
          }}
        >
          <nav
            id="host-topbar"
            style={{
              height: '44px',
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '0 12px',
              background: '#0f172a',
              color: '#f8fafc',
            }}
          >
            <button id="host-tab-build" type="button" onClick={() => setTab('build')}>
              Build
            </button>
            <button id="host-tab-work" type="button" onClick={() => setTab('work')}>
              Work
            </button>
            <button
              id="host-toggle-theme"
              type="button"
              onClick={() => setHostTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            >
              Theme: {hostTheme}
            </button>
          </nav>

          <div
            id="host-panes"
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'row',
            }}
          >
            <section
              id="host-build-pane"
              onKeyDown={(e) => {
                if (e.key === 'Escape' || e.key === '?' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) {
                  setHostShortcutHits((c) => c + 1)
                }
              }}
              style={{
                width: '360px',
                flexShrink: 0,
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                padding: '16px',
                boxSizing: 'border-box',
                backgroundColor: buildBg,
                color: buildFg,
                borderRight: '1px solid rgba(148, 163, 184, 0.3)',
              }}
            >
              <h3 style={{ margin: '0 0 12px 0' }}>Host Build Sibling View</h3>
              <input
                id="host-build-input"
                type="text"
                placeholder="Host editor command input"
              />
              <div id="host-modal" data-testid="host-modal" style={{ marginTop: '12px' }}>
                Host Sibling Modal Slot
              </div>
            </section>

            <section
              id="host-work-pane"
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 0,
                display: 'flex',
              }}
            >
              {workMounted &&
                (strictModeWrap ? (
                  <React.StrictMode>
                    <AexusBotRoot ref={botRef} host={hostConfig} />
                  </React.StrictMode>
                ) : (
                  <AexusBotRoot ref={botRef} host={hostConfig} />
                ))}
            </section>
          </div>
        </div>
      )
    }

    trackIntervalsEnabled = true
    createRoot(document.getElementById('host-app-root')).render(<HostShell />)
  `

  const harnessJs = path.join(tempRoot, 'host-sibling-e2e.js')
  await build({
    stdin: { contents: hostHarnessSrc, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile: harnessJs,
    jsx: 'automatic',
    plugins: [viteAssetQueryPlugin],
    loader: {
      '.woff': 'dataurl',
      '.woff2': 'dataurl',
      '.ttf': 'dataurl',
      '.svg': 'dataurl',
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.jpeg': 'dataurl',
      '.webp': 'dataurl',
    },
    logLevel: 'silent',
  })
  const harnessCss = harnessJs.replace(/\.js$/, '.css')
  assert.ok(fs.existsSync(harnessCss), 'Expected embedStyles CSS bundle to be emitted alongside host harness JS')

  const htmlPath = path.join(tempRoot, 'host-sibling-e2e.html')
  fs.writeFileSync(
    htmlPath,
    `<!doctype html>
<html lang="fr">
  <head>
    <meta charset="utf-8" />
    <title>Host App Sibling-View E2E</title>
    <link rel="stylesheet" href="file://${harnessCss}" />
  </head>
  <body style="margin:0;padding:0;overflow:hidden;">
    <div id="host-app-root"></div>
    <script src="file://${harnessJs}"></script>
  </body>
</html>`,
    'utf8',
  )

  browser = await chromium.launch({
    headless: true,
    ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } })
  page.setDefaultTimeout(12000)

  await page.exposeFunction('__hostCoreCall', async (cmd, args) => {
    const res = await f.request(null, cmd, args ?? {})
    if (!res.ok) {
      throw Object.assign(new Error(res.error || 'Core RPC failed'), res.code ? { code: res.code } : {})
    }
    return res.data
  })

  let frameNavigations = 0
  page.on('framenavigated', () => {
    frameNavigations += 1
  })

  await page.goto(`file://${htmlPath}`)
  await page.locator('#host-work-pane .aexus-bot-root[data-host-mode="embedded"]').waitFor({ state: 'visible' })
  await page.locator('#host-work-pane .message-view').waitFor({ state: 'visible' })
  const initialNavigations = frameNavigations

  // -------------------------------------------------------------------------
  // Invariant 1: Non-collapsed bounded container alongside #host-build-pane
  // -------------------------------------------------------------------------
  const layoutCheck = await page.evaluate(() => {
    const buildRect = document.getElementById('host-build-pane').getBoundingClientRect()
    const workRect = document.getElementById('host-work-pane').getBoundingClientRect()
    const botRoot = document.querySelector('#host-work-pane .aexus-bot-root[data-host-mode="embedded"]')
    const botRect = botRoot.getBoundingClientRect()
    const buildStyle = getComputedStyle(document.getElementById('host-build-pane'))
    return {
      buildWidth: Math.round(buildRect.width),
      buildHeight: Math.round(buildRect.height),
      buildBg: buildStyle.backgroundColor,
      workWidth: Math.round(workRect.width),
      workHeight: Math.round(workRect.height),
      botWidth: Math.round(botRect.width),
      botHeight: Math.round(botRect.height),
      containerType: getComputedStyle(botRoot).containerType,
    }
  })
  assert.equal(layoutCheck.buildWidth, 360, 'Sibling #host-build-pane width must stay 360px')
  assert.ok(layoutCheck.buildHeight > 700, `Expected #host-build-pane height > 700px, got ${layoutCheck.buildHeight}`)
  assert.equal(layoutCheck.buildBg, 'rgb(241, 245, 249)', '#host-build-pane must preserve its own styling')
  assert.ok(layoutCheck.botHeight > 400, `Embedded .aexus-bot-root must not collapse (got ${layoutCheck.botHeight}px)`)
  assert.equal(layoutCheck.botHeight, layoutCheck.workHeight, '.aexus-bot-root must fill #host-work-pane height')
  assert.equal(layoutCheck.botWidth, layoutCheck.workWidth, '.aexus-bot-root must fill #host-work-pane width')
  pass('Invariant 1: Non-collapsed bounded container side-by-side with #host-build-pane verified')

  // -------------------------------------------------------------------------
  // Invariant 2: Embedded toolbar & zero traffic-light gap
  // -------------------------------------------------------------------------
  const toolbarCheck = await page.evaluate(() => {
    const header = document.querySelector('#host-work-pane .company-header[data-embedded-toolbar="true"]')
    if (!header) return null
    const cs = getComputedStyle(header)
    const rect = header.getBoundingClientRect()
    const launcher = header.querySelector('.company-launcher')
    return {
      visible: rect.height > 20 && rect.width > 200,
      paddingLeft: cs.paddingLeft,
      paddingRight: cs.paddingRight,
      appRegion: cs.getPropertyValue('-webkit-app-region').trim(),
      trafficLightsAttr: launcher?.getAttribute('data-traffic-lights'),
      hasSettingsBtn: Boolean(header.querySelector('.application-settings-trigger')),
      hasLibraryBtn: Boolean(header.querySelector('.application-library-trigger')),
      hasGlobalSearchBtn: Boolean(header.querySelector('.header-spotlight-trigger')),
    }
  })
  assert.ok(toolbarCheck && toolbarCheck.visible, '.company-header[data-embedded-toolbar="true"] must be visible')
  assert.equal(toolbarCheck.paddingLeft, '12px', 'Embedded toolbar must remove 86px traffic-light left padding')
  assert.equal(toolbarCheck.appRegion, 'no-drag', 'Embedded toolbar must set -webkit-app-region: no-drag')
  assert.equal(toolbarCheck.trafficLightsAttr, 'false')
  assert.equal(toolbarCheck.hasSettingsBtn, true)
  assert.equal(toolbarCheck.hasLibraryBtn, true)
  assert.equal(toolbarCheck.hasGlobalSearchBtn, false)
  pass('Invariant 2: Embedded workspace toolbar & zero traffic-light gap verified')

  // -------------------------------------------------------------------------
  // Invariant 3: Theme, CSS & shortcut isolation on document.documentElement
  // -------------------------------------------------------------------------
  const checkDocIsolation = () =>
    page.evaluate(() => {
      const docEl = document.documentElement
      const botRoot = document.querySelector('#host-work-pane .aexus-bot-root')
      return {
        htmlLang: docEl.lang,
        htmlAexusEmbedded: docEl.dataset.aexusEmbedded,
        htmlTheme: docEl.dataset.theme,
        htmlShellTheme: docEl.dataset.shellTheme,
        htmlPresentation: docEl.dataset.presentation,
        htmlWindowHidden: docEl.dataset.windowHidden,
        htmlZoom: docEl.style.zoom,
        htmlInlinePageZoom: docEl.style.getPropertyValue('--page-zoom'),
        htmlLeakedSurfaceCanvas: getComputedStyle(docEl).getPropertyValue('--surface-canvas').trim(),
        htmlLeakedUserBubble: getComputedStyle(docEl).getPropertyValue('--user-bubble').trim(),
        botShellTheme: botRoot.dataset.shellTheme,
        botTheme: botRoot.dataset.theme,
        botSurfaceCanvas: getComputedStyle(botRoot).getPropertyValue('--surface-canvas').trim(),
        buildBg: getComputedStyle(document.getElementById('host-build-pane')).backgroundColor,
      }
    })

  const lightIso = await checkDocIsolation()
  assert.equal(lightIso.htmlAexusEmbedded, 'true')
  assert.equal(lightIso.htmlLang, 'fr', 'Host <html lang="fr"> must not be overwritten')
  assert.equal(lightIso.htmlTheme, undefined)
  assert.equal(lightIso.htmlShellTheme, undefined)
  assert.equal(lightIso.htmlPresentation, undefined)
  assert.equal(lightIso.htmlZoom, '')
  assert.equal(lightIso.htmlInlinePageZoom, '')
  assert.equal(lightIso.htmlLeakedSurfaceCanvas, '', 'Zero :root --surface-canvas leakage onto <html>')
  assert.equal(lightIso.htmlLeakedUserBubble, '', 'Zero :root --user-bubble leakage onto <html>')
  assert.equal(lightIso.botShellTheme, 'light')
  assert.ok(lightIso.botSurfaceCanvas.length > 0, '.aexus-bot-root must resolve --surface-canvas')

  // Toggle hostTheme light -> dark -> light
  await page.evaluate(() => window.__r709.setHostThemeSync('dark'))
  await page.waitForFunction(
    () => document.querySelector('#host-work-pane .aexus-bot-root')?.dataset.shellTheme === 'dark',
  )
  const darkIso = await checkDocIsolation()
  assert.equal(darkIso.htmlTheme, undefined)
  assert.equal(darkIso.htmlShellTheme, undefined)
  assert.equal(darkIso.htmlLeakedSurfaceCanvas, '')
  assert.equal(darkIso.botShellTheme, 'dark')
  assert.equal(darkIso.botTheme, 'black')
  assert.equal(darkIso.buildBg, 'rgb(18, 26, 42)')

  await page.evaluate(() => window.__r709.setHostThemeSync('light'))
  await page.waitForFunction(
    () => document.querySelector('#host-work-pane .aexus-bot-root')?.dataset.shellTheme === 'light',
  )

  // Focus sibling #host-build-input and press Cmd/Ctrl+K, ?, Escape -> stays inside host view
  await page.locator('#host-build-input').click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await page.keyboard.press('?')
  await page.keyboard.press('Escape')
  const shortcutIso = await page.evaluate(() => ({
    hostHits: window.__r709.getHostShortcutHits(),
    botSpotlightOpen: Boolean(document.querySelector('.cmdk-backdrop, .spotlight-backdrop')),
    botShortcutsOpen: Boolean(document.querySelector('.shortcut-cheatsheet-modal, .shortcuts-modal-backdrop')),
  }))
  assert.ok(shortcutIso.hostHits >= 3, 'Host sibling view must receive its own keyboard shortcuts')
  assert.equal(shortcutIso.botSpotlightOpen, false, 'Embedded AexusBotRoot must not hijack Cmd/Ctrl+K from sibling pane')
  assert.equal(shortcutIso.botShortcutsOpen, false, 'Embedded AexusBotRoot must not hijack ? from sibling pane')
  pass('Invariant 3: Theme, CSS variable, lang, zoom, and keyboard shortcut isolation verified')

  // -------------------------------------------------------------------------
  // Invariant 4: Portal containment & Invariant 6c (dirty state + beforeunload + flush)
  // -------------------------------------------------------------------------
  // Open Quick Create menu inside Work -> portals into .aexus-bot-portal-host
  await page.locator('#host-work-pane .message-directory-create').click()
  await page.locator('#host-work-pane .aexus-bot-portal-host .message-create-menu').waitFor({ state: 'visible' })

  const menuPortalCheck = await page.evaluate(() => {
    const portalHost = document.querySelector('#host-work-pane .aexus-bot-root > .aexus-bot-portal-host')
    const menu = portalHost?.querySelector('.message-create-menu')
    const workRect = document.getElementById('host-work-pane').getBoundingClientRect()
    const hostRect = portalHost.getBoundingClientRect()
    const cs = getComputedStyle(portalHost)
    const extraBodyChildren = [...document.body.children].filter(
      (el) => el.id !== 'host-app-root' && el.tagName !== 'SCRIPT',
    )
    return {
      hasMenuInPortalHost: Boolean(menu),
      portalPosition: cs.position,
      portalOverflow: cs.overflow,
      withinWorkPane:
        hostRect.left >= workRect.left - 1 &&
        hostRect.right <= workRect.right + 1 &&
        hostRect.top >= workRect.top - 1 &&
        hostRect.bottom <= workRect.bottom + 1,
      extraBodyChildrenCount: extraBodyChildren.length,
    }
  })
  assert.equal(menuPortalCheck.hasMenuInPortalHost, true)
  assert.equal(menuPortalCheck.portalPosition, 'absolute')
  assert.equal(menuPortalCheck.portalOverflow, 'hidden')
  assert.equal(menuPortalCheck.withinWorkPane, true)
  assert.equal(menuPortalCheck.extraBodyChildrenCount, 0, 'Zero elements appended to document.body outside #host-app-root')

  // Click "New group" menu item -> opens GroupEditor modal inside .aexus-bot-portal-host
  await page
    .locator('#host-work-pane .aexus-bot-portal-host .message-create-menu button[role="menuitem"]', {
      hasText: 'New group',
    })
    .click()
  const groupDialog = page.locator('#host-work-pane .aexus-bot-portal-host .group-creation-dialog')
  await groupDialog.waitFor({ state: 'visible' })

  const modalPortalCheck = await page.evaluate(() => ({
    extraBodyChildrenCount: [...document.body.children].filter(
      (el) => el.id !== 'host-app-root' && el.tagName !== 'SCRIPT',
    ).length,
    beforeUnloadCount: window.__r709.getBeforeUnloadCount(),
    initialDirty: window.__r709.hasDirtyState(),
  }))
  assert.equal(modalPortalCheck.extraBodyChildrenCount, 0, 'GroupEditor modal must stay strictly inside .aexus-bot-portal-host')
  assert.equal(modalPortalCheck.beforeUnloadCount, 1, 'Embedded AexusBotRoot must attach 0 window beforeunload listeners (only host shell listener exists)')
  assert.equal(modalPortalCheck.initialDirty, false)
  pass('Invariant 4: Portal containment inside .aexus-bot-portal-host (0 document.body escapes) verified')

  // Type unsaved draft into GroupEditor -> hasDirtyState() === true & onDirtyStateChange(true)
  await groupDialog.locator('input[name="chat-name"]').fill('Draft Embedded Sibling Group')
  await page.waitForFunction(() => window.__r709.hasDirtyState() === true)
  const dirtyActiveCheck = await page.evaluate(() => ({
    hasDirty: window.__r709.hasDirtyState(),
    dirtyEvents: window.__r709.getDirtyEvents(),
    beforeUnloadCount: window.__r709.getBeforeUnloadCount(),
  }))
  assert.equal(dirtyActiveCheck.hasDirty, true)
  assert.ok(dirtyActiveCheck.dirtyEvents.includes(true), 'callbacks.onDirtyStateChange(true) must fire on unsaved draft')
  assert.equal(dirtyActiveCheck.beforeUnloadCount, 1, 'Still 0 window beforeunload listeners added by embedded bot')

  // Cancel GroupEditor -> dirty clears -> botRef.current.flush() succeeds cleanly
  await groupDialog.locator('button', { hasText: 'Cancel' }).click()
  await groupDialog.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => window.__r709.hasDirtyState() === false)
  await page.evaluate(async () => {
    await window.__r709.flush()
  })

  // -------------------------------------------------------------------------
  // Invariant 5: Visibility toggle (visible: false -> true) + BotEmbeddedView detach/resume
  // -------------------------------------------------------------------------
  await page.evaluate(async () => {
    window.__r709.clearWebviewCalls()
    await window.__r709.navigate('view.open', { kind: 'messages', chatId: 'bot-dots-e2e' })
  })
  const openWebViewBtn = page.locator('#host-work-pane button', { hasText: 'Open Web View' })
  await openWebViewBtn.waitFor({ state: 'visible' })
  await openWebViewBtn.click()

  await page.waitForFunction(
    () => window.__r709.getWebviewCalls().some((c) => c.cmd === 'bot.webview-attach' && c.args?.id === 'bot-dots-e2e'),
  )
  assert.equal(await page.evaluate(() => window.__r709.isMessageSurfaceVisible()), true)

  // Switch host tab to Build -> visible: false
  await page.locator('#host-tab-build').click()
  await page.waitForFunction(
    () =>
      document.querySelector('#host-work-pane .aexus-bot-root')?.dataset.hostVisible === 'false' &&
      window.__r709.getWebviewCalls().some((c) => c.cmd === 'bot.webview-detach' && c.args?.key === 'bot:bot-dots-e2e'),
  )
  const hiddenState = await page.evaluate(() => ({
    hostVisibleAttr: document.querySelector('#host-work-pane .aexus-bot-root')?.dataset.hostVisible,
    surfaceVisible: window.__r709.isMessageSurfaceVisible(),
    detached: window.__r709
      .getWebviewCalls()
      .some((c) => c.cmd === 'bot.webview-detach' && c.args?.key === 'bot:bot-dots-e2e'),
  }))
  assert.equal(hiddenState.hostVisibleAttr, 'false')
  assert.equal(hiddenState.surfaceVisible, false, 'useMessageSurfaceVisible must pause when data-host-visible="false"')
  assert.equal(hiddenState.detached, true, 'BotEmbeddedView must emit bot.webview-detach when visible becomes false')

  // Switch host tab back to Work -> visible: true
  await page.evaluate(() => window.__r709.clearWebviewCalls())
  await page.locator('#host-tab-work').click()
  await page.waitForFunction(
    () =>
      document.querySelector('#host-work-pane .aexus-bot-root')?.dataset.hostVisible === 'true' &&
      window.__r709.getWebviewCalls().some((c) => c.cmd === 'bot.webview-attach' && c.args?.id === 'bot-dots-e2e'),
  )
  assert.equal(await page.evaluate(() => window.__r709.isMessageSurfaceVisible()), true)
  pass('Invariant 5: Visibility toggle (visible: false -> true) surface pause & BotEmbeddedView detach/re-attach verified')

  // -------------------------------------------------------------------------
  // Invariant 6: onReady handle, onOpenFileInEditor, and ErrorBoundary onReloadRequested
  // -------------------------------------------------------------------------
  const handleIdentityOk = await page.evaluate(() => {
    const refHandle = window.__r709.getBotRef()
    const cbHandle = window.__r709.getReadyHandle()
    return Boolean(refHandle && cbHandle && refHandle === cbHandle)
  })
  assert.equal(handleIdentityOk, true, 'botRef.current and callbacks.onReady(handle) must expose the AexusBotHandle')

  await page.evaluate(async (groupId) => {
    await window.__r709.navigate('view.open', { kind: 'messages', chatId: groupId })
  }, grp.id)
  const fileLink = page.locator('#host-work-pane a', { hasText: 'src/auth.ts:42' })
  await fileLink.waitFor({ state: 'visible' })
  await fileLink.click()

  const editorReqs = await page.evaluate(() => window.__r709.getEditorRequests())
  assert.equal(editorReqs.length, 1, 'Clicking file://#L42 link must invoke callbacks.onOpenFileInEditor')
  assert.equal(editorReqs[0].path, '/workspace/project/src/auth.ts')
  assert.equal(editorReqs[0].line, 42)

  // Trigger synthetic render crash inside ErrorBoundary inside .aexus-bot-root
  await page.evaluate(() => window.__r709.triggerRenderCrash())
  const fallbackAlert = page.locator('#host-work-pane .aexus-bot-root [data-error-boundary="fallback"]')
  await fallbackAlert.waitFor({ state: 'visible' })
  assert.equal(
    await page.locator('#host-build-pane h3').textContent(),
    'Host Build Sibling View',
    'Sibling #host-build-pane must survive an ErrorBoundary crash inside #host-work-pane',
  )

  await fallbackAlert.locator('[data-error-boundary-action="reload"]').click()
  const crashCheck = await page.evaluate(() => ({
    reloadRequests: window.__r709.getReloadRequests(),
  }))
  assert.equal(crashCheck.reloadRequests, 1, 'Clicking Reload in embedded ErrorBoundary must invoke callbacks.onReloadRequested')
  assert.equal(frameNavigations, initialNavigations, 'Embedded ErrorBoundary must NEVER call window.location.reload()')

  await fallbackAlert.locator('[data-error-boundary-action="reset"]').click()
  await page.locator('#host-work-pane .message-view').waitFor({ state: 'visible' })
  pass('Invariant 6: AexusBotHandle, onOpenFileInEditor, dirty-state registry, flush(), and ErrorBoundary containment verified')

  // -------------------------------------------------------------------------
  // Invariant 7: Clean unmount teardown + clean remount/second-unmount cycle
  // -------------------------------------------------------------------------
  await page.evaluate(() => window.__r709.setWorkMountedSync(false))
  const teardown = await page.evaluate(() => window.__r709.getTeardownStats())
  assert.equal(teardown.windowAgentsRestored, true, 'Unmounting <AexusBotRoot> must restore prior window.agents transport')
  assert.equal(teardown.aexusEmbeddedAttr, null, 'Unmounting final embedded root must clear data-aexus-embedded from <html>')
  assert.equal(teardown.eventListeners, 0, `Expected 0 leaked api.onEvent subscriptions after unmount, got ${teardown.eventListeners}`)
  assert.equal(teardown.uiListeners, 0, `Expected 0 leaked api.onUiRequest subscriptions after unmount, got ${teardown.uiListeners}`)
  assert.equal(teardown.trackedIntervals, 0, `Expected 0 leaked setInterval timers after unmount, got ${teardown.trackedIntervals}`)
  assert.deepEqual(teardown.extraBodyNodes, [], 'Expected 0 leaked DOM nodes in document.body after unmount')

  // Remount <AexusBotRoot> under <React.StrictMode> inside #host-work-pane and verify full recovery + second clean teardown
  await page.evaluate(() => window.__r709.setWorkMountedSync(true, true))
  await page.locator('#host-work-pane .aexus-bot-root[data-host-mode="embedded"]').waitFor({ state: 'visible' })
  await page.locator('#host-work-pane .message-view').waitFor({ state: 'visible' })
  const remountState = await page.evaluate(() => ({
    aexusEmbeddedAttr: document.documentElement.dataset.aexusEmbedded,
    activeListeners: window.__r709.getTeardownStats().eventListeners,
    hasHandle: Boolean(window.__r709.getBotRef()),
  }))
  assert.equal(remountState.aexusEmbeddedAttr, 'true')
  assert.equal(remountState.hasHandle, true, 'StrictMode remount must populate forwarded botRef handle')
  assert.ok(remountState.activeListeners >= 1, 'StrictMode remounted <AexusBotRoot> must re-attach upstream transport events')

  await page.evaluate(() => window.__r709.setWorkMountedSync(false))
  const teardown2 = await page.evaluate(() => window.__r709.getTeardownStats())
  assert.equal(teardown2.windowAgentsRestored, true)
  assert.equal(teardown2.aexusEmbeddedAttr, null)
  assert.equal(teardown2.eventListeners, 0)
  assert.equal(teardown2.uiListeners, 0)
  assert.equal(teardown2.trackedIntervals, 0)
  assert.deepEqual(teardown2.extraBodyNodes, [])
  pass('Invariant 7: Clean StrictMode mount/unmount/remount teardown (transport restored, 0 leaked listeners/intervals/DOM nodes) verified')

  console.log(`\nALL ${passed.length} SEAT-R7-09 CHECKS PASSED`)
} finally {
  await browser?.close().catch(() => {})
  await f?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
