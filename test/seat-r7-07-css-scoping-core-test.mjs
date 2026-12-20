// Round 7 Seat 07 Regression Suite — CSS Layer & Root Scoping Batch 1 (Tokens, Themes, Base, Chrome, Overlays & Layout)
// Covers: R7-CSS-01, R6-UI-05
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { transform } from 'esbuild'
import { chromium } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '..')
const STYLES_DIR = path.join(ROOT, 'src/renderer/src/styles')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r7-07-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const ROOT_SCOPE = ':is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))'

// All 19 Batch 1 CSS files owned by Seat 07 in cascade order
const BATCH_1_FILES = [
  'tokens.css',
  'standalone-reset.css',
  'base.css',
  'surfaces.css',
  'session.css',
  'chat.css',
  'panels.css',
  'themes.css',
  'workbench.css',
  'shared.css',
  'company-views.css',
  'team-layout.css',
  'scrollbars.css',
  'collaboration.css',
  'application-launcher.css',
  'message-bubble-contour.css',
  'fragments.css',
  'ambient-motion.css',
  'desktop-quit.css',
]

const STANDALONE_ONLY_FILES = new Set(['standalone-reset.css', 'desktop-quit.css'])
const EMBEDDABLE_BATCH_1_FILES = BATCH_1_FILES.filter((f) => !STANDALONE_ONLY_FILES.has(f))

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r7-07] ${label}`)
}

async function verifyStaticCssContracts() {
  assert.equal(BATCH_1_FILES.length, 19, 'Expected 19 Batch 1 CSS files')

  const tokensCss = fs.readFileSync(path.join(STYLES_DIR, 'tokens.css'), 'utf8')
  assert.match(
    tokensCss,
    /^@layer\s+reset,\s*tokens,\s*surfaces,\s*views\s*;/m,
    'tokens.css must declare @layer reset, tokens, surfaces, views;',
  )

  const baseCss = fs.readFileSync(path.join(STYLES_DIR, 'base.css'), 'utf8')
  assert.match(baseCss, /\.aexus-bot-root\[data-host-mode="embedded"\]/, 'base.css must style embedded .aexus-bot-root')
  assert.match(baseCss, /container-type\s*:\s*size\b/, 'base.css embedded root must set container-type: size')
  assert.match(baseCss, /--aexus-vw\s*:\s*100cqw\b/, 'base.css embedded root must set --aexus-vw: 100cqw')
  assert.match(baseCss, /--aexus-vh\s*:\s*100cqh\b/, 'base.css embedded root must set --aexus-vh: 100cqh')
  assert.match(baseCss, /--aexus-overlay-pos\s*:\s*absolute\b/, 'base.css embedded root must set --aexus-overlay-pos: absolute')
  assert.match(baseCss, /\.aexus-bot-portal-host\b/, 'base.css must style .aexus-bot-portal-host')

  for (const name of BATCH_1_FILES) {
    const fullPath = path.join(STYLES_DIR, name)
    assert.ok(fs.existsSync(fullPath), `Missing Batch 1 stylesheet: ${name}`)
    const raw = fs.readFileSync(fullPath, 'utf8')

    // 1. Valid CSS with zero esbuild warnings
    const transformed = await transform(raw, { loader: 'css' })
    assert.deepEqual(
      transformed.warnings,
      [],
      `${name} must transform via esbuild CSS loader with 0 warnings`,
    )

    // 2. Every Batch 1 file declares @layer (reset / tokens / surfaces / views)
    assert.match(
      raw,
      /@layer\s+(?:reset|tokens|surfaces|views)\b/,
      `${name} must declare @layer (reset / tokens / surfaces / views)`,
    )

    // 3. Zero raw 100vh across all 19 files
    assert.doesNotMatch(raw, /\b100vh\b/, `${name} must contain zero raw 100vh units`)

    const noComments = raw.replace(/\/\*[\s\S]*?\*\//g, '')
    if (!STANDALONE_ONLY_FILES.has(name)) {
      // 4. Zero bare :root / html / body selectors outside standalone-reset.css & desktop-quit.css (and zero :has() on :root)
      assert.doesNotMatch(noComments, /:root[^,{]*:has\(/, `${name} must not use :has() on :root`)
      const strippedScopedRoot = noComments.split(ROOT_SCOPE).join('__SCOPED_ROOT__')
      assert.doesNotMatch(strippedScopedRoot, /:root\b/, `${name} must not contain bare :root selectors`)
      assert.doesNotMatch(
        strippedScopedRoot,
        /(?:^|[,{}\s>+~])html(?=[.[#:\s,{>+~])/,
        `${name} must not contain bare html selectors`,
      )
      assert.doesNotMatch(
        strippedScopedRoot,
        /(?:^|[,{}\s>+~])body(?=[.[#:\s,{>+~])/,
        `${name} must not contain bare body selectors`,
      )

      // 5. Zero raw vh/vw/100dvh/100vw outside var(--(aexus|web)-(vh|vw), ...) fallbacks
      const strippedFallbacks = noComments
        .replace(/var\(--(?:aexus|web)-vh,\s*100dvh\)/g, '__VH_FALLBACK__')
        .replace(/var\(--(?:aexus|web)-vw,\s*100vw\)/g, '__VW_FALLBACK__')
      const leftoverViewportUnits = strippedFallbacks.match(/\b\d+(?:\.\d+)?(?:d?vh|d?vw)\b/g)
      assert.equal(
        leftoverViewportUnits,
        null,
        `${name} must not contain raw viewport units outside --aexus-vh/--aexus-vw fallbacks (found: ${leftoverViewportUnits?.join(', ')})`,
      )

      // 6. Zero raw position: fixed outside base.css (.aexus-bot-portal-host)
      if (name !== 'base.css') {
        const strippedOverlayPos = noComments.replace(/var\(--aexus-overlay-pos,\s*fixed\)/g, '__OVERLAY_POS__')
        assert.doesNotMatch(
          strippedOverlayPos,
          /position\s*:\s*fixed\b/,
          `${name} must use var(--aexus-overlay-pos, fixed) instead of bare position: fixed`,
        )
      }
    }
  }

  pass('All 19 Batch 1 CSS files pass @layer, zero bare :root/html/body, zero 100vh/raw viewport units, overlay position var, and esbuild CSS parse audit')
}

async function runEmbeddedIsolationAndCollapseGuardSuite(browser) {
  const combinedEmbedCss = EMBEDDABLE_BATCH_1_FILES.map(
    (name) => `/* === ${name} === */\n${fs.readFileSync(path.join(STYLES_DIR, name), 'utf8')}`,
  ).join('\n\n')

  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  try {
    await page.route('https://seat-r7-07-embedded.test/', (route) =>
      route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
<html data-aexus-embedded="true">
<head>
  <style id="host-app-styles">
    html, body { margin: 0; padding: 0; background: #102030; color: #abcdef; }
    #host-shell { display: flex; gap: 16px; padding: 20px; align-items: flex-start; }
    #host-build-pane {
      --bg: #00ff00;
      width: 420px;
      height: 480px;
      background: var(--bg);
      color: #010203;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px;
      box-sizing: border-box;
    }
    #host-work-pane {
      display: flex;
      width: 640px;
      height: 480px;
      min-width: 0;
      min-height: 0;
    }
  </style>
  <style id="aexus-embed-batch1-styles">${combinedEmbedCss}</style>
</head>
<body>
  <div id="host-shell">
    <section id="host-build-pane">
      <button id="host-btn" type="button">Host Action</button>
      <input id="host-readonly" readonly value="host-readonly-sentinel" />
    </section>
    <section id="host-work-pane">
      <div
        id="bot-root"
        class="aexus-bot-root"
        data-host-mode="embedded"
        data-host-visible="true"
        data-shell-theme="light"
        data-theme="white"
        data-presentation="messages"
      >
        <div class="app in-office">
          <header id="embedded-header" class="company-header" data-embedded-toolbar="true">
            <div class="company-launcher">
              <button class="application-settings-trigger" type="button">S</button>
            </div>
            <div class="company-header-spacer"></div>
            <div class="company-header-right"></div>
          </header>
          <main class="office-home">
            <div class="office-layout">
              <div id="inner-stage" style="flex: 1; min-height: 0;"></div>
            </div>
          </main>
        </div>
        <div id="portal-host" class="aexus-bot-portal-host">
          <div id="probe-spotlight-backdrop" class="spotlight-backdrop">
            <div id="probe-spotlight-dialog" class="spotlight-dialog"></div>
          </div>
          <div id="probe-shortcuts-dialog" class="shortcuts-dialog"></div>
          <div id="probe-quicklook-dialog" class="quicklook-dialog"></div>
          <div id="probe-office-panel-wrap" class="office-panel-wrap">
            <div id="probe-office-panel" class="office-panel"></div>
          </div>
          <div id="probe-question-overlay" class="question-inbox-overlay"></div>
          <div id="probe-sticker-overlay" class="group-sticker-overlay">
            <div id="probe-sticker-picker" class="group-sticker-picker"></div>
          </div>
          <div id="probe-thread-overlay" class="group-thread-overlay"></div>
          <div id="probe-copy-overlay" class="workspace-copy-overlay"></div>
          <div id="probe-select-menu" class="app-select-menu"></div>
          <div id="probe-file-menu" class="file-row-menu"></div>
          <div id="probe-app-menu" class="application-menu messenger-menu"></div>
          <div id="probe-ambient-island" class="ambient-feedback-host"></div>
        </div>
      </div>
    </section>
  </div>
</body>
</html>`,
      }),
    )

    await page.goto('https://seat-r7-07-embedded.test/')

    const metrics = await page.evaluate(() => {
      const htmlStyle = getComputedStyle(document.documentElement)
      const hostPane = document.getElementById('host-build-pane')
      const hostReadonly = document.getElementById('host-readonly')
      const botRoot = document.getElementById('bot-root')
      const header = document.getElementById('embedded-header')
      const portalHost = document.getElementById('portal-host')

      const botRect = botRoot.getBoundingClientRect()
      const portalRect = portalHost.getBoundingClientRect()
      const headerStyle = getComputedStyle(header)
      const portalStyle = getComputedStyle(portalHost)
      const botLightSurface = getComputedStyle(botRoot).getPropertyValue('--surface-canvas').trim()
      const botLightAlert = getComputedStyle(botRoot).getPropertyValue('--question-alert').trim()

      const overlayPositions = {}
      for (const id of [
        'probe-spotlight-backdrop',
        'probe-office-panel-wrap',
        'probe-question-overlay',
        'probe-sticker-overlay',
        'probe-thread-overlay',
        'probe-copy-overlay',
        'probe-select-menu',
        'probe-file-menu',
        'probe-ambient-island',
      ]) {
        const el = document.getElementById(id)
        overlayPositions[id] = getComputedStyle(el).position
      }

      const containerUnitChecks = {
        spotlightMaxH: getComputedStyle(document.getElementById('probe-spotlight-dialog')).maxHeight,
        shortcutsMaxH: getComputedStyle(document.getElementById('probe-shortcuts-dialog')).maxHeight,
        quicklookH: getComputedStyle(document.getElementById('probe-quicklook-dialog')).height,
        stickerPickerH: getComputedStyle(document.getElementById('probe-sticker-picker')).height,
        appMenuMaxH: getComputedStyle(document.getElementById('probe-app-menu')).maxHeight,
        spotlightChildPointerEvents: getComputedStyle(document.getElementById('probe-spotlight-backdrop')).pointerEvents,
      }

      // Toggle embedded root to dark mode and verify host document remains untouched
      botRoot.dataset.shellTheme = 'dark'
      botRoot.dataset.theme = 'black'
      const botDarkSurface = getComputedStyle(botRoot).getPropertyValue('--surface-canvas').trim()
      const botDarkAlert = getComputedStyle(botRoot).getPropertyValue('--question-alert').trim()

      return {
        htmlLeakedTokens: {
          surfaceCanvas: htmlStyle.getPropertyValue('--surface-canvas').trim(),
          bg: htmlStyle.getPropertyValue('--bg').trim(),
          fg: htmlStyle.getPropertyValue('--fg').trim(),
          accent: htmlStyle.getPropertyValue('--accent').trim(),
          questionAlert: htmlStyle.getPropertyValue('--question-alert').trim(),
          aexusVh: htmlStyle.getPropertyValue('--aexus-vh').trim(),
          aexusVw: htmlStyle.getPropertyValue('--aexus-vw').trim(),
        },
        hostPaneBg: getComputedStyle(hostPane).backgroundColor,
        hostReadonlyBg: getComputedStyle(hostReadonly).backgroundColor,
        botWidth: Math.round(botRect.width),
        botHeight: Math.round(botRect.height),
        portalWidth: Math.round(portalRect.width),
        portalHeight: Math.round(portalRect.height),
        portalPosition: portalStyle.position,
        portalOverflow: portalStyle.overflow,
        portalPointerEvents: portalStyle.pointerEvents,
        headerPaddingLeft: headerStyle.paddingLeft,
        headerPaddingRight: headerStyle.paddingRight,
        headerAppRegion: headerStyle.getPropertyValue('-webkit-app-region').trim(),
        botLightSurface,
        botLightAlert,
        botDarkSurface,
        botDarkAlert,
        htmlSurfaceAfterDarkToggle: getComputedStyle(document.documentElement)
          .getPropertyValue('--surface-canvas')
          .trim(),
        overlayPositions,
        containerUnitChecks,
      }
    })

    // 1. Zero :root token leakage onto <html data-aexus-embedded="true">
    assert.deepEqual(
      metrics.htmlLeakedTokens,
      {
        surfaceCanvas: '',
        bg: '',
        fg: '',
        accent: '',
        questionAlert: '',
        aexusVh: '',
        aexusVw: '',
      },
      `Expected zero :root token leakage on <html data-aexus-embedded="true">, got ${JSON.stringify(metrics.htmlLeakedTokens)}`,
    )
    assert.equal(metrics.htmlSurfaceAfterDarkToggle, '', 'Host <html> must remain free of tokens after dark toggle')
    assert.equal(metrics.hostPaneBg, 'rgb(0, 255, 0)', 'Sibling #host-build-pane --bg sentinel (#00ff00) must remain intact')
    assert.notEqual(
      metrics.hostReadonlyBg,
      'rgb(21, 32, 31)',
      'panels.css input[readonly] style must not leak onto sibling #host-build-pane input',
    )

    // 2. Collapse-safe container-type: size inside bounded 640x480 flex pane
    assert.equal(metrics.botWidth, 640, `Expected embedded .aexus-bot-root width === 640, got ${metrics.botWidth}`)
    assert.equal(metrics.botHeight, 480, `Expected embedded .aexus-bot-root height === 480 (no collapse), got ${metrics.botHeight}`)

    // 3. Scoped light/dark tokens on .aexus-bot-root
    assert.equal(metrics.botLightSurface, '#ffffff')
    assert.equal(metrics.botLightAlert, '#b4233f')
    assert.equal(metrics.botDarkSurface, '#141414')
    assert.equal(metrics.botDarkAlert, '#ffb7c5')

    // 4. Embedded toolbar normalization (12px padding, no 86px traffic-light gap, no-drag)
    assert.equal(metrics.headerPaddingLeft, '12px', `Expected embedded toolbar paddingLeft === 12px, got ${metrics.headerPaddingLeft}`)
    assert.equal(metrics.headerPaddingRight, '12px', `Expected embedded toolbar paddingRight === 12px, got ${metrics.headerPaddingRight}`)
    assert.equal(metrics.headerAppRegion, 'no-drag', `Expected embedded toolbar -webkit-app-region === no-drag, got ${metrics.headerAppRegion}`)

    // 5. Embedded .aexus-bot-portal-host & container-sized overlays (640x480 cqw/cqh, position: absolute)
    assert.equal(metrics.portalPosition, 'absolute')
    assert.equal(metrics.portalOverflow, 'hidden')
    assert.equal(metrics.portalPointerEvents, 'none')
    assert.equal(metrics.portalWidth, 640)
    assert.equal(metrics.portalHeight, 480)
    assert.equal(metrics.containerUnitChecks.spotlightChildPointerEvents, 'auto')

    for (const [id, pos] of Object.entries(metrics.overlayPositions)) {
      assert.equal(pos, 'absolute', `Expected ${id} position === absolute in embedded mode, got ${pos}`)
    }

    // 480px container height -> 480 - 108 = 372px, 480 - 100 = 380px, 480 - 48 = 432px, 480 - 40 = 440px, min(460, 480 - 20) = 460px
    assert.equal(metrics.containerUnitChecks.spotlightMaxH, '372px')
    assert.equal(metrics.containerUnitChecks.shortcutsMaxH, '380px')
    assert.equal(metrics.containerUnitChecks.quicklookH, '432px')
    assert.equal(metrics.containerUnitChecks.stickerPickerH, '440px')
    assert.equal(metrics.containerUnitChecks.appMenuMaxH, '460px')

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)
    pass('Headless Chromium embedded 640x480 sibling pane: zero collapse, zero :root leakage, 12px no-drag toolbar, absolute bounded portal host, and 100cqw/100cqh overlay sizing verified')
  } finally {
    await page.close().catch(() => {})
  }
}

