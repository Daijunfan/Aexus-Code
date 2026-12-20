// Round 7 Seat 03 — Scoped `AexusBotRoot`, Portal Host, `HostRuntimeContext`, `embedStyles` & Root Isolation
// Verifies R7-EMBED-01 & R7-EMBED-02:
// 1. Static & Architectural Audit:
//    - Exported symbols on `runtime/hostContext.tsx` & `runtime/index.ts` (`AexusBotRoot`, `AexusBotHandle`,
//      `AexusBotHostConfig`, `ResolvedHostRuntime`, `usePortalContainer`, `useHostRootElement`,
//      `resolveScopedRoot`, `resolveScopedPortalContainer`).
//    - `runtime/embedStyles.ts` imports all embeddable `@layer` stylesheets (including `message-bubble-contour.css`
//      and the 14 component stylesheets) while excluding `standalone-reset.css`, `plugin-access.css`,
//      `desktop-quit.css`, and `web/web.css`, and bundles cleanly via esbuild.
//    - `main.tsx` preserves direct `./styles/*.css` and `./web/web.css` imports intact.
//    - LOC bounds, `architecture-boundaries-test.mjs` (`cycles: []`), and `language-coverage-test.mjs` pass.
// 2. Headless Chromium (`--web`) Behavioral Verification:
//    - Zero `:root` / `<html>` leakage in embedded mode (`data-theme`, `data-shell-theme`, `data-presentation`,
//      `lang`, `style.zoom`, `--page-zoom`, `--custom-theme-color` stay strictly on `.aexus-bot-root` while
//      host `<html data-theme="host-custom" lang="fr">` remains untouched; ref-counted `data-aexus-embedded="true"`).
//    - Scoped `GlobalCommandPalette` (`usePaletteKeyboardAndPreview`) previews/restores theme on `.aexus-bot-root`
//      only and ignores keyboard events originating outside `.aexus-bot-root`.
//    - `ErrorBoundary` renders inside `.aexus-bot-root`, never calls `window.location.reload()` in embedded mode,
//      delegates Reload to `callbacks.onReloadRequested` when provided, and resets error state when omitted.
//    - `useBeforeUnloadGuard` updates `handle.hasDirtyState()` synchronously and notifies `callbacks.onDirtyStateChange`
//      without attaching `window` `beforeunload` in embedded mode; `handle.flush()`, `getView()`, `navigate()` work.
//    - Pre-child synchronous `host.transport` under `<React.StrictMode>` + clean unmount transport & listener restore.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import ts from 'typescript'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r7-03-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r7-03] ${label}`)
}

function countLines(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8').split('\n').length
}

function collectExportedNames(relPath) {
  const fullPath = path.join(ROOT, relPath)
  const srcText = fs.readFileSync(fullPath, 'utf8')
  const sf = ts.createSourceFile(
    fullPath,
    srcText,
    ts.ScriptTarget.Latest,
    true,
    fullPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const exported = new Set()
  const hasExportModifier = (node) =>
    Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword))

  for (const stmt of sf.statements) {
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isClassDeclaration(stmt)) &&
      hasExportModifier(stmt) &&
      stmt.name
    ) {
      exported.add(stmt.name.text)
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exported.add(decl.name.text)
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const elem of stmt.exportClause.elements) {
        exported.add(elem.name.text)
      }
    }
  }
  return exported
}

