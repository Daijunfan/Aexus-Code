// Round 8 Seat 03 Verification Suite — CSS Cascade Layer Regression, ?embed=1 web.css Isolation & Inline Viewport Units
// Covers: R8-REG-01, R8-CSS-01, R8-EMBED-03 (ShortcutCheatsheetModal.tsx)
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build, transform } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r8-03-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r8-03] ${label}`)
}

function countLoc(relPath) {
  const full = path.join(ROOT, relPath)
  const raw = fs.readFileSync(full, 'utf8')
  const parts = raw.split(/\r?\n/)
  return raw.endsWith('\n') ? parts.length - 1 : parts.length
}

function assertFullyLayeredCss(raw, expectedBlockLayer, label) {
  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '').trim()
  const withoutOrderDecl = clean.replace(/^@layer\s+reset,\s*tokens,\s*surfaces,\s*views\s*;\s*/, '')
  assert.match(
    withoutOrderDecl,
    new RegExp(`^@layer\\s+${expectedBlockLayer}\\s*\\{[\\s\\S]*\\}$`),
    `${label} must wrap all rules inside @layer ${expectedBlockLayer} { ... }`,
  )
  // Verify balanced braces so the outer @layer block closes only at EOF (zero trailing unlayered rules)
  const openIdx = withoutOrderDecl.indexOf('{')
  let depth = 0
  for (let i = openIdx; i < withoutOrderDecl.length; i += 1) {
    const ch = withoutOrderDecl[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        assert.equal(
          i,
          withoutOrderDecl.length - 1,
          `${label} outer @layer ${expectedBlockLayer} block closed before EOF (unlayered trailing CSS detected)`,
        )
      }
    }
  }
  assert.equal(depth, 0, `${label} must have balanced CSS braces`)
}

async function runStaticAudit() {
  const pluginsCssPath = path.join(RENDERER, 'assets/plugins.css')
  const pluginsCssRaw = fs.readFileSync(pluginsCssPath, 'utf8')
  const pluginsTransformed = await transform(pluginsCssRaw, { loader: 'css' })
  assert.deepEqual(pluginsTransformed.warnings, [], 'assets/plugins.css must parse with 0 esbuild CSS warnings')
  assertFullyLayeredCss(pluginsCssRaw, 'reset', 'assets/plugins.css')

  const shelfCssPath = path.join(RENDERER, 'library/library-shelf-stage.css')
  const shelfCssRaw = fs.readFileSync(shelfCssPath, 'utf8')
  const shelfTransformed = await transform(shelfCssRaw, { loader: 'css' })
  assert.deepEqual(
    shelfTransformed.warnings,
    [],
    'library/library-shelf-stage.css must parse with 0 esbuild CSS warnings',
  )
  assertFullyLayeredCss(shelfCssRaw, 'views', 'library/library-shelf-stage.css')

  const webCssPath = path.join(RENDERER, 'web/web.css')
  const webCssRaw = fs.readFileSync(webCssPath, 'utf8')
  const webTransformed = await transform(webCssRaw, { loader: 'css' })
  assert.deepEqual(webTransformed.warnings, [], 'web/web.css must parse with 0 esbuild CSS warnings')
  assertFullyLayeredCss(webCssRaw, 'views', 'web/web.css')
  assert.ok(
    webCssRaw.includes('html[data-client-mode=web]:not([data-aexus-embedded="true"])'),
    'web/web.css must guard root --web-vw/--web-vh against [data-aexus-embedded="true"]',
  )
  assert.ok(
    webCssRaw.includes('html[data-client-mode=web] :is(body, .aexus-bot-portal-host)>:is('),
    'web/web.css must preserve standalone portal-host selector',
  )
  assert.doesNotMatch(
    webCssRaw.replace(/^.*--web-vw:calc.*$/m, ''),
    /(?<!var\(--aexus-vw,\s*)var\(--web-vw(?:,\s*100vw)?\)/,
    'web/web.css rules must resolve viewport width through var(--aexus-vw, var(--web-vw, 100vw))',
  )
  assert.doesNotMatch(
    webCssRaw.replace(/^.*--web-vh:calc.*$/m, ''),
    /(?<!var\(--aexus-vh,\s*)var\(--web-vh(?:,\s*100dvh)?\)/,
    'web/web.css rules must resolve viewport height through var(--aexus-vh, var(--web-vh, 100dvh))',
  )

  const shortcutsSrc = fs.readFileSync(path.join(RENDERER, 'components/ShortcutCheatsheetModal.tsx'), 'utf8')
  assert.ok(
    shortcutsSrc.includes('min(740px, calc(var(--aexus-vw, var(--web-vw, 100vw)) - 32px))'),
    'ShortcutCheatsheetModal.tsx must size width via var(--aexus-vw, var(--web-vw, 100vw))',
  )
  assert.doesNotMatch(shortcutsSrc, /calc\(100vw\s*-\s*32px\)/, 'ShortcutCheatsheetModal.tsx must not use raw 100vw')

  const qlLoc = countLoc('src/renderer/src/library/LibraryQuickLookSidebar.tsx')
  assert.ok(qlLoc <= 750, `LibraryQuickLookSidebar.tsx must stay <= 750 LOC (got ${qlLoc})`)
  const qlSrc = fs.readFileSync(path.join(RENDERER, 'library/LibraryQuickLookSidebar.tsx'), 'utf8')
  assert.ok(
    qlSrc.includes('calc(var(--aexus-vh, var(--web-vh, 100dvh)) * 0.62)'),
    'LibraryQuickLookSidebar.tsx must bound video maxHeight via var(--aexus-vh, var(--web-vh, 100dvh))',
  )

  const docViewerSrc = fs.readFileSync(path.join(RENDERER, 'library/LibraryDocumentViewer.tsx'), 'utf8')
  assert.ok(
    docViewerSrc.includes(
      'min(calc(var(--aexus-vh, var(--web-vh, 100dvh)) - 140px), calc(var(--web-vh, 100dvh) - 140px))',
    ),
    'LibraryDocumentViewer.tsx must bound video maxHeight via --aexus-vh while preserving --web-vh contract',
  )
  assert.ok(
    docViewerSrc.includes('min(480px, calc(var(--aexus-vw, var(--web-vw, 100vw)) * 0.85))'),
    'LibraryDocumentViewer.tsx must bound audio width via var(--aexus-vw, var(--web-vw, 100vw))',
  )
  assert.doesNotMatch(docViewerSrc, /\b85vw\b/, 'LibraryDocumentViewer.tsx must not use raw 85vw')

  pass('Static esbuild CSS audit, @layer wrapping, LOC budget, and inline viewport token checks passed')
}

async function runLayerPrecedenceSuite(browser) {
  const bundleDir = path.join(tempRoot, 'layer-bundle')
  fs.mkdirSync(bundleDir, { recursive: true })

  // Deliberately import plugins.css and library-shelf-stage.css BEFORE main.tsx styles
  // (replicating seat-r5-12's exact import order where ConversationWorkspace loads plugins.css first).
  const mainCssImports = [
    ...fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
  ]
    .map(([, , file]) => `import ${JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER, file) : file)}`)
    .join('\n')

  const cssEntry = `
    import './assets/plugins.css'
    import './library/library-shelf-stage.css'
    ${mainCssImports}
    import './styles/employee-workbench.css'
    import './styles/conversation-workspaces.css'
    import './styles/library-native.css'
  `
  const outJs = path.join(bundleDir, 'layers.js')
  await build({
    stdin: { contents: cssEntry, resolveDir: RENDERER, loader: 'ts' },
    bundle: true,
    outfile: outJs,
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
  const cssText = fs.readFileSync(outJs.replace(/\.js$/, '.css'), 'utf8')

  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } })
  try {
    await page.setContent(`<!doctype html>
      <html data-shell-theme="light" data-theme="white">
        <head><style id="bundle-css"></style></head>
        <body>
          <div class="aexus-bot-root" data-host-mode="standalone" style="height:720px;display:flex;gap:16px;">
            <div id="emp-wb" class="employee-workbench" style="width:600px;height:680px;display:flex;">
              <div class="employee-files" style="--pane-width:240px;">
                <div id="wb-toolbar" class="file-toolbar">
                  <div class="explorer-heading">
                    <button type="button" class="explorer-section-toggle">Files</button>
                  </div>
                  <div><button type="button">+</button></div>
                </div>
                <div class="file-split" style="display:grid;flex:1;min-height:0;">
                  <div id="wb-list" class="file-list">
                    <div id="wb-first-row" class="file-row"><button type="button" class="file-open">README.md</button></div>
                  </div>
                  <div class="file-main-column"><div class="file-preview"></div></div>
                </div>
              </div>
            </div>
            <div id="standalone-plugin" class="file-workspace" style="width:360px;height:400px;">
              <div id="plugin-toolbar" class="file-toolbar"><div><button type="button">New</button></div></div>
              <div class="file-split"><div id="plugin-list" class="file-list"><div class="file-row">a.txt</div></div></div>
            </div>
            <div class="library-view" style="width:280px;">
              <div id="shelf-filters" class="library-saved-clips-filters">
                <button type="button" class="library-saved-clips-chip is-active">All</button>
              </div>
            </div>
          </div>
        </body>
      </html>`)
    await page.evaluate((css) => {
      document.getElementById('bundle-css').textContent = css
    }, cssText)

    const report = await page.evaluate(() => {
      const wbToolbar = document.getElementById('wb-toolbar')
      const wbList = document.getElementById('wb-list')
      const wbRow = document.getElementById('wb-first-row')
      const pluginToolbar = document.getElementById('plugin-toolbar')
      const pluginList = document.getElementById('plugin-list')
      const shelfFilters = document.getElementById('shelf-filters')

      const wbToolbarStyle = getComputedStyle(wbToolbar)
      const wbListStyle = getComputedStyle(wbList)
      const wbToolbarRect = wbToolbar.getBoundingClientRect()
      const wbRowRect = wbRow.getBoundingClientRect()
      const hitAtRowCenter = document.elementFromPoint(
        wbRowRect.left + Math.min(40, wbRowRect.width / 2),
        wbRowRect.top + wbRowRect.height / 2,
      )

      return {
        wbToolbarDisplay: wbToolbarStyle.display,
        wbToolbarHeight: wbToolbarStyle.height,
        wbListPaddingTop: wbListStyle.paddingTop,
        wbToolbarBottom: wbToolbarRect.bottom,
        wbRowTop: wbRowRect.top,
        rowHitInsideRow: Boolean(hitAtRowCenter && wbRow.contains(hitAtRowCenter)),
        pluginToolbarDisplay: getComputedStyle(pluginToolbar).display,
        pluginListPaddingTop: getComputedStyle(pluginList).paddingTop,
        shelfFiltersDisplay: getComputedStyle(shelfFilters).display,
        shelfFiltersRadius: getComputedStyle(shelfFilters).borderTopLeftRadius,
      }
    })

    assert.equal(report.wbToolbarDisplay, 'grid', 'workbench.css (@layer surfaces) must win over plugins.css (@layer reset) for .employee-files .file-toolbar display')
    assert.equal(report.wbToolbarHeight, '66px', 'Expected .employee-files .file-toolbar height === 66px')
    assert.equal(report.wbListPaddingTop, '72px', 'Expected .employee-files .file-list paddingTop === 72px (not 8px from plugins.css)')
    assert.ok(
      report.wbRowTop >= report.wbToolbarBottom,
      `Expected #wb-first-row top (${report.wbRowTop}) >= #wb-toolbar bottom (${report.wbToolbarBottom})`,
    )
    assert.equal(report.rowHitInsideRow, true, 'Pointer hit-test on first .file-row must not be intercepted by .file-toolbar')
    assert.equal(report.pluginToolbarDisplay, 'flex', 'Standalone .file-workspace .file-toolbar (@layer reset) must retain flex layout')
    assert.equal(report.pluginListPaddingTop, '8px', 'Standalone .file-workspace .file-list (@layer reset) must retain 8px padding')
    assert.equal(report.shelfFiltersDisplay, 'flex', 'library-shelf-stage.css (@layer views) must style .library-saved-clips-filters')
    assert.equal(report.shelfFiltersRadius, '10px')

    pass('R8-REG-01: plugins.css (@layer reset) and library-shelf-stage.css (@layer views) preserve workbench file-list layout with zero pointer-event overlap')
  } finally {
    await page.close().catch(() => {})
  }
}