async function runStandaloneFallbackAndWebModeSuite(browser) {
  const combinedStandaloneCss = BATCH_1_FILES.map(
    (name) => `/* === ${name} === */\n${fs.readFileSync(path.join(STYLES_DIR, name), 'utf8')}`,
  ).join('\n\n')

  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

  try {
    // Mount WITHOUT data-aexus-embedded="true", WITHOUT data-client-mode, and WITHOUT .aexus-bot-root
    // to verify standalone component test harnesses, WebGate, and desktopQuit keep full :root tokens.
    await page.route('https://seat-r7-07-standalone.test/', (route) =>
      route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html>
<html>
<head>
  <style id="aexus-standalone-batch1-styles">${combinedStandaloneCss}</style>
</head>
<body>
  <div id="harness-root">
    <div id="standalone-conv-dialog" class="conversation-dialog"></div>
    <div id="standalone-quit-notice" class="desktop-quit-notice"><div class="desktop-quit-card"><strong>Saving</strong><p>Details</p></div></div>
    <div id="standalone-portal" class="aexus-bot-portal-host">
      <div id="standalone-spotlight" class="spotlight-backdrop"></div>
    </div>
  </div>
</body>
</html>`,
      }),
    )

    await page.goto('https://seat-r7-07-standalone.test/')

    const standaloneMetrics = await page.evaluate(() => {
      const rootEl = document.documentElement
      const lightCanvas = getComputedStyle(rootEl).getPropertyValue('--surface-canvas').trim()
      const lightFg = getComputedStyle(rootEl).getPropertyValue('--fg').trim()
      const lightAlert = getComputedStyle(rootEl).getPropertyValue('--question-alert').trim()
      const portalPos = getComputedStyle(document.getElementById('standalone-portal')).position
      const spotlightPos = getComputedStyle(document.getElementById('standalone-spotlight')).position
      const quitPos = getComputedStyle(document.getElementById('standalone-quit-notice')).position

      // Switch to html[data-client-mode="web"] + dark shell theme + --web-vh: 500px
      rootEl.dataset.clientMode = 'web'
      rootEl.dataset.shellTheme = 'dark'
      rootEl.style.setProperty('--web-vh', '500px')

      const webDarkCanvas = getComputedStyle(rootEl).getPropertyValue('--surface-canvas').trim()
      const webDarkFg = getComputedStyle(rootEl).getPropertyValue('--fg').trim()
      const convHeight = getComputedStyle(document.getElementById('standalone-conv-dialog')).height

      return {
        lightCanvas,
        lightFg,
        lightAlert,
        portalPos,
        spotlightPos,
        quitPos,
        webDarkCanvas,
        webDarkFg,
        convHeight,
      }
    })

    assert.equal(standaloneMetrics.lightCanvas, '#ffffff', 'Standalone harness without data-client-mode must inherit light --surface-canvas on :root')
    assert.equal(standaloneMetrics.lightFg, '#111113', 'Standalone harness without data-client-mode must inherit --fg on :root')
    assert.equal(standaloneMetrics.lightAlert, '#b4233f', 'Standalone harness must inherit collaboration tokens on :root')
    assert.equal(standaloneMetrics.portalPos, 'fixed', 'Standalone .aexus-bot-portal-host must default to position: fixed')
    assert.equal(standaloneMetrics.spotlightPos, 'fixed', 'Standalone .spotlight-backdrop must resolve --aexus-overlay-pos to fixed')
    assert.equal(standaloneMetrics.quitPos, 'fixed', 'Standalone .desktop-quit-notice must use position: fixed')
    assert.equal(standaloneMetrics.webDarkCanvas, '#141414', 'html[data-client-mode="web"][data-shell-theme="dark"] must resolve dark tokens on :root')
    assert.equal(standaloneMetrics.webDarkFg, '#f4f4f5')
    // workbench.css: .conversation-dialog { height: calc(var(--aexus-vh, 100dvh) - 40px) } -> 500 - 40 = 460px
    assert.equal(standaloneMetrics.convHeight, '460px', `Expected --web-vh (500px) to cascade into --aexus-vh (500 - 40 = 460px), got ${standaloneMetrics.convHeight}`)

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)
    pass('Standalone component harness (no data-client-mode), html[data-client-mode="web"], WebGate/desktopQuit tokens, and --web-vh -> --aexus-vh cascade verified')
  } finally {
    await page.close().catch(() => {})
  }
}

let browser
try {
  await verifyStaticCssContracts()
  browser = await chromium.launch({
    headless: true,
    ...(process.env.AGENTS_BROWSER_CHANNEL
      ? { channel: process.env.AGENTS_BROWSER_CHANNEL }
      : process.platform === 'darwin' && !fs.existsSync(chromium.executablePath())
        ? { channel: 'chrome' }
        : {}),
  })
  await runEmbeddedIsolationAndCollapseGuardSuite(browser)
  await runStandaloneFallbackAndWebModeSuite(browser)
  console.log(`ALL SEAT R7-07 CHECKS PASSED (${checks.length} checks)`)
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
