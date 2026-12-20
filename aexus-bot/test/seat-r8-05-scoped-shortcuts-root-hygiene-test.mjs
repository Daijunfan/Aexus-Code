// Round 8 Seat 05 — Scoped Embedded Keyboard Shortcuts & Multi-Root `AexusBotRoot` Hygiene
// Verifies R8-EMBED-03 & R8-EMBED-04:
// 1. Static & Architectural Audit:
//    - LOC bounds across all 6 Seat 05 files (MessageView.tsx <= 750, LibraryView.tsx <= 750,
//      useBotChannelFeed.ts <= 750, BotChannelModals.tsx <= 750, useChannelKeyboardTriage.ts <= 750,
//      AexusBotRoot.tsx <= 500).
//    - Zero `retainedModuleEventHandlers` module-global leak in `AexusBotRoot.tsx`.
//    - Zero bare `document.querySelector` in `useChannelKeyboardTriage.ts` `hasBlockingChannelOverlay`,
//      `MessageView.tsx`, `LibraryView.tsx`, and `BotChannelModals.tsx`.
//    - `architecture-boundaries-test.mjs` (cycles: []) and `language-coverage-test.mjs` pass.
// 2. Headless Chromium (`--web`) Side-by-Side Sibling-View Shortcut Isolation (R8-EMBED-03):
//    - Mounts `<AexusBotRoot host={{ mode: 'embedded', ... }} />` alongside `#host-sibling-pane`
//      (`#host-sibling-btn`, `#host-sibling-editor`, `#host-sibling-modal[aria-modal="true"]`).
//    - Focused `#host-sibling-editor`: `Cmd/Ctrl+\`, `Cmd/Ctrl+F`, `j`, `k`, `Escape` cause 0 sidebar
//      toggles (`MessageView` & `LibraryView`), 0 channel searches, 0 triage moves, and 0 modal closes.
//    - Focused inside `.aexus-bot-root`: `Cmd/Ctrl+\`, `Cmd/Ctrl+F`, `j`, `k`, `Escape` all work normally
//      (even when `#host-sibling-modal[aria-modal="true"]` is open in the sibling pane).
//    - Toggling `visible: false` suppresses shortcuts both inside and outside `.aexus-bot-root`.
// 3. Cross-Instance `AexusBotRoot` Transport Hygiene & StrictMode Lifecycle (R8-EMBED-04):
//    - Genuine unmount of `AexusBotRoot` #1 (even after >25ms macrotask tick with an un-disposed `api.onEvent`
//      listener) followed by mounting `AexusBotRoot` #2 with `mockTransport2` attaches 0 stale `onEvent`
//      handlers from instance #1 to `mockTransport2`.
//    - `<React.StrictMode>` mount -> simulated unmount -> remount on `AexusBotRoot` #3 re-attaches
//      listeners cleanly and leaves 0 leaked listeners after final unmount.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { fixtureCore } from './fixtures/headless-core.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r8-05-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const passed = []
function pass(label) {
  passed.push(label)
  console.log(`PASS [seat-r8-05] ${label}`)
}

function countLines(relPath) {
  const raw = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
  return raw.endsWith('\n') ? raw.split(/\r?\n/).length - 1 : raw.split(/\r?\n/).length
}