async function runEmbedWebViewportAndKeyboardIsolationSuite(browser) {
  const bundleDir = path.join(tempRoot, 'embed-web-bundle')
  fs.mkdirSync(bundleDir, { recursive: true })

  const mainCssImports = [
    ...fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
  ]
    .map(([, , file]) => `import ${JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER, file) : file)}`)
    .join('\n')

  const harnessSource = `
    import React, { useEffect, useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { setInterfaceLanguage } from './i18n'
    import { syncAppStore } from './state/appStore'
    import { HostRuntimeProvider } from './runtime/hostContext'
    import { ShortcutCheatsheetModal } from './components/ShortcutCheatsheetModal'
    import { LibraryQuickLookStageBody } from './library/LibraryQuickLookSidebar'
    import { LibraryDocumentViewer } from './library/LibraryDocumentViewer'
    ${mainCssImports}
    import './styles/library-modals.css'
    import './styles/library-native.css'

    setInterfaceLanguage('en')
    syncAppStore({
      revision: 1,
      sessions: [],
      preferences: { language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
    })

    const VIDEO_ENTRY = {
      id: 'file:demo.mp4',
      name: 'demo.mp4',
      title: 'demo.mp4',
      kind: 'video',
      directory: false,
      bytes: 1024,
      modifiedAt: 1700000000000,
      storage: 'local',
      location: { asset: 'shared', path: 'demo.mp4' },
    }

    const VIDEO_DOC_TARGET = {
      assetId: 'file:demo.mp4',
      assetRoot: 'shared',
      path: 'demo.mp4',
      name: 'demo.mp4',
      title: 'demo.mp4',
      kind: 'video',
      bytes: 1024,
      remote: false,
    }

    const AUDIO_DOC_TARGET = {
      assetId: 'file:podcast.mp3',
      assetRoot: 'shared',
      path: 'podcast.mp3',
      name: 'podcast.mp3',
      title: 'podcast.mp3',
      kind: 'audio',
      bytes: 2048,
      remote: false,
    }

    function EmbedHarness() {
      const rootRef = useRef(null)
      const portalRef = useRef(null)
      const [, setReadyTick] = useState(0)
      const [paneWidth, setPaneWidth] = useState(560)
      const [hostVisible, setHostVisible] = useState(true)
      const [shortcutsOpen, setShortcutsOpen] = useState(true)
      const [docKind, setDocKind] = useState('video')
      const [closeCount, setCloseCount] = useState(0)
      const [siblingEscCount, setSiblingEscCount] = useState(0)

      useEffect(() => {
        setReadyTick((n) => n + 1)
      }, [])

      window.__r8Seat03 = {
        setPaneWidth,
        setHostVisible,
        setShortcutsOpen,
        setDocKind,
        getState: () => ({ shortcutsOpen, closeCount, siblingEscCount, hostVisible, paneWidth, docKind }),
      }

      return (
        <div style={{ display: 'flex', gap: 24, padding: 20, alignItems: 'flex-start' }}>
          <section
            id="host-sibling-pane"
            style={{ width: 520, height: 420, background: '#1e293b', color: '#f8fafc', padding: 12, boxSizing: 'border-box' }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSiblingEscCount((n) => n + 1)
            }}
          >
            <input id="host-sibling-input" type="text" defaultValue="" placeholder="Host editor input" />
            <div id="host-sibling-div" style={{ marginTop: 12, padding: 8 }}>Non-focusable host surface</div>
          </section>

          <section id="host-embed-pane" style={{ width: paneWidth, height: 420, display: 'flex', minWidth: 0, minHeight: 0 }}>
            <div
              id="bot-root"
              ref={rootRef}
              className="aexus-bot-root"
              data-host-mode="embedded"
              data-host-visible={hostVisible ? 'true' : 'false'}
              data-shell-theme="light"
              data-theme="white"
              data-presentation="messages"
            >
              <HostRuntimeProvider
                host={{ mode: 'embedded', visible: hostVisible }}
                rootElement={rootRef.current}
                portalContainer={portalRef.current}
              >
                <div className="app in-office" style={{ overflow: 'hidden' }}>
                  <div id="ql-video-wrap" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                    <LibraryQuickLookStageBody
                      entry={VIDEO_ENTRY}
                      preview={{ kind: 'video', src: 'blob:r8-03-ql-video', ownedBlob: true }}
                      isPhotoEntry={false}
                      isMarkdownEntry={false}
                      isTextEntry={false}
                      imageZoom="fit"
                      fullPath="demo.mp4"
                      onToggleImageZoom={() => {}}
                      onImageDimensions={() => {}}
                    />
                  </div>
                  <div id="doc-viewer-wrap" className="library-view" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                    <LibraryDocumentViewer
                      target={docKind === 'video' ? VIDEO_DOC_TARGET : AUDIO_DOC_TARGET}
                      onBack={() => {}}
                    />
                  </div>
                  <ShortcutCheatsheetModal
                    open={shortcutsOpen}
                    onClose={() => {
                      setCloseCount((n) => n + 1)
                      setShortcutsOpen(false)
                    }}
                  />
                </div>
                <div id="portal-host" ref={portalRef} className="aexus-bot-portal-host">
                  <div id="probe-office-panel-wrap" className="office-panel-wrap">
                    <section id="probe-office-panel" className="office-panel" role="dialog" aria-modal="true" style={{ padding: 12 }}>
                      Office Panel Probe
                    </section>
                  </div>
                </div>
              </HostRuntimeProvider>
            </div>
          </section>
        </div>
      )
    }

    createRoot(document.getElementById('root')).render(<EmbedHarness />)
  `

  const outfile = path.join(bundleDir, 'harness.js')
  await build({
    stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile,
    jsx: 'automatic',
    define: { __APP_VERSION__: '"0.58.1"' },
    plugins: [
      {
        name: 'stub-worker-urls',
        setup(b) {
          b.onResolve({ filter: /\?(url|worker)$/ }, (args) => ({ path: args.path, namespace: 'stub-url' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-url' }, () => ({
            contents: 'export default "data:text/javascript,"',
            loader: 'js',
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

  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  try {
    await page.route('https://seat-r8-03-embed.test/', (route) =>
      route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html data-client-mode="web" data-aexus-embedded="true"><head><style>html,body{margin:0;padding:0;}</style></head><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat-r8-03-embed.test/')
    await page.evaluate(() => {
      window.agents = {
        mode: 'web',
        platform: 'macos',
        filePath: () => '',
        rendererReady: () => {},
        openExternal: async () => {},
        onUiRequest: () => () => {},
        answerUi: () => {},
        onEvent: () => () => {},
        call: async () => ({}),
      }
    })
    const cssOut = outfile.replace(/\.js$/, '.css')
    if (fs.existsSync(cssOut)) {
      await page.addStyleTag({ path: cssOut })
    }
    await page.addScriptTag({ path: outfile })

    await expect(page.locator('.shortcuts-dialog[role="dialog"]')).toBeVisible()
    await expect(page.locator('#doc-viewer-wrap video')).toBeVisible()

    // (a) Verify ?embed=1 (data-client-mode="web" + data-aexus-embedded="true") 560x420 bounding
    const metrics560 = await page.evaluate(() => {
      const htmlStyle = getComputedStyle(document.documentElement)
      const rootRect = document.getElementById('bot-root').getBoundingClientRect()
      const siblingRect = document.getElementById('host-sibling-pane').getBoundingClientRect()
      const officeWrap = document.getElementById('probe-office-panel-wrap')
      const shortcutsBackdrop = document.querySelector('.spotlight-backdrop')
      const shortcutsDialog = document.querySelector('.shortcuts-dialog')
      const qlVideo = document.querySelector('#ql-video-wrap video')
      const docVideo = document.querySelector('#doc-viewer-wrap video')

      const measure = (el) => {
        const r = el.getBoundingClientRect()
        return {
          width: r.width,
          height: r.height,
          position: getComputedStyle(el).position,
          maxHeight: getComputedStyle(el).maxHeight,
          withinRoot:
            r.left >= rootRect.left - 0.5 &&
            r.top >= rootRect.top - 0.5 &&
            r.right <= rootRect.right + 0.5 &&
            r.bottom <= rootRect.bottom + 0.5 &&
            r.width <= 560.5 &&
            r.height <= 420.5,
          overlapsSibling:
            r.left < siblingRect.right - 0.5 &&
            r.right > siblingRect.left + 0.5 &&
            r.top < siblingRect.bottom - 0.5 &&
            r.bottom > siblingRect.top + 0.5,
        }
      }

      return {
        htmlWebVw: htmlStyle.getPropertyValue('--web-vw').trim(),
        htmlWebVh: htmlStyle.getPropertyValue('--web-vh').trim(),
        rootWidth: rootRect.width,
        rootHeight: rootRect.height,
        officeWrap: measure(officeWrap),
        shortcutsBackdrop: measure(shortcutsBackdrop),
        shortcutsDialog: measure(shortcutsDialog),
        qlVideoMaxH: parseFloat(getComputedStyle(qlVideo).maxHeight),
        qlVideoWidth: qlVideo.getBoundingClientRect().width,
        docVideoMaxH: parseFloat(getComputedStyle(docVideo).maxHeight),
        docVideoWidth: docVideo.getBoundingClientRect().width,
      }
    })

    assert.equal(metrics560.htmlWebVw, '', 'html[data-client-mode="web"][data-aexus-embedded="true"] must not leak --web-vw')
    assert.equal(metrics560.htmlWebVh, '', 'html[data-client-mode="web"][data-aexus-embedded="true"] must not leak --web-vh')
    assert.equal(metrics560.rootWidth, 560)
    assert.equal(metrics560.rootHeight, 420)

    assert.equal(metrics560.officeWrap.position, 'absolute')
    assert.equal(metrics560.officeWrap.width, 560, `Expected .office-panel-wrap width === 560 in ?embed=1, got ${metrics560.officeWrap.width}`)
    assert.equal(metrics560.officeWrap.height, 420, `Expected .office-panel-wrap height === 420 in ?embed=1, got ${metrics560.officeWrap.height}`)
    assert.equal(metrics560.officeWrap.withinRoot, true)
    assert.equal(metrics560.officeWrap.overlapsSibling, false)

    assert.equal(metrics560.shortcutsBackdrop.withinRoot, true)
    assert.equal(metrics560.shortcutsBackdrop.overlapsSibling, false)
    assert.equal(metrics560.shortcutsDialog.withinRoot, true, `Expected .shortcuts-dialog within 560x420 root: ${JSON.stringify(metrics560.shortcutsDialog)}`)
    assert.ok(metrics560.shortcutsDialog.width <= 528.5, `Expected .shortcuts-dialog width <= 528px (560 - 32), got ${metrics560.shortcutsDialog.width}`)
    assert.ok(metrics560.shortcutsDialog.height <= 420.5, `Expected .shortcuts-dialog height <= 420px, got ${metrics560.shortcutsDialog.height}`)

    // QuickLook video maxHeight: 420 * 0.62 = 260.4px (<= 420px)
    assert.ok(
      Math.abs(metrics560.qlVideoMaxH - 260.4) <= 1 && metrics560.qlVideoMaxH <= 420,
      `Expected QuickLook video maxHeight ~260.4px (420 * 0.62), got ${metrics560.qlVideoMaxH}`,
    )
    assert.ok(metrics560.qlVideoWidth <= 560.5)

    // DocumentViewer video maxHeight: 420 - 140 = 280px (<= 420px)
    assert.ok(
      Math.abs(metrics560.docVideoMaxH - 280) <= 1 && metrics560.docVideoMaxH <= 420,
      `Expected LibraryDocumentViewer video maxHeight ~280px (420 - 140), got ${metrics560.docVideoMaxH}`,
    )
    assert.ok(metrics560.docVideoWidth <= 560.5)

    // Switch DocumentViewer to audio and test both 560px and 400px embedded container widths
    await page.evaluate(() => window.__r8Seat03.setDocKind('audio'))
    await expect(page.locator('#doc-viewer-wrap audio')).toBeVisible()
    const audioWidth560 = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#doc-viewer-wrap audio')).width))
    assert.ok(
      Math.abs(audioWidth560 - 476) <= 1 && audioWidth560 <= 560,
      `Expected LibraryDocumentViewer audio width ~476px (min(480, 560 * 0.85)), got ${audioWidth560}`,
    )

    await page.evaluate(() => window.__r8Seat03.setPaneWidth(400))
    await expect.poll(() => page.evaluate(() => document.getElementById('bot-root').getBoundingClientRect().width)).toBe(400)
    const audioWidth400 = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#doc-viewer-wrap audio')).width))
    assert.ok(
      Math.abs(audioWidth400 - 340) <= 1 && audioWidth400 <= 400,
      `Expected LibraryDocumentViewer audio width ~340px (min(480, 400 * 0.85)) inside 400px container, got ${audioWidth400}`,
    )
    await page.evaluate(() => window.__r8Seat03.setPaneWidth(560))
    await expect.poll(() => page.evaluate(() => document.getElementById('bot-root').getBoundingClientRect().width)).toBe(560)

    pass('R8-CSS-01: ?embed=1 (data-client-mode="web" + data-aexus-embedded="true") strictly bounds .office-panel-wrap, .shortcuts-dialog, QuickLook video, and DocumentViewer video/audio within 560x420 container')

    // (b) Verify ShortcutCheatsheetModal Escape and / do NOT intercept keystrokes in sibling host pane
    const siblingInput = page.locator('#host-sibling-input')
    await siblingInput.focus()
    await page.keyboard.type('/hello')
    await expect(siblingInput).toHaveValue('/hello')
    const filterFocusedAfterSiblingSlash = await page.evaluate(
      () => document.activeElement?.getAttribute('data-shortcuts-filter') === 'true',
    )
    assert.equal(filterFocusedAfterSiblingSlash, false, 'Typing "/" in sibling host input must not steal focus to ShortcutCheatsheetModal filter')

    await page.keyboard.press('Escape')
    let st = await page.evaluate(() => window.__r8Seat03.getState())
    assert.equal(st.shortcutsOpen, true, 'Pressing Escape in sibling host input must NOT close ShortcutCheatsheetModal')
    assert.equal(st.closeCount, 0)
    assert.equal(st.siblingEscCount, 1, 'Sibling host pane must receive its own Escape keydown without stopPropagation')

    // Dispatch Escape and / directly on non-focusable sibling div while activeElement is document.body
    const nonFocusableSiblingCheck = await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      const siblingDiv = document.getElementById('host-sibling-div')
      const slashEv = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true })
      const escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      siblingDiv.dispatchEvent(slashEv)
      siblingDiv.dispatchEvent(escEv)
      return {
        slashPrevented: slashEv.defaultPrevented,
        escPrevented: escEv.defaultPrevented,
        filterFocused: document.activeElement?.getAttribute('data-shortcuts-filter') === 'true',
      }
    })
    assert.equal(nonFocusableSiblingCheck.slashPrevented, false)
    assert.equal(nonFocusableSiblingCheck.escPrevented, false)
    assert.equal(nonFocusableSiblingCheck.filterFocused, false)
    st = await page.evaluate(() => window.__r8Seat03.getState())
    assert.equal(st.shortcutsOpen, true)
    assert.equal(st.closeCount, 0)

    // When host.visible === false, keys inside embedded root must also be ignored
    await page.locator('.shortcuts-dialog .shortcuts-close').focus()
    await page.evaluate(() => window.__r8Seat03.setHostVisible(false))
    await expect(page.locator('#bot-root')).toHaveAttribute('data-host-visible', 'false')
    await page.keyboard.press('/')
    await page.keyboard.press('Escape')
    st = await page.evaluate(() => window.__r8Seat03.getState())
    assert.equal(st.shortcutsOpen, true, 'Hidden host.visible=false embedded modal must ignore Escape and /')
    assert.equal(st.closeCount, 0)

    // Restore host.visible === true and focus inside .shortcuts-dialog -> "/" focuses filter, "Escape" closes modal!
    await page.evaluate(() => window.__r8Seat03.setHostVisible(true))
    await expect(page.locator('#bot-root')).toHaveAttribute('data-host-visible', 'true')
    await page.locator('.shortcuts-dialog .shortcuts-close').focus()
    await page.keyboard.press('/')
    await expect(page.locator('.shortcuts-dialog [data-shortcuts-filter="true"]')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.locator('.shortcuts-dialog')).toHaveCount(0)
    st = await page.evaluate(() => window.__r8Seat03.getState())
    assert.equal(st.shortcutsOpen, false)
    assert.equal(st.closeCount, 1)

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)
    pass('R8-EMBED-03 (ShortcutCheatsheetModal): Escape and "/" ignore sibling host pane & hidden host state while functioning normally inside embedded scope')
  } finally {
    await page.close().catch(() => {})
  }
}

let browser
try {
  await runStaticAudit()
  browser = await chromium.launch({
    headless: true,
    ...(process.env.AGENTS_BROWSER_CHANNEL
      ? { channel: process.env.AGENTS_BROWSER_CHANNEL }
      : process.platform === 'darwin' && !fs.existsSync(chromium.executablePath())
        ? { channel: 'chrome' }
        : {}),
  })
  await runLayerPrecedenceSuite(browser)
  await runEmbedWebViewportAndKeyboardIsolationSuite(browser)
  console.log(`ALL SEAT R8-03 CHECKS PASSED (${checks.length} checks)`)
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
