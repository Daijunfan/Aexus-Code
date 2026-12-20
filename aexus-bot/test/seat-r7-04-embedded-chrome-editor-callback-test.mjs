// Round 7 Seat 04 — Embedded Workspace Toolbar, Scoped Shortcuts & onOpenFileInEditor Wiring
// Verifies R7-EMBED-03 & R7-EMBED-04 in isolated temporary AEXUS_BOT_HOME + headless Chromium (--web):
// 1. Static LOC budgets (FileWorkspace <= 500, HomeView <= 550, HomeWorkspaceRail <= 250),
//    zero module-level `let latestDeleted`, `language-coverage-test.mjs`, and 0 architecture cycles.
// 2. Embedded Workspace Toolbar (`HomeWorkspaceRail`): visible with `data-embedded-toolbar="true"` and
//    `data-traffic-lights="false"` when `showWindowHeader: false, showWorkspaceToolbar: true`; omitted
//    when both `showWindowHeader` and `showWorkspaceToolbar` are `false`.
// 3. Root-scoped DOM queries & keyboard shortcuts (`HomeView`, `useHomeNavigationHistory`, `LibraryFileInspector`):
//    sibling host `<input>` / buttons / decoy `.view-preferences-panel` outside `.aexus-bot-root` are never hijacked.
// 4. `host.callbacks.onOpenFileInEditor` wiring across `FileWorkspace` (header + portaled row menu),
//    `LibraryFileInspector`, `RichMessageText` (conditional `file://` transform + cache isolation), and
//    `MessageVisualCards`, with 100% standalone parity when `onOpenFileInEditor` is omitted, plus
//    per-instance `FileWorkspace` deletion-undo ref isolation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r7-04-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const passed = []
function pass(label) {
  passed.push(label)
  console.log(`PASS [seat-r7-04] ${label}`)
}

function countLoc(relPath) {
  const raw = fs.readFileSync(path.join(ROOT, relPath), 'utf8')
  const lines = raw.split(/\r?\n/)
  return raw.endsWith('\n') ? lines.length - 1 : lines.length
}