const viteAssetQueryPlugin = {
  name: 'vite-asset-query',
  setup(b) {
    b.onResolve({ filter: /\?(?:raw|url(?:&.*)?|worker)$/ }, (args) => {
      const [cleanSpec, query] = args.path.split('?')
      if (query === 'worker') {
        return { path: args.path, namespace: 'vite-worker-stub' }
      }
      const resolved = cleanSpec.startsWith('.')
        ? path.resolve(args.resolveDir, cleanSpec)
        : path.resolve(ROOT, 'node_modules', cleanSpec)
      return {
        path: resolved,
        namespace: query === 'raw' ? 'vite-raw' : 'vite-url',
      }
    })
    b.onLoad({ filter: /.*/, namespace: 'vite-worker-stub' }, () => ({
      contents: 'export default "data:text/javascript,"',
      loader: 'js',
    }))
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

let f
let browser
try {
  // =========================================================================
  // PHASE 1: Static Audit, LOC Budgets, i18n Freeze & Zero Cycles
  // =========================================================================
  const locBounds = [
    ['src/renderer/src/components/MessageView.tsx', 750],
    ['src/renderer/src/components/LibraryView.tsx', 750],
    ['src/renderer/src/components/bots/useBotChannelFeed.ts', 750],
    ['src/renderer/src/components/bots/BotChannelModals.tsx', 750],
    ['src/renderer/src/chat/useChannelKeyboardTriage.ts', 750],
    ['src/renderer/src/runtime/AexusBotRoot.tsx', 500],
  ]
  for (const [rel, cap] of locBounds) {
    const loc = countLines(rel)
    assert.ok(loc <= cap, `${rel} exceeded ${cap} LOC cap (got ${loc})`)
  }

  const rootSrc = fs.readFileSync(path.join(RENDERER, 'runtime/AexusBotRoot.tsx'), 'utf8')
  assert.ok(
    !rootSrc.includes('retainedModuleEventHandlers'),
    'AexusBotRoot.tsx must not retain a module-global retainedModuleEventHandlers set',
  )

  const triageSrc = fs.readFileSync(path.join(RENDERER, 'chat/useChannelKeyboardTriage.ts'), 'utf8')
  assert.ok(
    !triageSrc.includes('document.querySelector<HTMLElement>(BLOCKING_OVERLAY_SELECTOR)'),
    'useChannelKeyboardTriage.ts must scope BLOCKING_OVERLAY_SELECTOR queries instead of bare document.querySelector',
  )

  for (const rel of [
    'src/renderer/src/components/MessageView.tsx',
    'src/renderer/src/components/LibraryView.tsx',
    'src/renderer/src/components/bots/BotChannelModals.tsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.ok(
      !/document\.documentElement\.(dataset|style|getAttribute|setAttribute|classList)/.test(src),
      `${rel} must not read/mutate document.documentElement attributes or styles directly`,
    )
    assert.ok(
      !/\bdocument\.querySelector(All)?\s*(<|\()/.test(src),
      `${rel} must not run bare document.querySelector*`,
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

  pass('Static audit, LOC budgets, zero retainedModuleEventHandlers, zero architecture cycles, and i18n coverage verified')

  // =========================================================================
  // PHASE 2 & 3: Headless Chromium (--web) Sibling-View E2E & Multi-Root Hygiene
  // =========================================================================
  f = await fixtureCore()
  const core = async (cmd, args = {}) => {
    const res = await f.request(null, cmd, args)
    assert.ok(res.ok, `${cmd} failed: ${res.error}`)
    return res.data
  }
  await core('settings.set', { language: 'en' })
  const publisher = await f.create('Channel Publisher', 'secretary')
  const reader = await f.create('Channel Reader', 'employee')
  const channel = await core('chat.create', {
    name: 'Embedded Signal Channel',
    kind: 'channel',
    members: [publisher.id],
  })
  const pubToken = await f.token(publisher.id)
  const post1 = await f.request(pubToken, 'chat.post', {
    id: channel.id,
    text: '# Signal Alpha\n\nFirst embedded channel update for keyboard triage and detail inspection.',
  })
  assert.ok(post1.ok, `chat.post 1 failed: ${post1.error}`)
  const post2 = await f.request(pubToken, 'chat.post', {
    id: channel.id,
    text: '# Signal Beta\n\nSecond embedded channel update for J/K triage and Escape modal scoping.',
  })
  assert.ok(post2.ok, `chat.post 2 failed: ${post2.error}`)
  void reader

  const harnessSrc = `
    import React, { useEffect, useMemo, useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    import { AexusBotRoot, HostRuntimeProvider } from './embed'
    import { api } from './api'
    import { useChannelKeyboardTriage } from './chat/useChannelKeyboardTriage'

    const priorHostAgents = {
      __sentinel: 'host-original-agents',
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

    function makeCoreTransport(tag) {
      const listeners = new Set()
      let syntheticRev = 5000
      const transport = {
        tag,
        mode: 'desktop',
        platform: 'macos',
        filePath: (file) => file?.name || '',
        rendererReady: () => {},
        onEvent: (fn) => {
          listeners.add(fn)
          return () => {
            listeners.delete(fn)
          }
        },
        onUiRequest: () => () => {},
        answerUi: () => {},
        openExternal: async () => {},
        call: async (cmd, args = {}) => {
          if (cmd === 'bot.webview-status') return { nativeWebViewAvailable: false }
          const data = await window.__hostCoreCall(cmd, args)
          if (cmd === 'view.open' || cmd === 'view.select' || cmd === 'view.close') {
            if (data && typeof data === 'object' && typeof data.revision === 'number') {
              data.revision = Math.max(data.revision, ++syntheticRev)
              for (const fn of [...listeners]) {
                fn({ channel: 'view:changed', payload: data })
              }
            }
          }
          return data
        },
      }
      return {
        transport,
        listeners,
        emit: (channel, payload) => {
          for (const fn of [...listeners]) {
            fn({ channel, payload })
          }
        },
      }
    }

    const t1 = makeCoreTransport('transport-1')
    const t2 = makeCoreTransport('transport-2')
    const t3 = makeCoreTransport('transport-3')

    const SAMPLE_TRIAGE_POSTS = [
      {
        id: 'hook-post-1',
        channelId: 'hook-ch',
        sourceId: 's1',
        sourceName: 'Hook Feed',
        plugin: 'x',
        externalId: 'e1',
        publishedAt: 1732600000000,
        title: 'Hook Card One',
        body: 'First hooked triage card',
        bodyTruncated: false,
        url: '',
        authorName: 'Author 1',
        saved: false,
        media: [],
      },
      {
        id: 'hook-post-2',
        channelId: 'hook-ch',
        sourceId: 's2',
        sourceName: 'Hook Feed',
        plugin: 'x',
        externalId: 'e2',
        publishedAt: 1732600060000,
        title: 'Hook Card Two',
        body: 'Second hooked triage card',
        bodyTruncated: false,
        url: '',
        authorName: 'Author 2',
        saved: false,
        media: [],
      },
    ]

    function HookedTriageBench({ visible }) {
      const [rootEl, setRootEl] = useState(null)
      const [portalEl, setPortalEl] = useState(null)
      const sectionRef = useRef(null)
      const feedRef = useRef(null)

      return (
        <div
          ref={setRootEl}
          id="hooked-triage-root"
          className="aexus-bot-root"
          data-host-mode="embedded"
          data-host-visible={visible ? 'true' : 'false'}
          style={{ width: '260px', height: '180px', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        >
          <HostRuntimeProvider
            host={{ mode: 'embedded', visible }}
            rootElement={rootEl}
            portalContainer={portalEl}
          >
            <HookedTriageInner sectionRef={sectionRef} feedRef={feedRef} />
            <div ref={setPortalEl} className="aexus-bot-portal-host" />
          </HostRuntimeProvider>
        </div>
      )
    }

    function HookedTriageInner({ sectionRef, feedRef }) {
      useChannelKeyboardTriage({
        feedRef,
        sectionRef,
        channelId: 'hook-ch',
        channelName: 'Hook Feed',
        posts: SAMPLE_TRIAGE_POSTS,
        onOpenPost: (p) => {
          window.__r805.hookOpenedPosts.push(p.id)
        },
      })
      return (
        <section ref={sectionRef} className="message-conversation channel-conversation" aria-label="Hook Feed">
          <div ref={feedRef} id="hooked-triage-feed" className="channel-feed" tabIndex={0}>
            {SAMPLE_TRIAGE_POSTS.map((p) => (
              <article key={p.id} className="channel-news-card" data-news-id={p.id} style={{ padding: 6 }}>
                <h2>{p.title}</h2>
                <div className="channel-news-body">{p.body}</div>
              </article>
            ))}
          </div>
        </section>
      )
    }

    function HostWorkspace() {
      const [activeInstance, setActiveInstance] = useState('root1') // 'root1' | 'none' | 'root2' | 'root3-strict'
      const [visible, setVisible] = useState(true)
      const [showSiblingModal, setShowSiblingModal] = useState(true)
      const [showHookBench, setShowHookBench] = useState(true)
      const botRef = useRef(null)

      const hostKeyEvents = useRef([])

      const activeBundle =
        activeInstance === 'root1'
          ? t1
          : activeInstance === 'root2'
            ? t2
            : activeInstance === 'root3-strict'
              ? t3
              : null

      const hostConfig = useMemo(
        () =>
          activeBundle
            ? {
                mode: 'embedded',
                visible,
                themeSource: 'host',
                hostTheme: 'dark',
                transport: activeBundle.transport,
                callbacks: {
                  onReady: (handle) => {
                    window.__r805.readyHandle = handle
                  },
                },
              }
            : null,
        [activeBundle, visible],
      )

      window.__r805.controls = {
        setVisible: (v) => flushSync(() => setVisible(v)),
        setShowSiblingModal: (v) => flushSync(() => setShowSiblingModal(v)),
        setShowHookBench: (v) => flushSync(() => setShowHookBench(v)),
        setActiveInstance: (inst) => flushSync(() => setActiveInstance(inst)),
        registerUnretainedInstance1Listener: () => {
          // Intentionally omit calling off() to mimic a module/render listener attached during root1's lifetime
          const leakedProbe = (ev) => {
            if (ev.channel === 'r805:probe') {
              window.__r805.leakedInstance1ProbeHits += 1
            }
          }
          window.__r805.leakedProbeFn = leakedProbe
          api.onEvent(leakedProbe)
        },
        getTransportStats: () => ({
          t1Listeners: t1.listeners.size,
          t2Listeners: t2.listeners.size,
          t3Listeners: t3.listeners.size,
          t2HasInstance1Probe: window.__r805.leakedProbeFn ? t2.listeners.has(window.__r805.leakedProbeFn) : false,
          t3HasInstance1Probe: window.__r805.leakedProbeFn ? t3.listeners.has(window.__r805.leakedProbeFn) : false,
          windowAgentsRestored: window.agents === priorHostAgents,
          aexusEmbedded: document.documentElement.dataset.aexusEmbedded ?? null,
        }),
        emitOnT2: (ch, payload) => t2.emit(ch, payload),
        emitOnT3: (ch, payload) => t3.emit(ch, payload),
        getHostKeyEvents: () => hostKeyEvents.current.slice(),
        clearHostKeyEvents: () => {
          hostKeyEvents.current.length = 0
        },
        getBotRef: () => botRef.current,
      }

      return (
        <div style={{ display: 'flex', width: '1280px', height: '820px', overflow: 'hidden' }}>
          <aside
            id="host-sibling-pane"
            style={{ width: '320px', flexShrink: 0, padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}
            onKeyDown={(e) => {
              hostKeyEvents.current.push({
                key: e.key,
                meta: e.metaKey,
                ctrl: e.ctrlKey,
                defaultPrevented: e.defaultPrevented,
              })
            }}
          >
            <button id="host-sibling-btn" type="button">Host Sibling Action</button>
            <div
              id="host-sibling-editor"
              tabIndex={0}
              style={{ height: '140px', border: '1px solid #64748b', padding: '8px' }}
            >
              Host IDE Split Editor Surface
            </div>
            {showSiblingModal && (
              <div id="host-sibling-modal" role="dialog" aria-modal="true" style={{ padding: '8px', border: '1px solid #94a3b8' }}>
                <button type="button" id="host-sibling-modal-btn">Sibling Modal Button</button>
              </div>
            )}
            {showHookBench && <HookedTriageBench visible={visible} />}
          </aside>

          <main
            id="host-bot-pane"
            style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', height: '100%' }}
          >
            {activeInstance !== 'none' && hostConfig && (
              activeInstance === 'root3-strict' ? (
                <React.StrictMode>
                  <AexusBotRoot key="root-3" ref={botRef} host={hostConfig} />
                </React.StrictMode>
              ) : (
                <AexusBotRoot key={activeInstance} ref={botRef} host={hostConfig} />
              )
            )}
          </main>
        </div>
      )
    }

    window.__r805 = {
      readyHandle: null,
      hookOpenedPosts: [],
      leakedInstance1ProbeHits: 0,
      leakedProbeFn: null,
      controls: null,
    }

    createRoot(document.getElementById('host-root')).render(<HostWorkspace />)
  `

  const harnessJs = path.join(tempRoot, 'seat-r8-05-harness.js')
  await build({
    stdin: { contents: harnessSrc, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile: harnessJs,
    jsx: 'automatic',
    define: { __APP_VERSION__: JSON.stringify('0.58.1') },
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
  assert.ok(fs.existsSync(harnessCss), 'Expected embedStyles CSS bundle alongside harness JS')

  const htmlPath = path.join(tempRoot, 'seat-r8-05-harness.html')
  fs.writeFileSync(
    htmlPath,
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="file://${harnessCss}" />
  </head>
  <body style="margin:0;padding:0;overflow:hidden;">
    <div id="host-root"></div>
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
  await page.emulateMedia({ reducedMotion: 'reduce' })
  page.setDefaultTimeout(15000)

  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  await page.exposeFunction('__hostCoreCall', async (cmd, args) => {
    const res = await f.request(null, cmd, args ?? {})
    if (!res.ok) {
      throw Object.assign(new Error(res.error || 'Core RPC failed'), res.code ? { code: res.code } : {})
    }
    return res.data
  })

  await page.goto(`file://${htmlPath}`)
  const mainBotRoot = page.locator('#host-bot-pane > .aexus-bot-root[data-host-mode="embedded"]')
  await expect(mainBotRoot).toBeVisible()
  const msgView = mainBotRoot.locator('.message-view')
  await expect(msgView).toBeVisible()

  const modKey = process.platform === 'darwin' ? 'Meta' : 'Control'

  // -------------------------------------------------------------------------
  // CHECK 2A: MessageView Cmd/Ctrl+\ & useChannelKeyboardTriage J/K/Esc isolation
  // -------------------------------------------------------------------------
  const initialMsgSidebarCollapsed = await msgView.evaluate((el) => el.classList.contains('is-sidebar-collapsed'))

  await page.evaluate(() => window.__r805.controls.clearHostKeyEvents())
  await page.locator('#host-sibling-editor').focus()
  await page.keyboard.press(`${modKey}+\\`)
  await page.keyboard.press(`${modKey}+f`)
  await page.keyboard.press('j')
  await page.keyboard.press('k')
  await page.keyboard.press('Escape')

  assert.equal(
    await msgView.evaluate((el) => el.classList.contains('is-sidebar-collapsed')),
    initialMsgSidebarCollapsed,
    'Pressing Cmd/Ctrl+\\ inside #host-sibling-editor must NOT toggle MessageView sidebar',
  )
  await expect(page.locator('#hooked-triage-root [data-kb-focused="true"]')).toHaveCount(0)

  const siblingEvents = await page.evaluate(() => window.__r805.controls.getHostKeyEvents())
  assert.ok(
    siblingEvents.some((e) => e.key === '\\' && e.defaultPrevented === false),
    'Host sibling pane must receive un-prevented Cmd/Ctrl+\\ shortcut',
  )
  assert.ok(
    siblingEvents.some((e) => e.key.toLowerCase() === 'f' && e.defaultPrevented === false),
    'Host sibling pane must receive un-prevented Cmd/Ctrl+F shortcut',
  )

  // Focus inside MessageView -> Cmd/Ctrl+\ MUST toggle sidebar even while #host-sibling-modal[aria-modal="true"] is open!
  await mainBotRoot.locator('.message-search input').focus()
  await page.keyboard.press(`${modKey}+\\`)
  assert.equal(
    await msgView.evaluate((el) => el.classList.contains('is-sidebar-collapsed')),
    !initialMsgSidebarCollapsed,
    'Pressing Cmd/Ctrl+\\ inside .aexus-bot-root must toggle MessageView sidebar even when sibling host has aria-modal="true"',
  )
  // Expand back
  await page.keyboard.press(`${modKey}+\\`)
  assert.equal(
    await msgView.evaluate((el) => el.classList.contains('is-sidebar-collapsed')),
    initialMsgSidebarCollapsed,
  )

  // Hooked useChannelKeyboardTriage inside #hooked-triage-root: works when focused, ignores sibling focus, suppressed when visible=false
  await page.locator('#hooked-triage-feed').focus()
  await page.keyboard.press('j')
  await expect(page.locator('#hooked-triage-root [data-news-id="hook-post-1"]')).toHaveAttribute('data-kb-focused', 'true')
  await page.keyboard.press('j')
  await expect(page.locator('#hooked-triage-root [data-news-id="hook-post-2"]')).toHaveAttribute('data-kb-focused', 'true')

  // Focus #host-sibling-editor -> k and Escape must NOT move or clear hooked triage focus!
  await page.locator('#host-sibling-editor').focus()
  await page.keyboard.press('k')
  await page.keyboard.press('Escape')
  await expect(page.locator('#hooked-triage-root [data-news-id="hook-post-2"]')).toHaveAttribute('data-kb-focused', 'true')

  // Focus back inside #hooked-triage-feed -> Escape clears focus
  await page.locator('#hooked-triage-feed').focus()
  await page.keyboard.press('Escape')
  await expect(page.locator('#hooked-triage-root [data-kb-focused="true"]')).toHaveCount(0)

  pass('R8-EMBED-03 (Part 1): MessageView Cmd/Ctrl+\\ and hooked useChannelKeyboardTriage J/K/Esc isolated from #host-sibling-editor')

  // -------------------------------------------------------------------------
  // CHECK 2B: BotChannelConversation (useBotChannelFeed Cmd/Ctrl+F, delegated J/K, BotChannelPostDetailModal Escape)
  // -------------------------------------------------------------------------
  await page.evaluate(async (channelId) => {
    await window.__r805.readyHandle.navigate('view.open', { kind: 'messages', chatId: channelId })
  }, channel.id)

  const channelSection = mainBotRoot.locator('.bot-channel-conversation')
  await expect(channelSection).toBeVisible()

  // Focus #host-sibling-editor and press Cmd/Ctrl+F -> must NOT open BotChannel search!
  await page.locator('#host-sibling-editor').focus()
  await page.keyboard.press(`${modKey}+f`)
  await expect(channelSection.locator('.channel-feed-search')).toHaveCount(0)

  // Focus a visible button inside BotChannelConversation and press Cmd/Ctrl+F -> opens channel search!
  const visibleChannelBtn = channelSection.locator('.bot-channel-header-avatar')
  await expect(visibleChannelBtn).toBeVisible()
  await visibleChannelBtn.focus()
  await page.keyboard.press(`${modKey}+f`)
  const channelSearchBar = channelSection.locator('.channel-feed-search input')
  await expect(channelSearchBar).toBeVisible()

  // Close search
  await channelSection.locator('.channel-feed-search button').click()
  await expect(channelSection.locator('.channel-feed-search')).toHaveCount(0)

  // Switch BotChannel to Board view so .channel-post-card[data-news-id] cards are rendered for delegated triage + PostDetail modal
  const boardTab = channelSection.locator('.channel-view-switch button', { hasText: /Board/i }).first()
  await boardTab.click()
  const firstBoardCard = channelSection.locator('.channel-post-card[data-news-id]').first()
  await expect(firstBoardCard).toBeVisible()

  // Focus #host-sibling-editor -> pressing j / k must NOT focus any board card in mainBotRoot
  await page.locator('#host-sibling-editor').focus()
  await page.keyboard.press('j')
  await page.keyboard.press('k')
  await expect(channelSection.locator('[data-kb-focused="true"]')).toHaveCount(0)

  // Focus inside channelSection .channel-feed -> pressing j / k navigates board cards via ensureGlobalChannelKeyboardTriage!
  await channelSection.evaluate((sec) => {
    const feed = sec.querySelector('.channel-feed')
    if (feed && !feed.hasAttribute('tabindex')) feed.setAttribute('tabindex', '-1')
    feed?.focus()
  })
  await page.keyboard.press('j')
  await expect(channelSection.locator('[data-kb-focused="true"]')).toHaveCount(1)
  const firstFocusedId = await channelSection.locator('[data-kb-focused="true"]').getAttribute('data-news-id')
  await page.keyboard.press('j')
  const secondFocusedId = await channelSection.locator('[data-kb-focused="true"]').getAttribute('data-news-id')
  assert.notEqual(secondFocusedId, firstFocusedId, 'Pressing j inside embedded channel feed must advance card focus')
  await page.keyboard.press('k')
  assert.equal(
    await channelSection.locator('[data-kb-focused="true"]').getAttribute('data-news-id'),
    firstFocusedId,
    'Pressing k inside embedded channel feed must move card focus back',
  )

  // Open BotChannelPostDetailModal on the first card
  await firstBoardCard.locator('.channel-post-open').first().click()
  const detailModal = mainBotRoot.locator('.channel-post-detail[aria-modal="true"]')
  await expect(detailModal).toBeVisible()

  // Focus #host-sibling-editor -> pressing Escape MUST NOT close BotChannelPostDetailModal!
  await page.evaluate(() => window.__r805.controls.clearHostKeyEvents())
  await page.locator('#host-sibling-editor').focus()
  await page.keyboard.press('Escape')
  await expect(detailModal).toBeVisible()
  const escEvents = await page.evaluate(() => window.__r805.controls.getHostKeyEvents())
  assert.ok(
    escEvents.some((e) => e.key === 'Escape' && e.defaultPrevented === false),
    'Escape inside #host-sibling-editor must not be swallowed by BotChannelPostDetailModal',
  )

  // Focus inside BotChannelPostDetailModal -> pressing Escape closes it cleanly!
  await detailModal.locator('button').first().focus()
  await page.keyboard.press('Escape')
  await expect(detailModal).toHaveCount(0)

  pass('R8-EMBED-03 (Part 2): useBotChannelFeed Cmd/Ctrl+F, delegated channel triage J/K, and BotChannelPostDetailModal Escape scoped cleanly')

  // -------------------------------------------------------------------------
  // CHECK 2C: LibraryView Cmd/Ctrl+\ Isolation + `visible: false` Suppression
  // -------------------------------------------------------------------------
  await page.evaluate(() => {
    window.__r805.controls.setShowHookBench(false)
  })
  await page.evaluate(async () => {
    await window.__r805.readyHandle.navigate('view.select', { id: 'library' })
  })
  const libView = mainBotRoot.locator('.library-view')
  await expect(libView).toBeVisible()

  const initialLibCollapsed = await libView.evaluate((el) => el.classList.contains('is-sidebar-collapsed'))

  // Sibling focus -> Cmd/Ctrl+\ must NOT toggle LibraryView sidebar
  await page.locator('#host-sibling-editor').focus()
  await page.keyboard.press(`${modKey}+\\`)
  assert.equal(
    await libView.evaluate((el) => el.classList.contains('is-sidebar-collapsed')),
    initialLibCollapsed,
    'Cmd/Ctrl+\\ inside #host-sibling-editor must NOT toggle LibraryView sidebar',
  )

  // Embedded focus inside LibraryView -> Cmd/Ctrl+\ toggles sidebar (even with #host-sibling-modal open!)
  const visibleLibFocus = libView.locator('input:visible, button:visible').first()
  await expect(visibleLibFocus).toBeVisible()
  await visibleLibFocus.focus()
  await page.keyboard.press(`${modKey}+\\`)
  const afterLibToggle = !initialLibCollapsed
  assert.equal(
    await libView.evaluate((el) => el.classList.contains('is-sidebar-collapsed')),
    afterLibToggle,
    'Cmd/Ctrl+\\ inside .library-view must toggle LibraryView sidebar',
  )

  // Toggle host `visible: false` -> shortcuts must be suppressed BOTH when focused inside and outside!
  await page.evaluate(() => {
    window.__r805.controls.setShowHookBench(true)
    window.__r805.controls.setVisible(false)
  })
  assert.equal(await mainBotRoot.getAttribute('data-host-visible'), 'false')

  await page.keyboard.press(`${modKey}+\\`)
  await page.keyboard.press('j')
  assert.equal(
    await libView.evaluate((el) => el.classList.contains('is-sidebar-collapsed')),
    afterLibToggle,
    'LibraryView Cmd/Ctrl+\\ must be suppressed when host.visible === false',
  )
  await expect(page.locator('#hooked-triage-root [data-kb-focused="true"]')).toHaveCount(0)

  await page.locator('#hooked-triage-feed').focus()
  await page.keyboard.press('j')
  await expect(page.locator('#hooked-triage-root [data-kb-focused="true"]')).toHaveCount(0)

  await page.evaluate(() => window.__r805.controls.setVisible(true))
  pass('R8-EMBED-03 (Part 3): LibraryView Cmd/Ctrl+\\ scoping and host.visible === false suppression verified')

  // -------------------------------------------------------------------------
  // CHECK 3: Cross-Instance `AexusBotRoot` Hygiene & StrictMode Lifecycle (R8-EMBED-04)
  // -------------------------------------------------------------------------
  await page.evaluate(() => {
    window.__r805.controls.setShowHookBench(false)
    window.__r805.controls.registerUnretainedInstance1Listener()
  })

  const statsWhileRoot1Mounted = await page.evaluate(() => window.__r805.controls.getTransportStats())
  assert.ok(statsWhileRoot1Mounted.t1Listeners > 0, 'Expected active onEvent listeners on transport-1 while root1 mounted')

  // Genuinely unmount AexusBotRoot #1 and wait >30ms past macrotask timers
  await page.evaluate(() => window.__r805.controls.setActiveInstance('none'))
  await page.waitForTimeout(40)

  const statsAfterRoot1Unmount = await page.evaluate(() => window.__r805.controls.getTransportStats())
  assert.equal(statsAfterRoot1Unmount.t1Listeners, 0, 'Unmounting AexusBotRoot #1 must detach 100% of transport-1 listeners')
  assert.equal(statsAfterRoot1Unmount.windowAgentsRestored, true, 'window.agents must restore after root1 unmount')
  assert.equal(statsAfterRoot1Unmount.aexusEmbedded, null, 'data-aexus-embedded must clear after root1 unmount')

  // Mount fresh AexusBotRoot #2 with mockTransport2 -> verify 0 stale instance #1 listeners leak onto transport-2!
  await page.evaluate(() => window.__r805.controls.setActiveInstance('root2'))
  await expect(mainBotRoot).toBeVisible()

  await page.evaluate(() => {
    window.__r805.controls.emitOnT2('r805:probe', { from: 'transport-2' })
  })
  const statsOnRoot2 = await page.evaluate(() => ({
    ...window.__r805.controls.getTransportStats(),
    probeHits: window.__r805.leakedInstance1ProbeHits,
  }))
  assert.equal(statsOnRoot2.t1Listeners, 0)
  assert.ok(statsOnRoot2.t2Listeners > 0, 'AexusBotRoot #2 must attach its own listeners to transport-2')
  assert.equal(statsOnRoot2.t2HasInstance1Probe, false, 'Instance #1 listener must NEVER be copied onto transport-2')
  assert.equal(statsOnRoot2.probeHits, 0, 'Instance #1 listener must receive 0 events emitted on transport-2')

  // Unmount AexusBotRoot #2 -> mount AexusBotRoot #3 under <React.StrictMode> -> verify attach & clean final unmount
  await page.evaluate(() => window.__r805.controls.setActiveInstance('none'))
  assert.equal(
    (await page.evaluate(() => window.__r805.controls.getTransportStats())).t2Listeners,
    0,
    'Unmounting AexusBotRoot #2 must detach 100% of transport-2 listeners',
  )

  await page.evaluate(() => window.__r805.controls.setActiveInstance('root3-strict'))
  await expect(mainBotRoot).toBeVisible()
  await page.evaluate(() => {
    window.__r805.controls.emitOnT3('r805:probe', { from: 'transport-3' })
  })
  const statsOnRoot3Strict = await page.evaluate(() => ({
    ...window.__r805.controls.getTransportStats(),
    probeHits: window.__r805.leakedInstance1ProbeHits,
    hasHandle: Boolean(window.__r805.controls.getBotRef()),
  }))
  assert.ok(statsOnRoot3Strict.t3Listeners > 0, 'StrictMode AexusBotRoot #3 must re-attach listeners on transport-3')
  assert.equal(statsOnRoot3Strict.t3HasInstance1Probe, false)
  assert.equal(statsOnRoot3Strict.probeHits, 0)
  assert.equal(statsOnRoot3Strict.hasHandle, true)
  assert.equal(statsOnRoot3Strict.aexusEmbedded, 'true')

  // Final unmount of StrictMode AexusBotRoot #3 -> 0 leaked listeners anywhere
  await page.evaluate(() => window.__r805.controls.setActiveInstance('none'))
  const finalStats = await page.evaluate(() => window.__r805.controls.getTransportStats())
  assert.equal(finalStats.t1Listeners, 0)
  assert.equal(finalStats.t2Listeners, 0)
  assert.equal(finalStats.t3Listeners, 0, 'Final unmount of StrictMode AexusBotRoot #3 must leave 0 leaked listeners')
  assert.equal(finalStats.windowAgentsRestored, true)
  assert.equal(finalStats.aexusEmbedded, null)

  assert.deepEqual(pageErrors, [], `Expected 0 uncaught page errors, got: ${JSON.stringify(pageErrors)}`)
  pass('R8-EMBED-04: Zero cross-instance onEvent handler leaks across unmount/remount + clean StrictMode lifecycle verified')

  console.log(`\nALL ${passed.length} SEAT-R8-05 CHECKS PASSED`)
} finally {
  await browser?.close().catch(() => {})
  await f?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