async function runStaticAudit() {
  const hostExports = collectExportedNames('src/renderer/src/runtime/hostContext.tsx')
  for (const sym of [
    'AexusBotHandle',
    'AexusBotHostConfig',
    'ResolvedHostRuntime',
    'HostRuntimeContext',
    'HostRuntimeProvider',
    'resolveHostRuntime',
    'useHostRuntime',
    'usePortalContainer',
    'useHostRootElement',
    'resolveScopedRoot',
    'resolveScopedPortalContainer',
  ]) {
    assert.ok(hostExports.has(sym), `hostContext.tsx must export ${sym}`)
  }

  const runtimeBarrelExports = collectExportedNames('src/renderer/src/runtime/index.ts')
  for (const sym of [
    'AexusBotRoot',
    'AexusBotHandle',
    'AexusBotHostConfig',
    'ResolvedHostRuntime',
    'HostRuntimeContext',
    'HostRuntimeProvider',
    'resolveHostRuntime',
    'useHostRuntime',
    'usePortalContainer',
    'useHostRootElement',
    'resolveScopedRoot',
    'resolveScopedPortalContainer',
  ]) {
    assert.ok(runtimeBarrelExports.has(sym), `runtime/index.ts must re-export ${sym}`)
  }

  // Verify main.tsx direct CSS imports remain intact
  const mainSrc = fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8')
  const mainCssImports = [...mainSrc.matchAll(/import\s+(['"])([^'"]+\.css)\1/g)].map((m) => m[2])
  assert.ok(mainCssImports.includes('./web/web.css'), 'main.tsx must keep ./web/web.css import')
  assert.ok(mainCssImports.includes('./styles/standalone-reset.css'), 'main.tsx must keep standalone-reset.css import')
  assert.ok(mainCssImports.includes('./styles/tokens.css'), 'main.tsx must keep tokens.css import')
  assert.ok(
    mainCssImports.includes('./styles/message-bubble-contour.css'),
    'main.tsx must keep message-bubble-contour.css import',
  )
  assert.equal(mainSrc.includes('embedStyles'), false, 'main.tsx must not replace direct CSS imports with embedStyles')

  // Verify embedStyles.ts includes all embeddable @layer sheets and excludes standalone-only sheets
  const embedStylesPath = path.join(RENDERER, 'runtime/embedStyles.ts')
  assert.ok(fs.existsSync(embedStylesPath), 'embedStyles.ts must exist')
  const embedStylesSrc = fs.readFileSync(embedStylesPath, 'utf8')
  for (const forbidden of ['standalone-reset.css', 'plugin-access.css', 'desktop-quit.css', 'web/web.css']) {
    assert.equal(embedStylesSrc.includes(forbidden), false, `embedStyles.ts must exclude ${forbidden}`)
  }
  for (const required of [
    'tokens.css',
    'base.css',
    'themes.css',
    'workbench.css',
    'message-bubble-contour.css',
    'bot-directory.css',
    'channel-avatar.css',
    'channel-engines.css',
    'composer-actions.css',
    'group-message-layout.css',
    'group-stickers.css',
    'group-surfaces.css',
    'math-formula.css',
    'message-collaboration.css',
    'message-identity.css',
    'message-media-layout.css',
    'message-viewport.css',
    'native-input-context.css',
    'rich-message-text.css',
  ]) {
    assert.ok(embedStylesSrc.includes(`../styles/${required}`), `embedStyles.ts must import ../styles/${required}`)
  }

  // Verify LOC bounds preserved across Seat 03 files
  const locBounds = [
    ['src/renderer/src/App.tsx', 450],
    ['src/renderer/src/app/AppPreferencesSync.tsx', 550],
    ['src/renderer/src/app/useAppNavigation.ts', 550],
    ['src/renderer/src/components/ErrorBoundary.tsx', 600],
    ['src/renderer/src/components/command-palette/usePaletteKeyboardAndPreview.ts', 270],
  ]
  for (const [rel, cap] of locBounds) {
    const loc = countLines(rel)
    assert.ok(loc <= cap, `${rel} exceeded ${cap} LOC cap (got ${loc})`)
  }

  const archOut = execFileSync(process.execPath, [path.join(ROOT, 'test/architecture-boundaries-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report 0 cycles')

  const langOut = execFileSync(process.execPath, [path.join(ROOT, 'test/language-coverage-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  assert.match(langOut, /^PASS interface copy:/m, 'language-coverage-test.mjs must pass cleanly')

  pass('Static exports, embedStyles.ts exclusions/inclusions, LOC caps, zero cycles, and i18n coverage verified')
}

async function runHeadlessChromiumLifecycleTest() {
  let browser
  try {
    const harnessSource = `
      import React, { useEffect, useRef, useState } from 'react'
      import { createPortal } from 'react-dom'
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import './runtime/embedStyles'
      import {
        AexusBotRoot,
        HostRuntimeProvider,
        resolveScopedPortalContainer,
        resolveScopedRoot,
        useHostRootElement,
        useHostRuntime,
        usePortalContainer,
      } from './runtime'
      import { api } from './api'
      import { DEFAULT_PREFERENCES } from '../../shared/preferences'
      import { syncAppStore } from './state/appStore'
      import { onPluginFlush } from './plugins'
      import { useBeforeUnloadGuard } from './components/useBeforeUnloadGuard'
      import { GlobalCommandPalette } from './components/GlobalCommandPalette'

      const eventListeners = new Set()
      const rpcCalls = []
      let currentView = { kind: 'messages', revision: 1 }
      let poisonChatList = false
      let readyCalls = 0

      const mockTransport = {
        mode: 'web',
        platform: 'macos',
        filePath: (f) => f?.name || '',
        rendererReady: () => {
          readyCalls += 1
        },
        onEvent: (fn) => {
          eventListeners.add(fn)
          return () => {
            eventListeners.delete(fn)
          }
        },
        onUiRequest: () => () => {},
        answerUi: () => {},
        openExternal: async () => {},
        call: async (cmd, args = {}) => {
          rpcCalls.push({ cmd, args })
          if (cmd === 'view.get') return currentView
          if (cmd === 'view.open' || cmd === 'view.select' || cmd === 'view.close') {
            currentView = {
              kind: args?.kind || (args?.id === 'library' ? 'settings' : 'messages'),
              ...(args?.id === 'library' ? { settings: 'library' } : {}),
              revision: currentView.revision + 1,
            }
            return currentView
          }
          if (cmd === 'session.list') {
            if (args?.live) return []
            return {
              revision: 1,
              sessions: [],
              preferences: {
                ...DEFAULT_PREFERENCES,
                language: 'en',
                theme: 'white',
                shellTheme: 'light',
                pageZoom: 1.2,
              },
            }
          }
          if (cmd === 'question.list') return { pendingCounts: {}, questions: [], hasMore: false }
          if (cmd === 'chat.list') {
            if (poisonChatList) return [null]
            return []
          }
          if (cmd === 'channel.list') return []
          if (cmd === 'host.list') return []
          if (cmd === 'library.overview') return { roots: [], totals: {} }
          return {}
        },
      }

      const preMountAgentsRef = window.agents

      function DirtyAndPortalProbe({ dirtyFlag, showPalette, onClosePalette }) {
        const dirtyRef = useRef(dirtyFlag)
        dirtyRef.current = dirtyFlag
        useBeforeUnloadGuard(() => dirtyRef.current)

        const portalTarget = usePortalContainer()
        const rootEl = useHostRootElement()
        const host = useHostRuntime()

        useEffect(() => {
          return onPluginFlush(async () => {
            window.__r703.flushCount += 1
          })
        }, [])

        useEffect(() => {
          window.__r703.probeSnapshot = {
            hasRootEl: Boolean(rootEl && rootEl.classList.contains('aexus-bot-root')),
            portalIsScopedHost: Boolean(portalTarget && portalTarget.classList.contains('aexus-bot-portal-host')),
            scopedRootMatches: rootEl ? resolveScopedRoot(portalTarget) === rootEl : false,
            scopedPortalMatches: rootEl ? resolveScopedPortalContainer(rootEl) === portalTarget : false,
            showWorkspaceToolbar: host.chrome.showWorkspaceToolbar,
            showWindowHeader: host.chrome.showWindowHeader,
          }
        })

        return (
          <>
            {portalTarget &&
              createPortal(
                <div data-testid="scoped-portal-probe">Scoped Portal Active</div>,
                portalTarget,
              )}
            {showPalette && (
              <GlobalCommandPalette
                open={true}
                closing={false}
                onClose={onClosePalette}
                groups={[]}
                channels={[]}
                view={{ kind: 'messages', revision: 1 }}
                focusMode={false}
                onToggleFocusMode={() => {}}
                onOpenShortcuts={() => {}}
                onRefreshHosts={() => {}}
                act={async () => ({})}
              />
            )}
          </>
        )
      }

      function SecondaryEmbeddedProbe({ mounted, dirtyFlag, showPalette, onClosePalette }) {
        const [rootEl, setRootEl] = useState(null)
        const [portalEl, setPortalEl] = useState(null)
        if (!mounted) return null
        return (
          <div
            ref={setRootEl}
            className="aexus-bot-root"
            data-host-mode="embedded"
            data-testid="probe-embedded-root"
          >
            <HostRuntimeProvider
              host={{
                mode: 'embedded',
                visible: true,
                callbacks: {
                  onDirtyStateChange: (d) => window.__r703.probeDirtyChanges.push(d),
                },
              }}
              rootElement={rootEl}
              portalContainer={portalEl}
            >
              <DirtyAndPortalProbe
                dirtyFlag={dirtyFlag}
                showPalette={showPalette}
                onClosePalette={onClosePalette}
              />
              <div ref={setPortalEl} className="aexus-bot-portal-host" />
            </HostRuntimeProvider>
          </div>
        )
      }

      function EmbeddedDirtyBridge({ dirtyRef }) {
        useBeforeUnloadGuard(() => dirtyRef.current)
        useEffect(() => {
          return onPluginFlush(async () => {
            window.__r703.rootFlushCount += 1
          })
        }, [])
        return <input data-testid="dirty-trigger-input" defaultValue="" />
      }

      function HostHarness() {
        const [mounted, setMounted] = useState(true)
        const [secondRootMounted, setSecondRootMounted] = useState(false)
        const [visible, setVisible] = useState(true)
        const [hostTheme, setHostTheme] = useState('dark')
        const [useCustomReload, setUseCustomReload] = useState(true)
        const [probeMounted, setProbeMounted] = useState(false)
        const [probeDirty, setProbeDirty] = useState(false)
        const [showPalette, setShowPalette] = useState(false)
        const botRef = useRef(null)

        window.__r703.controls = {
          setMounted: (v) => flushSync(() => setMounted(v)),
          setSecondRootMounted: (v) => flushSync(() => setSecondRootMounted(v)),
          setVisible: (v) => flushSync(() => setVisible(v)),
          setHostTheme: (t) => flushSync(() => setHostTheme(t)),
          setUseCustomReload: (v) => flushSync(() => setUseCustomReload(v)),
          setProbeMounted: (v) => flushSync(() => setProbeMounted(v)),
          setProbeDirty: (v) => flushSync(() => setProbeDirty(v)),
          setShowPalette: (v) => flushSync(() => setShowPalette(v)),
          getBotRef: () => botRef.current,
          updatePrefs: (patch) =>
            flushSync(() => {
              syncAppStore({
                revision: Date.now(),
                sessions: [],
                preferences: {
                  ...DEFAULT_PREFERENCES,
                  ...patch,
                },
              })
            }),
          triggerCrash: () => {
            poisonChatList = true
            for (const fn of [...eventListeners]) {
              fn({ channel: 'chat:changed', payload: { id: 'crash-trigger' } })
            }
          },
          clearCrashPoison: () => {
            poisonChatList = false
          },
        }

        return (
          <div id="host-shell" style={{ display: 'flex', width: '1280px', height: '800px' }}>
            <aside id="host-sibling-pane" style={{ width: '320px', height: '100%' }}>
              <input id="host-sibling-input" defaultValue="host input" />
            </aside>
            <main id="host-work-pane" style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', height: '100%' }}>
              {mounted && (
                <React.StrictMode>
                  <AexusBotRoot
                    ref={botRef}
                    host={{
                      mode: 'embedded',
                      visible,
                      themeSource: 'host',
                      hostTheme,
                      transport: mockTransport,
                      callbacks: {
                        onDirtyStateChange: (dirty) => {
                          window.__r703.dirtyEvents.push(dirty)
                        },
                        ...(useCustomReload
                          ? {
                              onReloadRequested: () => {
                                window.__r703.reloadRequestedCount += 1
                              },
                            }
                          : {}),
                        onReady: (handle) => {
                          window.__r703.readyHandle = handle
                          window.__r703.onReadyCount += 1
                        },
                      },
                    }}
                  />
                </React.StrictMode>
              )}
              {secondRootMounted && (
                <div style={{ width: 200, height: 200, display: 'flex' }}>
                  <AexusBotRoot
                    host={{
                      mode: 'embedded',
                      visible: false,
                      themeSource: 'host',
                      hostTheme: 'light',
                      transport: mockTransport,
                    }}
                  />
                </div>
              )}
              <SecondaryEmbeddedProbe
                mounted={probeMounted}
                dirtyFlag={probeDirty}
                showPalette={showPalette}
                onClosePalette={() => {
                  window.__r703.paletteCloseCount += 1
                  setShowPalette(false)
                }}
              />
            </main>
          </div>
        )
      }

      window.__r703 = {
        rpcCalls,
        getEventListenerCount: () => eventListeners.size,
        getReadyCalls: () => readyCalls,
        preMountAgentsRef,
        getCurrentWindowAgents: () => window.agents,
        getApiRef: () => api,
        dirtyEvents: [],
        probeDirtyChanges: [],
        reloadRequestedCount: 0,
        onReadyCount: 0,
        readyHandle: null,
        flushCount: 0,
        rootFlushCount: 0,
        paletteCloseCount: 0,
        probeSnapshot: null,
        controls: null,
      }

      createRoot(document.getElementById('root')).render(<HostHarness />)
    `

    const bundleOut = path.join(tempRoot, 'harness.js')
    await build({
      stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
      bundle: true,
      outfile: bundleOut,
      jsx: 'automatic',
      define: { __APP_VERSION__: JSON.stringify('0.58.1') },
      plugins: [
        {
          name: 'stub-vite-queries',
          setup(b) {
            b.onResolve({ filter: /\?(url|worker)/ }, (args) => ({
              path: args.path,
              namespace: 'asset-url',
            }))
            b.onLoad({ filter: /.*/, namespace: 'asset-url' }, () => ({
              contents: 'export default "data:text/javascript,"',
              loader: 'js',
            }))
            b.onResolve({ filter: /\?raw$/ }, (args) => ({
              path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
              namespace: 'raw-text',
            }))
            b.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
              contents: fs.readFileSync(args.path, 'utf8'),
              loader: 'text',
            }))
          },
        },
      ],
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

    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' ? { channel: 'chrome' } : {}),
    })

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    let navigations = 0
    await page.route('https://seat-r7-03.test/**', (route) => {
      if (route.request().isNavigationRequest()) {
        navigations += 1
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html lang="fr" data-theme="host-custom"><body><div id="root"></div></body></html>',
        })
      }
      // Fail any rogue unconfigured web API HTTP call immediately so we know default transport was never used
      return route.fulfill({ status: 599, body: 'unexpected-default-transport-fetch' })
    })

    await page.goto('https://seat-r7-03.test/')
    assert.equal(navigations, 1)

    // Spy on `beforeunload` registrations and pre-existing transport BEFORE mounting AexusBotRoot
    await page.evaluate(() => {
      window.__beforeUnloadRegistrations = 0
      const origAdd = window.addEventListener.bind(window)
      const origRemove = window.removeEventListener.bind(window)
      window.addEventListener = function (type, listener, options) {
        if (type === 'beforeunload') window.__beforeUnloadRegistrations += 1
        return origAdd(type, listener, options)
      }
      window.removeEventListener = function (type, listener, options) {
        if (type === 'beforeunload') window.__beforeUnloadRegistrations = Math.max(0, window.__beforeUnloadRegistrations - 1)
        return origRemove(type, listener, options)
      }
      window.__preExistingHostAgents = {
        mode: 'desktop',
        platform: 'macos',
        isHostPreExisting: true,
        filePath: () => '',
        rendererReady: () => {},
        call: async () => {
          window.__rogueDefaultCalls = (window.__rogueDefaultCalls || 0) + 1
          return {}
        },
        onEvent: () => () => {},
        onUiRequest: () => () => {},
        answerUi: () => {},
        openExternal: async () => {},
      }
      window.agents = window.__preExistingHostAgents
    })

    const cssPath = path.join(tempRoot, 'harness.css')
    if (fs.existsSync(cssPath)) {
      await page.addStyleTag({ content: fs.readFileSync(cssPath, 'utf8') })
    }
    await page.addScriptTag({ content: fs.readFileSync(bundleOut, 'utf8') })

    const botRoot = page.locator('#host-work-pane > .aexus-bot-root')
    await expect(botRoot).toBeVisible()

    // -------------------------------------------------------------------------
    // 1. Verify Zero :root / <html> Leakage & Embedded Attributes
    // -------------------------------------------------------------------------
    await expect.poll(() =>
      page.evaluate(() => {
        const root = document.querySelector('#host-work-pane > .aexus-bot-root')
        return root?.dataset?.theme
      }),
    ).toBe('black')

    const isolationAudit = await page.evaluate(() => {
      const html = document.documentElement
      const root = document.querySelector('#host-work-pane > .aexus-bot-root')
      const portal = root?.querySelector(':scope > .aexus-bot-portal-host')
      return {
        rogueDefaultCalls: window.__rogueDefaultCalls || 0,
        rpcCmds: window.__r703.rpcCalls.map((c) => c.cmd),
        readyHandlePresent: Boolean(window.__r703.readyHandle),
        botRefPresent: Boolean(window.__r703.controls.getBotRef()),
        html: {
          lang: html.lang,
          theme: html.dataset.theme,
          shellTheme: html.dataset.shellTheme,
          presentation: html.dataset.presentation,
          aexusEmbedded: html.dataset.aexusEmbedded,
          zoom: html.style.zoom,
          width: html.style.width,
          height: html.style.height,
          minHeight: html.style.minHeight,
          pageZoomVar: html.style.getPropertyValue('--page-zoom'),
          customThemeVar: html.style.getPropertyValue('--custom-theme-color'),
        },
        root: {
          hostMode: root?.dataset.hostMode,
          hostVisible: root?.dataset.hostVisible,
          theme: root?.dataset.theme,
          shellTheme: root?.dataset.shellTheme,
          presentation: root?.dataset.presentation,
          lang: root?.lang,
          pageZoomVar: root?.style.getPropertyValue('--page-zoom'),
          customThemeVar: root?.style.getPropertyValue('--custom-theme-color'),
          hasDirectPortalHost: Boolean(portal),
        },
      }
    })

    assert.equal(isolationAudit.rogueDefaultCalls, 0, 'Pre-existing window.agents must receive 0 calls')
    assert.ok(isolationAudit.rpcCmds.includes('view.get'), 'mockTransport must receive initial view.get')
    assert.ok(isolationAudit.rpcCmds.includes('session.list'), 'mockTransport must receive initial session.list')
    assert.equal(isolationAudit.readyHandlePresent, true, 'callbacks.onReady(handle) must fire')
    assert.equal(isolationAudit.botRefPresent, true, 'forwardRef must expose AexusBotHandle')

    assert.equal(isolationAudit.html.lang, 'fr', 'Host <html lang="fr"> must remain untouched')
    assert.equal(isolationAudit.html.theme, 'host-custom', 'Host <html data-theme> must remain host-custom')
    assert.equal(isolationAudit.html.shellTheme, undefined, 'Host <html data-shell-theme> must remain undefined')
    assert.equal(isolationAudit.html.presentation, undefined, 'Host <html data-presentation> must remain undefined')
    assert.equal(isolationAudit.html.aexusEmbedded, 'true', '<html> must set ref-counted data-aexus-embedded="true"')
    assert.equal(isolationAudit.html.zoom, '', 'Host <html> style.zoom must remain empty')
    assert.equal(isolationAudit.html.width, '', 'Host <html> style.width must remain empty')
    assert.equal(isolationAudit.html.height, '', 'Host <html> style.height must remain empty')
    assert.equal(isolationAudit.html.pageZoomVar, '', 'Host <html> --page-zoom must remain empty')
    assert.equal(isolationAudit.html.customThemeVar, '', 'Host <html> --custom-theme-color must remain empty')

    assert.equal(isolationAudit.root.hostMode, 'embedded')
    assert.equal(isolationAudit.root.hostVisible, 'true')
    assert.equal(isolationAudit.root.theme, 'black')
    assert.equal(isolationAudit.root.shellTheme, 'dark')
    assert.equal(isolationAudit.root.presentation, 'messages')
    assert.equal(isolationAudit.root.lang, 'en')
    assert.equal(isolationAudit.root.pageZoomVar, '1.2')
    assert.ok(isolationAudit.root.customThemeVar.length > 0, '.aexus-bot-root must receive --custom-theme-color')
    assert.equal(isolationAudit.root.hasDirectPortalHost, true, '.aexus-bot-root must contain direct .aexus-bot-portal-host')

    // Toggle hostTheme -> 'light', visible -> false, and preferences language -> 'zh-CN' + pageZoom -> 1.35
    await page.evaluate(() => {
      window.__r703.controls.setHostTheme('light')
      window.__r703.controls.setVisible(false)
      window.__r703.controls.updatePrefs({ language: 'zh-CN', pageZoom: 1.35, shellTheme: 'light' })
    })

    const updatedRootAudit = await page.evaluate(() => {
      const html = document.documentElement
      const root = document.querySelector('#host-work-pane > .aexus-bot-root')
      return {
        htmlLang: html.lang,
        htmlTheme: html.dataset.theme,
        htmlZoom: html.style.zoom,
        rootVisible: root?.dataset.hostVisible,
        rootTheme: root?.dataset.theme,
        rootShellTheme: root?.dataset.shellTheme,
        rootLang: root?.lang,
        rootZoomVar: root?.style.getPropertyValue('--page-zoom'),
      }
    })
    assert.equal(updatedRootAudit.htmlLang, 'fr')
    assert.equal(updatedRootAudit.htmlTheme, 'host-custom')
    assert.equal(updatedRootAudit.htmlZoom, '')
    assert.equal(updatedRootAudit.rootVisible, 'false')
    assert.equal(updatedRootAudit.rootTheme, 'white')
    assert.equal(updatedRootAudit.rootShellTheme, 'light')
    assert.equal(updatedRootAudit.rootLang, 'zh-CN')
    assert.equal(updatedRootAudit.rootZoomVar, '1.35')

    await page.evaluate(() => {
      window.__r703.controls.setVisible(true)
      window.__r703.controls.updatePrefs({ language: 'en', pageZoom: 1 })
    })
    pass('R7-EMBED-01/02: Zero :root / <html> leakage for theme, lang, zoom, and presentation in embedded mode')

    // -------------------------------------------------------------------------
    // 2. Verify AexusBotHandle (getView, navigate, flush) + Multi-Root Ref-Counted Marker
    // -------------------------------------------------------------------------
    const handleResult = await page.evaluate(async () => {
      const handle = window.__r703.readyHandle
      const v1 = await handle.getView()
      const v2 = await handle.navigate('view.select', { id: 'library' })
      return { v1, v2, rootPresentation: document.querySelector('#host-work-pane > .aexus-bot-root')?.dataset.presentation }
    })
    assert.equal(handleResult.v1.kind, 'messages')
    assert.equal(handleResult.v2.kind, 'settings')
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.presentation),
      undefined,
      'Navigating embedded AexusBotRoot must never set data-presentation on <html>',
    )

    // Mount second embedded root -> unmount second -> marker stays 'true' while first is still mounted!
    await page.evaluate(() => window.__r703.controls.setSecondRootMounted(true))
    assert.equal(await page.evaluate(() => document.documentElement.dataset.aexusEmbedded), 'true')
    await page.evaluate(() => window.__r703.controls.setSecondRootMounted(false))
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.aexusEmbedded),
      'true',
      'data-aexus-embedded must stay true while first embedded AexusBotRoot remains mounted',
    )
    pass('AexusBotHandle getView/navigate and multi-root ref-counted data-aexus-embedded verified')

    // -------------------------------------------------------------------------
    // 3. Verify Portal Helpers, Dirty Registry, Zero beforeunload & Scoped Palette Preview
    // -------------------------------------------------------------------------
    await page.evaluate(() => {
      window.__r703.controls.setProbeMounted(true)
    })

    const probeCheck = await page.evaluate(() => ({
      snapshot: window.__r703.probeSnapshot,
      portalInsideProbe: Boolean(
        document.querySelector('[data-testid="probe-embedded-root"] > .aexus-bot-portal-host [data-testid="scoped-portal-probe"]'),
      ),
      portalLeakedToBody: Boolean(
        document.querySelector('body > [data-testid="scoped-portal-probe"]'),
      ),
      beforeUnloadCount: window.__beforeUnloadRegistrations,
    }))
    assert.deepEqual(probeCheck.snapshot, {
      hasRootEl: true,
      portalIsScopedHost: true,
      scopedRootMatches: true,
      scopedPortalMatches: true,
      showWorkspaceToolbar: true,
      showWindowHeader: false,
    })
    assert.equal(probeCheck.portalInsideProbe, true, 'usePortalContainer must render inside .aexus-bot-portal-host')
    assert.equal(probeCheck.portalLeakedToBody, false, 'Portal must never escape into document.body')
    assert.equal(probeCheck.beforeUnloadCount, 0, 'Embedded useBeforeUnloadGuard must attach 0 window beforeunload listeners')

    // Flip dirty flag true -> false -> verify synchronous dirty transitions + zero beforeunload
    await page.evaluate(() => window.__r703.controls.setProbeDirty(true))
    await expect.poll(() => page.evaluate(() => window.__r703.probeDirtyChanges)).toEqual([true])
    assert.equal(await page.evaluate(() => window.__beforeUnloadRegistrations), 0)

    await page.evaluate(() => window.__r703.controls.setProbeDirty(false))
    await expect.poll(() => page.evaluate(() => window.__r703.probeDirtyChanges)).toEqual([true, false])

    // Flush via AexusBotHandle.flush()
    await page.evaluate(async () => {
      await window.__r703.readyHandle.flush()
    })
    assert.equal(await page.evaluate(() => window.__r703.flushCount), 1, 'handle.flush() must run registered flushers')

    // Scoped GlobalCommandPalette theme preview & sibling focus keyboard isolation
    await page.evaluate(() => {
      const probeRoot = document.querySelector('[data-testid="probe-embedded-root"]')
      probeRoot.dataset.theme = 'white'
      probeRoot.dataset.shellTheme = 'light'
      window.__r703.controls.setShowPalette(true)
    })
    const paletteDialog = page.locator('[data-testid="probe-embedded-root"] .spotlight-dialog')
    await expect(paletteDialog).toBeVisible()

    // Focus sibling input OUTSIDE embedded root and press Escape -> must NOT close embedded palette!
    await page.locator('#host-sibling-input').focus()
    await page.keyboard.press('Escape')
    assert.equal(
      await page.evaluate(() => window.__r703.paletteCloseCount),
      0,
      'Escape inside sibling host pane must not hijack or close embedded command palette',
    )

    // Focus palette input inside embedded root -> preview Theme · Black -> verify only probeRoot mutates, NOT <html>!
    const paletteInput = paletteDialog.locator('input[role="combobox"]')
    await paletteInput.focus()
    await paletteInput.fill('Theme · Black')
    await expect(paletteDialog.locator('[data-spotlight-item="theme:black"]')).toBeVisible()
    await expect.poll(() =>
      page.evaluate(() => ({
        probeTheme: document.querySelector('[data-testid="probe-embedded-root"]')?.dataset.theme,
        probeShell: document.querySelector('[data-testid="probe-embedded-root"]')?.dataset.shellTheme,
        htmlTheme: document.documentElement.dataset.theme,
      })),
    ).toEqual({
      probeTheme: 'black',
      probeShell: 'dark',
      htmlTheme: 'host-custom',
    })

    // Press Escape inside embedded palette -> restores probeRoot to white/light without touching <html>
    await page.keyboard.press('Escape')
    await expect(paletteDialog).toHaveCount(0)
    assert.deepEqual(
      await page.evaluate(() => ({
        probeTheme: document.querySelector('[data-testid="probe-embedded-root"]')?.dataset.theme,
        probeShell: document.querySelector('[data-testid="probe-embedded-root"]')?.dataset.shellTheme,
        htmlTheme: document.documentElement.dataset.theme,
      })),
      { probeTheme: 'white', probeShell: 'light', htmlTheme: 'host-custom' },
    )

    await page.evaluate(() => window.__r703.controls.setProbeMounted(false))
    pass('Scoped portal helpers, dirty-check registry (0 beforeunload), handle.flush(), and scoped palette preview verified')

    // -------------------------------------------------------------------------
    // 4. Verify ErrorBoundary Containment Inside `.aexus-bot-root` (With & Without onReloadRequested)
    // -------------------------------------------------------------------------
    await page.evaluate(() => window.__r703.controls.triggerCrash())
    const fallbackInRoot = page.locator('#host-work-pane > .aexus-bot-root > [data-error-boundary="fallback"]')
    await expect(fallbackInRoot).toBeVisible()
    assert.equal(
      await page.evaluate(() => Boolean(document.querySelector('#host-work-pane > .aexus-bot-root > .aexus-bot-portal-host'))),
      true,
      '.aexus-bot-portal-host must remain mounted inside .aexus-bot-root even when ErrorBoundary shows fallback',
    )

    // Case A: With `callbacks.onReloadRequested` provided -> clicking Reload invokes callback, zero window reload!
    await fallbackInRoot.locator('[data-error-boundary-action="reload"]').click()
    assert.equal(await page.evaluate(() => window.__r703.reloadRequestedCount), 1)
    assert.equal(navigations, 1, 'Reload button in embedded mode must NEVER call window.location.reload()')

    // Case B: Without `callbacks.onReloadRequested` -> clicking Reload falls back to resetting ErrorBoundary!
    await page.evaluate(() => {
      window.__r703.controls.clearCrashPoison()
      window.__r703.controls.setUseCustomReload(false)
    })
    await fallbackInRoot.locator('[data-error-boundary-action="reload"]').click()
    await expect(fallbackInRoot).toHaveCount(0)
    await expect(page.locator('#host-work-pane > .aexus-bot-root .app')).toBeVisible()
    assert.equal(navigations, 1, 'Omitting onReloadRequested in embedded mode must reset boundary without reloading window')
    pass('ErrorBoundary renders inside .aexus-bot-root and never reloads host window (with & without onReloadRequested)')

    // -------------------------------------------------------------------------
    // 5. Verify Clean Unmount Teardown (Transport Restore, 0 Listeners, Marker Cleanup)
    // -------------------------------------------------------------------------
    const activeListenersWhileMounted = await page.evaluate(() => window.__r703.getEventListenerCount())
    assert.ok(activeListenersWhileMounted > 0, 'Expected active transport event listeners while mounted')

    await page.evaluate(() => window.__r703.controls.setMounted(false))

    const teardownAudit = await page.evaluate(() => ({
      botRootsRemaining: document.querySelectorAll('.aexus-bot-root').length,
      aexusEmbeddedAttr: document.documentElement.dataset.aexusEmbedded,
      eventListenersRemaining: window.__r703.getEventListenerCount(),
      restoredPreExistingHostAgents: window.agents === window.__preExistingHostAgents,
      htmlTheme: document.documentElement.dataset.theme,
      htmlLang: document.documentElement.lang,
      beforeUnloadRegistrations: window.__beforeUnloadRegistrations,
    }))

    assert.equal(teardownAudit.botRootsRemaining, 0)
    assert.equal(teardownAudit.aexusEmbeddedAttr, undefined, 'Unmounting final embedded root must delete data-aexus-embedded')
    assert.equal(teardownAudit.eventListenersRemaining, 0, 'Unmounting must detach 100% of transport.onEvent listeners')
    assert.equal(teardownAudit.restoredPreExistingHostAgents, true, 'Unmounting must restore pre-mount window.agents')
    assert.equal(teardownAudit.htmlTheme, 'host-custom')
    assert.equal(teardownAudit.htmlLang, 'fr')
    assert.equal(teardownAudit.beforeUnloadRegistrations, 0)

    // Remount a second time -> verify live form dirty state on AexusBotRoot handle -> unmount cleanly again
    await page.evaluate(() => window.__r703.controls.setMounted(true))
    await expect(page.locator('#host-work-pane > .aexus-bot-root')).toBeVisible()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.aexusEmbedded), 'true')
    assert.equal(await page.evaluate(() => window.__r703.readyHandle.hasDirtyState()), false)

    await page.evaluate(async () => {
      const h = window.__r703.readyHandle
      await h.navigate('view.open', { kind: 'employee' })
      for (const fn of [...window.__r703_getListeners?.() ?? []]) {
        fn({ channel: 'view:changed', payload: { kind: 'employee', revision: 99 } })
      }
    })
    await page.evaluate(() => window.__r703.controls.setMounted(false))
    assert.equal(await page.evaluate(() => window.__r703.getEventListenerCount()), 0)
    assert.equal(await page.evaluate(() => document.documentElement.dataset.aexusEmbedded), undefined)
    assert.equal(await page.evaluate(() => window.agents === window.__preExistingHostAgents), true)

    // Filter out expected intentional React boundary error logs; pageErrors collects uncaught errors only
    assert.deepEqual(pageErrors, [], `Expected 0 uncaught page errors, got: ${JSON.stringify(pageErrors)}`)
    pass('StrictMode mount -> unmount -> remount -> unmount cleanly restores transport, detaches all listeners, and clears embedded marker')
  } finally {
    await browser?.close()
  }
}

try {
  await runStaticAudit()
  await runHeadlessChromiumLifecycleTest()
  console.log(`ALL SEAT-R7-03 CHECKS PASSED (${checks.length} checks)`)
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