let browser
try {
  // =========================================================================
  // CHECK 1: LOC Budgets, Module State Hygiene, i18n Freeze & Zero Cycles
  // =========================================================================
  const locBudgets = [
    ['src/renderer/src/components/FileWorkspace.tsx', 500],
    ['src/renderer/src/components/HomeView.tsx', 550],
    ['src/renderer/src/components/home/HomeWorkspaceRail.tsx', 250],
    ['src/renderer/src/library/LibraryFileInspector.tsx', 550],
    ['src/renderer/src/chat/RichMessageText.tsx', 750],
    ['src/renderer/src/chat/MessageVisualCard.tsx', 750],
    ['src/renderer/src/components/home/useHomeNavigationHistory.ts', 750],
  ]
  for (const [rel, cap] of locBudgets) {
    const loc = countLoc(rel)
    assert.ok(loc <= cap, `${rel} must be <= ${cap} LOC (got ${loc})`)
  }

  const fileWsSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/FileWorkspace.tsx'), 'utf8')
  assert.doesNotMatch(
    fileWsSrc,
    /\blet\s+latestDeleted\b/,
    'FileWorkspace.tsx must not retain module-level mutable `let latestDeleted` state',
  )

  const langOut = execFileSync(process.execPath, [path.join(ROOT, 'test/language-coverage-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  assert.match(langOut, /^PASS interface copy:/m, 'language-coverage-test.mjs must pass with 0 missing zh-CN keys')

  const archOut = execFileSync(process.execPath, [path.join(ROOT, 'test/architecture-boundaries-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report cycles: []')
  pass('LOC budgets, zero module-level latestDeleted, i18n coverage, and zero architecture cycles verified')

  // =========================================================================
  // Build Isolated Headless Renderer Harness (--web)
  // =========================================================================
  const styles = [...fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
    .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER, file) : file))
    .join('\n')

  const harnessSource = `
    import React, { useMemo, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    import { DEFAULT_PREFERENCES } from '../../shared/preferences'
    import { setInterfaceLanguage } from './i18n'
    import { syncAppStore } from './state/appStore'
    import { sessionStore } from './state/sessionStore'
    import { AexusBotRoot, HostRuntimeProvider } from './runtime'
    import { FileWorkspace } from './components/FileWorkspace'
    import { LibraryFileInspector } from './library/LibraryFileInspector'
    import { RichMessageText, parseEditorFileHref } from './chat/RichMessageText'
    import { MessageVisualCards } from './chat/MessageVisualCard'
    import './styles/library-native.css'
    import './styles/library-modals.css'
    import './styles/workbench.css'
    import './styles/visual-cards.css'
    ${styles}

    setInterfaceLanguage('en')

    const SEED_EMP = {
      id: 'emp-r7-04',
      title: 'Embedded Engineer',
      role: 'Full-Stack Bot',
      managementRole: 'secretary',
      engine: 'codex',
      avatar: 'robot',
      color: 'ocean',
      cwd: '/tmp/r7-04',
      createdAt: 1700000001000,
    }
    const STORE_SNAPSHOT = {
      revision: 1,
      preferences: { ...DEFAULT_PREFERENCES, language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
      sessions: [SEED_EMP],
      lastEmployeeTemplate: SEED_EMP,
    }
    syncAppStore(STORE_SNAPSHOT)
    sessionStore.setSummaries([])

    const rpcLog = []
    const externalLog = []
    const editorCalls = []
    const restoreCalls = []
    let currentView = { kind: 'messages', revision: 1 }
    const eventListeners = new Set()

    const hostFiles = {
      'alpha.ts': { content: 'export const alpha = 1;\\n', hash: 'h-alpha' },
      'beta.ts': { content: 'export const beta = 2;\\n', hash: 'h-beta' },
    }

    const mockTransport = {
      mode: 'desktop',
      platform: 'macos',
      filePath: (f) => f?.name ?? '',
      rendererReady: () => {},
      openExternal: async (url) => { externalLog.push(url) },
      onUiRequest: () => () => {},
      answerUi: () => {},
      onEvent: (fn) => {
        eventListeners.add(fn)
        return () => eventListeners.delete(fn)
      },
      snapshot: async () => null,
      call: async (cmd, args = {}) => {
        rpcLog.push({ cmd, args })
        if (cmd === 'view.get') return currentView
        if (cmd === 'view.open') {
          currentView = { ...currentView, ...args }
          return currentView
        }
        if (cmd === 'view.select') {
          currentView = { kind: args.id || 'messages' }
          return currentView
        }
        if (cmd === 'view.close') {
          currentView = { kind: 'messages' }
          return currentView
        }
        if (cmd === 'session.list') {
          if (args.live) return []
          return STORE_SNAPSHOT
        }
        if (cmd === 'plugin.list') {
          return [{ id: 'plug-notes', name: 'Notes', version: '1.0.0', enabled: true }]
        }
        if (cmd === 'question.list') return { pendingCounts: {}, questions: [], hasMore: false }
        if (cmd === 'library.overview') return { roots: [], totals: {} }
        if (cmd.endsWith('.list') || cmd === 'chat.groups') return []
        if (cmd === 'bot.webview-status') return { nativeWebViewAvailable: false }
        if (cmd === 'host.files') {
          if (args.operation === 'list') {
            return {
              entries: [
                ...Object.entries(hostFiles).map(([p, rec]) => ({
                  name: p,
                  path: p,
                  directory: false,
                  symlink: false,
                  bytes: rec.content.length,
                  modifiedAt: 1700000000000,
                })),
                {
                  name: 'docs',
                  path: 'docs',
                  directory: true,
                  symlink: false,
                  bytes: 0,
                  modifiedAt: 1700000000000,
                },
              ],
            }
          }
          if (args.operation === 'read') {
            const rec = hostFiles[args.path]
            if (!rec) throw new Error('ENOENT: ' + args.path)
            return { path: args.path, content: rec.content, hash: rec.hash, bytes: rec.content.length, binary: false }
          }
          if (args.operation === 'write') {
            hostFiles[args.path] = { content: args.content, hash: 'h-saved' }
            return { saved: true }
          }
          if (args.operation === 'trash') {
            delete hostFiles[args.path]
            return { id: 'trash-' + args.path, path: args.path }
          }
          if (args.operation === 'restore') {
            restoreCalls.push(args)
            hostFiles['beta.ts'] = { content: 'export const beta = 2;\\n', hash: 'h-beta' }
            return { restored: true }
          }
        }
        if (cmd === 'assets.file') {
          return {
            path: args.path,
            content: '# Guide\\nHello embedded inspector.\\n',
            hash: 'asset-h1',
            bytes: 33,
            binary: false,
          }
        }
        return {}
      },
    }

    const SAMPLE_CARDS = [
      {
        id: 'vc-r7-04',
        kind: 'storage',
        title: 'Build Cache Cleanup',
        summary: 'Review build artifact path',
        blocks: [],
        approval: {
          requestId: 'req-r7-04',
          status: 'pending',
          targetPath: '/workspace/build/cache.bin',
          bytes: 2048,
          fileCount: 1,
        },
      },
    ]

    const SAMPLE_MD =
      'Open [Main](file:///workspace/src/main.ts#L42) or [Helper](file:///workspace/src/helper.ts:19) or [Docs](https://example.com/docs) or [Bad](javascript:alert(1))'

    function Harness() {
      const [chromeCfg, setChromeCfg] = useState({
        showWindowHeader: false,
        showWorkspaceToolbar: true,
        showTrafficLights: false,
        showGlobalSearch: false,
      })
      const [shortcutsCfg, setShortcutsCfg] = useState({
        captureCommandPalette: false,
        captureHistory: false,
        captureZoom: false,
        captureSettings: false,
      })
      const [editorEnabled, setEditorEnabled] = useState(true)
      const [wsInstanceKey, setWsInstanceKey] = useState('ws-instance-a')
      const [wsMounted, setWsMounted] = useState(true)
      const [siblingFakeBackClicks, setSiblingFakeBackClicks] = useState(0)

      const callbacks = useMemo(
        () =>
          editorEnabled
            ? {
                onOpenFileInEditor: (req) => {
                  editorCalls.push(req)
                },
              }
            : {},
        [editorEnabled],
      )

      const rootHost = useMemo(
        () => ({
          mode: 'embedded',
          visible: true,
          chrome: chromeCfg,
          shortcuts: shortcutsCfg,
          transport: mockTransport,
          callbacks,
        }),
        [chromeCfg, shortcutsCfg, callbacks],
      )

      window.__r704 = {
        parseEditorFileHref,
        getRpcLog: () => rpcLog.slice(),
        clearRpcLog: () => { rpcLog.length = 0 },
        getEditorCalls: () => editorCalls.slice(),
        clearEditorCalls: () => { editorCalls.length = 0 },
        getExternalLog: () => externalLog.slice(),
        clearExternalLog: () => { externalLog.length = 0 },
        getRestoreCalls: () => restoreCalls.slice(),
        getSiblingFakeBackClicks: () => siblingFakeBackClicks,
        setChromeSync: (next) => flushSync(() => setChromeCfg((prev) => ({ ...prev, ...next }))),
        setShortcutsSync: (next) => flushSync(() => setShortcutsCfg((prev) => ({ ...prev, ...next }))),
        setEditorEnabledSync: (v) => flushSync(() => setEditorEnabled(v)),
        setLangSync: (lang) => flushSync(() => setInterfaceLanguage(lang)),
        remountWorkspaceSync: (key, mounted = true) =>
          flushSync(() => {
            setWsMounted(mounted)
            if (key) setWsInstanceKey(key)
          }),
      }

      return (
        <div style={{ display: 'grid', gridTemplateColumns: '320px 1fr', height: '900px', width: '1280px' }}>
          <aside id="sibling-host-pane" style={{ padding: 12, borderRight: '1px solid #ccc' }}>
            <input id="sibling-host-input" placeholder="Host editor search..." />
            <button id="sibling-host-btn" type="button">Host Sibling Action</button>
            {/* Decoy .view-preferences-panel in sibling host view to verify scoped querySelector */}
            <div className="view-preferences-panel" data-settings-mode="library">
              <button
                id="sibling-fake-back"
                type="button"
                className="employee-back"
                onClick={() => setSiblingFakeBackClicks((n) => n + 1)}
              >
                Fake Host Back
              </button>
            </div>
          </aside>

          <main style={{ display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'auto' }}>
            <section id="embedded-app-pane" style={{ height: 340, display: 'flex', position: 'relative' }}>
              <AexusBotRoot host={rootHost} />
            </section>

            <section id="surfaces-pane" className="library-view" style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 12, padding: 8 }}>
              <div className="aexus-bot-root" data-host-mode="embedded" style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <HostRuntimeProvider host={rootHost}>
                  <div id="fw-surface" style={{ height: 240, display: 'flex' }}>
                    {wsMounted && (
                      <FileWorkspace
                        key={wsInstanceKey}
                        hostId="host-dev-1"
                        explorerWidth={200}
                      />
                    )}
                  </div>
                  <div id="inspector-surface" style={{ height: 200, display: 'flex' }}>
                    <LibraryFileInspector
                      target={{
                        assetRoot: 'asset-r7-04',
                        initialFolder: 'notes',
                        initialFile: 'notes/architecture.md',
                        initialFileName: 'architecture.md',
                        title: 'architecture.md',
                        folderName: 'notes',
                        readOnly: false,
                        remote: false,
                      }}
                      onBack={() => {}}
                    />
                  </div>
                  <div id="markdown-surface">
                    <RichMessageText text={SAMPLE_MD} stateKey="r7-04-md" />
                  </div>
                  <div id="visual-card-surface">
                    <MessageVisualCards cards={SAMPLE_CARDS} employee="emp-r7-04" messageId="msg-1" />
                  </div>
                </HostRuntimeProvider>
                <div className="aexus-bot-portal-host" id="surfaces-portal-host" />
              </div>
            </section>
          </main>
        </div>
      )
    }

    window.agents = mockTransport
    createRoot(document.getElementById('root')).render(<Harness />)
  `

  const outfile = path.join(tempRoot, 'harness.js')
  await build({
    stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile,
    jsx: 'automatic',
    define: { __APP_VERSION__: JSON.stringify('0.58.1') },
    plugins: [
      {
        name: 'vite-queries',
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
            namespace: 'vite-raw',
          }))
          b.onLoad({ filter: /.*/, namespace: 'vite-raw' }, (args) => ({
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
    ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.stack || err.message))

  await page.addInitScript(() => {
    window.agents = {
      mode: 'desktop',
      platform: 'macos',
      filePath: (f) => f?.name ?? '',
      rendererReady: () => {},
      openExternal: async () => {},
      onUiRequest: () => () => {},
      answerUi: () => {},
      onEvent: () => () => {},
      snapshot: async () => null,
      call: async () => ({}),
    }
  })

  await page.route('https://seat-r7-04.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
    }),
  )
  await page.goto('https://seat-r7-04.test/')
  const cssOut = outfile.replace(/\.js$/, '.css')
  if (fs.existsSync(cssOut)) {
    await page.addStyleTag({ content: fs.readFileSync(cssOut, 'utf8') })
  }
  await page.addScriptTag({ content: fs.readFileSync(outfile, 'utf8') })

  // =========================================================================
  // CHECK 2: Embedded Workspace Toolbar Visibility & Traffic-Light Suppression
  // =========================================================================
  const embeddedHeader = page.locator('#embedded-app-pane header.company-header')
  await expect(embeddedHeader).toBeVisible()
  await expect(embeddedHeader).toHaveAttribute('data-embedded-toolbar', 'true')

  const launcher = embeddedHeader.locator('.company-launcher')
  await expect(launcher).toHaveAttribute('data-traffic-lights', 'false')
  await expect(embeddedHeader.locator('.application-settings-trigger')).toBeVisible()
  await expect(embeddedHeader.locator('.application-library-trigger')).toBeVisible()
  await expect(embeddedHeader.locator('.header-history-back')).toBeVisible()
  await expect(embeddedHeader.locator('.header-history-forward')).toBeVisible()
  await expect(embeddedHeader.locator('.company-header-right')).toBeVisible()

  // Even if showTrafficLights: true is passed while showWindowHeader: false, embedded toolbar never reserves traffic lights
  await page.evaluate(() => window.__r704.setChromeSync({ showWindowHeader: false, showTrafficLights: true }))
  await expect(launcher).toHaveAttribute('data-traffic-lights', 'false')
  await page.evaluate(() => window.__r704.setChromeSync({ showWindowHeader: false, showTrafficLights: false }))

  // Scoped `.view-preferences-panel` check: clicking Settings & Library in embedded toolbar must NOT see sibling host decoy
  await page.evaluate(() => window.__r704.clearRpcLog())
  await embeddedHeader.locator('.application-settings-trigger').click()
  const afterSettingsClick = await page.evaluate(() => ({
    rpcs: window.__r704.getRpcLog().filter((r) => r.cmd === 'view.open' || r.cmd === 'view.close'),
    fakeBackClicks: window.__r704.getSiblingFakeBackClicks(),
  }))
  assert.equal(afterSettingsClick.fakeBackClicks, 0, 'Embedded HomeView must not query sibling host .view-preferences-panel')
  assert.ok(
    afterSettingsClick.rpcs.some((r) => r.cmd === 'view.open' && r.args?.kind === 'settings'),
    'Clicking embedded Settings button must dispatch view.open({ kind: "settings" })',
  )
  // Clicking Settings button again closes the embedded Settings panel cleanly without touching sibling decoy
  await embeddedHeader.locator('.application-settings-trigger').click()
  await expect(page.locator('#embedded-app-pane .view-preferences-panel')).toHaveCount(0)
  assert.equal(
    await page.evaluate(() => window.__r704.getSiblingFakeBackClicks()),
    0,
    'Closing embedded Settings must click embedded back/close, never sibling host decoy',
  )

  // When both showWindowHeader and showWorkspaceToolbar are false, .company-header is omitted
  await page.evaluate(() =>
    window.__r704.setChromeSync({ showWindowHeader: false, showWorkspaceToolbar: false }),
  )
  await expect(embeddedHeader).toHaveCount(0)
  await page.evaluate(() =>
    window.__r704.setChromeSync({ showWindowHeader: false, showWorkspaceToolbar: true }),
  )
  await expect(embeddedHeader).toBeVisible()
  pass('R7-EMBED-03a: Embedded workspace toolbar visibility, traffic-light suppression, and scoped DOM query verified')

  // =========================================================================
  // CHECK 3: Scoped Keyboard Shortcuts (Zero Hijack of Sibling Host View)
  // =========================================================================
  const siblingInput = page.locator('#sibling-host-input')
  await siblingInput.focus()
  await page.keyboard.press('?')
  await page.keyboard.press('Meta+/')
  await page.keyboard.press('Meta+k')
  await page.keyboard.press('Control+k')
  await expect(page.locator('#embedded-app-pane [aria-modal="true"]')).toHaveCount(0)

  // Even when host explicitly enables shortcut flags on AexusBotRoot, sibling host button focus outside `.aexus-bot-root` must not be stolen
  await page.evaluate(() => {
    window.__r704.clearRpcLog()
    window.__r704.setShortcutsSync({
      captureCommandPalette: true,
      captureSettings: true,
      captureHistory: true,
    })
  })
  await page.locator('#sibling-host-btn').focus()
  await page.keyboard.press('?')
  await page.keyboard.press('Meta+/')
  await page.keyboard.press('Meta+k')
  await page.keyboard.press('Meta+,')
  await expect(page.locator('#embedded-app-pane [aria-modal="true"]')).toHaveCount(0)
  const stolenSettingsRpcs = await page.evaluate(() =>
    window.__r704.getRpcLog().filter((r) => r.cmd === 'view.open' || r.cmd === 'view.close'),
  )
  assert.equal(stolenSettingsRpcs.length, 0, 'Shortcuts pressed inside sibling host pane must never fire Aexus Bot actions')

  // Focusing inside `.aexus-bot-root` and pressing `?` opens the shortcuts cheatsheet cleanly
  await embeddedHeader.locator('.application-library-trigger').focus()
  await page.keyboard.press('?')
  await expect(page.locator('#embedded-app-pane [aria-modal="true"]')).toHaveCount(1)
  await page.keyboard.press('Escape')
  pass('R7-EMBED-03b: Keyboard shortcuts are strictly scoped to `.aexus-bot-root` without hijacking sibling host views')

  // =========================================================================
  // CHECK 4: `onOpenFileInEditor` Wiring & Standalone Omission Parity
  // =========================================================================
  const parsedSamples = await page.evaluate(() => ({
    hashLine: window.__r704.parseEditorFileHref('file:///workspace/src/main.ts#L42'),
    colonLine: window.__r704.parseEditorFileHref('file:///workspace/src/helper.ts:19'),
    winDrive: window.__r704.parseEditorFileHref('file:///C:/repo/app.ts#L7'),
    remoteBlocked: window.__r704.parseEditorFileHref('file://evil.example.com/share/a.ts'),
    httpsIgnored: window.__r704.parseEditorFileHref('https://example.com/a.ts'),
    jsBlocked: window.__r704.parseEditorFileHref('javascript:alert(1)'),
  }))
  assert.deepEqual(parsedSamples.hashLine, { path: '/workspace/src/main.ts', line: 42 })
  assert.deepEqual(parsedSamples.colonLine, { path: '/workspace/src/helper.ts', line: 19 })
  assert.deepEqual(parsedSamples.winDrive, { path: 'C:/repo/app.ts', line: 7 })
  assert.equal(parsedSamples.remoteBlocked, null)
  assert.equal(parsedSamples.httpsIgnored, null)
  assert.equal(parsedSamples.jsBlocked, null)

  await page.evaluate(() => {
    window.__r704.clearEditorCalls()
    window.__r704.clearExternalLog()
  })

  // 4a. FileWorkspace preview header open-in-editor (includes hostId)
  await page.locator('#fw-surface [data-file="alpha.ts"] .file-open').click()
  const fwHeaderBtn = page.locator('#fw-surface .file-header-actions [data-file-action="open-in-editor"]')
  await expect(fwHeaderBtn).toBeVisible()
  await expect(fwHeaderBtn).toHaveText('Open in Editor')
  await fwHeaderBtn.click()

  // 4b. FileWorkspace row context menu open-in-editor + scoped portal containment
  await page.locator('#fw-surface [data-file="beta.ts"] .file-row-more-trigger').click()
  const portaledRowMenu = page.locator('#surfaces-portal-host .file-row-menu')
  await expect(portaledRowMenu).toBeVisible()
  const directBodyMenus = await page.evaluate(
    () => Array.from(document.body.children).filter((el) => el.classList.contains('file-row-menu')).length,
  )
  assert.equal(directBodyMenus, 0, 'FileWorkspace row menu must portal into scoped portal host, not document.body')
  await portaledRowMenu.locator('[data-file-action="open-in-editor"]').click()

  // Directory row menu must NOT show open-in-editor
  await page.locator('#fw-surface [data-file="docs"] .file-row-more-trigger').click()
  await expect(page.locator('#surfaces-portal-host .file-row-menu')).toBeVisible()
  await expect(page.locator('#surfaces-portal-host .file-row-menu [data-file-action="open-in-editor"]')).toHaveCount(0)
  await page.keyboard.press('Escape')

  // 4c. LibraryFileInspector open-in-editor (and zh-CN localization check without new uiText key)
  const inspectorEditorBtn = page.locator('#inspector-surface [data-file-action="open-in-editor"]')
  await expect(inspectorEditorBtn).toBeVisible()
  await expect(inspectorEditorBtn).toContainText('Open in Editor')
  await inspectorEditorBtn.click()

  await page.evaluate(() => window.__r704.setLangSync('zh-CN'))
  await expect(inspectorEditorBtn).toContainText('在编辑器中打开')
  await expect(fwHeaderBtn).toHaveText('在编辑器中打开')
  await page.evaluate(() => window.__r704.setLangSync('en'))

  // 4d. RichMessageText file:// links invoke onOpenFileInEditor with path & line, keeping javascript: blocked
  const mdSurface = page.locator('#markdown-surface')
  await expect(mdSurface.locator('a[data-link-kind="editor-file"]')).toHaveCount(2)
  await expect(mdSurface.locator('a[href^="javascript:"]')).toHaveCount(0)
  await mdSurface.locator('a[data-link-kind="editor-file"]').nth(0).click()
  await mdSurface.locator('a[data-link-kind="editor-file"]').nth(1).click()

  // 4e. MessageVisualCards approval path button
  const vcOpenBtn = page.locator('#visual-card-surface [data-visual-open-editor="true"]')
  await expect(vcOpenBtn).toBeVisible()
  await vcOpenBtn.click()

  const recordedEditorCalls = await page.evaluate(() => window.__r704.getEditorCalls())
  assert.deepEqual(recordedEditorCalls, [
    { path: 'alpha.ts', hostId: 'host-dev-1' },
    { path: 'beta.ts', hostId: 'host-dev-1' },
    { path: 'notes/architecture.md' },
    { path: '/workspace/src/main.ts', line: 42 },
    { path: '/workspace/src/helper.ts', line: 19 },
    { path: '/workspace/build/cache.bin' },
  ])
  const externalCountDuringEditorClicks = await page.evaluate(() => window.__r704.getExternalLog().length)
  assert.equal(externalCountDuringEditorClicks, 0, 'file:// editor links must not call api.openExternal')

  // 4f. Standalone omission parity (`onOpenFileInEditor` undefined): zero extra buttons & file:// stripped
  await page.evaluate(() => window.__r704.setEditorEnabledSync(false))
  await expect(page.locator('#fw-surface [data-file-action="open-in-editor"]')).toHaveCount(0)
  await expect(page.locator('#inspector-surface [data-file-action="open-in-editor"]')).toHaveCount(0)
  await expect(page.locator('#visual-card-surface [data-visual-open-editor="true"]')).toHaveCount(0)
  await expect(mdSurface.locator('a[data-link-kind="editor-file"]')).toHaveCount(0)
  await expect(mdSurface.locator('a[href^="file:"]')).toHaveCount(0)

  // Normal https:// link still opens via openExternal
  await mdSurface.locator('a[data-link-kind="external"]').click()
  const extAfterWebClick = await page.evaluate(() => window.__r704.getExternalLog())
  assert.deepEqual(extAfterWebClick, ['https://example.com/docs'])

  // 4g. FileWorkspace `latestDeletedRef` per-instance isolation across unmount/remount
  await page.locator('#fw-surface [data-file="beta.ts"] .file-row-more-trigger').click()
  await page.locator('#surfaces-portal-host .file-row-menu button.danger').click()
  await expect(page.locator('#fw-surface [data-file="beta.ts"]')).toHaveCount(0)

  // Unmount Instance A and mount fresh Instance B; pressing Cmd+Z must NOT trigger stale module-global restore
  await page.evaluate(() => window.__r704.remountWorkspaceSync('ws-instance-b', true))
  await page.locator('#fw-surface .file-list').focus()
  await page.keyboard.press('Meta+z')
  const restoresAfterRemount = await page.evaluate(() => window.__r704.getRestoreCalls().length)
  assert.equal(restoresAfterRemount, 0, 'Remounted FileWorkspace must not inherit stale deletion state')

  pass('R7-EMBED-04 & R7-EMBED-03c: onOpenFileInEditor wiring, standalone omission parity, and FileWorkspace ref isolation verified')

  assert.deepEqual(pageErrors, [], `Expected zero uncaught page errors, got:\n${pageErrors.join('\n')}`)
  console.log(`\nALL ${passed.length} SEAT 04 CHECKS PASSED!`)
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
