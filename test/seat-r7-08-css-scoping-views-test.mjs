// Round 7 Seat 08 Verification Suite — CSS Layer & Root Scoping Batch 2
// Covers: R7-CSS-02, R6-UI-05 across all 66 Batch 2 CSS files (65 styles/*.css + web/web.css)
// 1. Static audit across all 66 Batch 2 CSS files:
//    - Valid CSS (0 esbuild CSS loader warnings)
//    - Exact @layer wrapping (@layer surfaces for 4 surface files, @layer views for web/web.css + 61 view files)
//    - Across 65 styles/*.css: 0 bare :root / html / body selectors (only :is(.aexus-bot-root, :root:not([data-aexus-embedded="true"])) or .aexus-bot-root, 0 :has() in root guard),
//      0 raw 100vh, 0 raw vh/vw/100dvh/100vw outside --aexus-vh/--aexus-vw fallbacks, 0 raw position: fixed outside var(--aexus-overlay-pos, fixed).
//    - web/web.css: @layer views, 0 raw 100vh / 9vh / 8vw, and html[data-client-mode=web] :is(body, .aexus-bot-portal-host)>:is(...).
// 2. Headless Chromium container-containment, theme inheritance & zero :root leakage verification:
//    - Representative Batch 2 overlays/dialogs/views (.library-modal-backdrop, .message-workspace,
//      .group-editor-overlay, .voice-recorder-overlay, .messenger-menu, .channel-profile) mounted inside
//      .aexus-bot-root[data-host-mode="embedded"] > .aexus-bot-portal-host in a 620x440 pane beside a sibling host pane.
//    - Verifies position === 'absolute', strict 620x440 bounding-box containment, light/dark token switching,
//      zero :root token leakage on <html data-aexus-embedded="true">, and standalone --web portal-host zoom parity.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build, transform } from 'esbuild'
import { chromium } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const SURFACES_LAYER_FILES = [
  'product-density.css',
  'view-preferences.css',
  'workspace-chrome.css',
  'workspace-design.css',
]

const VIEWS_LAYER_STYLE_FILES = [
  'audio-playback.css',
  'avatar-surfaces.css',
  'board-engine.css',
  'bot-directory.css',
  'bot-native-manager.css',
  'bot-workers.css',
  'bots-command-craft.css',
  'channel-access.css',
  'channel-avatar.css',
  'channel-discussion.css',
  'channel-engines.css',
  'channel-posts.css',
  'channel-profile.css',
  'channels.css',
  'chats-skills.css',
  'composer-actions.css',
  'conversation-controls.css',
  'conversation-notice.css',
  'conversation-workspaces.css',
  'creation-forms.css',
  'emoji-picker.css',
  'employee-profile.css',
  'employee-workbench.css',
  'group-avatar.css',
  'group-cards.css',
  'group-chat.css',
  'group-hub.css',
  'group-message-layout.css',
  'group-settings.css',
  'group-stickers.css',
  'group-surfaces.css',
  'group-thread.css',
  'hub-bridge.css',
  'library-modals.css',
  'library-native.css',
  'math-formula.css',
  'message-categories.css',
  'message-collaboration.css',
  'message-identity.css',
  'message-management.css',
  'message-media-layout.css',
  'message-navigation.css',
  'message-polish.css',
  'message-send.css',
  'message-sorting.css',
  'message-surface.css',
  'message-viewport.css',
  'message-workspace.css',
  'messages.css',
  'messenger.css',
  'native-composer.css',
  'native-input-context.css',
  'rich-message-text.css',
  'runtime-settings.css',
  'settings-library-craft.css',
  'settings-schedules.css',
  'settings-studio.css',
  'shared-files.css',
  'storage-migration.css',
  'visual-cards.css',
  'voice-recorder.css',
]

const ALL_65_STYLE_FILES = [...SURFACES_LAYER_FILES, ...VIEWS_LAYER_STYLE_FILES].sort()
assert.equal(ALL_65_STYLE_FILES.length, 65, 'Batch 2 must inspect all 65 styles/*.css files')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r7-08-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

function pass(label) {
  console.log(`PASS [seat-r7-08] ${label}`)
}

function stripCommentsAndStrings(css) {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  return noComments.replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""')
}

let browser
try {
  // =========================================================================
  // 1. Static Audit Across All 66 Batch 2 Files
  // =========================================================================
  const surfaceSet = new Set(SURFACES_LAYER_FILES)

  for (const fileName of ALL_65_STYLE_FILES) {
    const relPath = `src/renderer/src/styles/${fileName}`
    const fullPath = path.join(ROOT, relPath)
    assert.ok(fs.existsSync(fullPath), `Missing CSS file ${relPath}`)
    const raw = fs.readFileSync(fullPath, 'utf8')

    const transformed = await transform(raw, { loader: 'css' })
    assert.equal(
      transformed.warnings.length,
      0,
      `${relPath} emitted esbuild CSS warnings: ${transformed.warnings.map((w) => w.text).join('; ')}`,
    )

    const expectedLayer = surfaceSet.has(fileName) ? 'surfaces' : 'views'
    assert.match(
      raw,
      new RegExp(`^\\s*@layer\\s+${expectedLayer}\\s*\\{`),
      `${relPath} must wrap its rules in @layer ${expectedLayer}`,
    )

    assert.equal(
      /:root\s*:not\([^)]*:has\(/.test(raw),
      false,
      `${relPath} must not use :has() inside :root scoping guards`,
    )

    // Strip comments/strings after verifying exact root guard spelling on raw text
    const rawWithoutScopedRoot = raw
      .split(':is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))')
      .join('__SCOPED_ROOT__')
    const clean = stripCommentsAndStrings(rawWithoutScopedRoot)

    assert.equal(/:root\b/.test(clean), false, `${relPath} must have 0 bare :root selectors`)
    assert.equal(/(?<![-\w.])html(?![-\w])/i.test(clean), false, `${relPath} must have 0 bare html selectors`)
    assert.equal(/(?<![-\w.])body(?![-\w])/i.test(clean), false, `${relPath} must have 0 bare body selectors`)
    assert.equal(/\b100vh\b/i.test(clean), false, `${relPath} must have 0 raw 100vh`)

    const cleanWithoutOverlayVar = clean.replace(
      /position\s*:\s*var\(\s*--aexus-overlay-pos\s*,\s*fixed\s*\)/gi,
      'position: __SCOPED_OVERLAY_POS__',
    )
    assert.equal(
      /position\s*:\s*fixed\b/i.test(cleanWithoutOverlayVar),
      false,
      `${relPath} must have 0 raw position: fixed outside var(--aexus-overlay-pos, fixed)`,
    )

    const cleanWithoutAllowedViewportFallbacks = cleanWithoutOverlayVar
      .replace(/var\(\s*--aexus-vh\s*,\s*var\(\s*--web-vh\s*,\s*100dvh\s*\)\s*\)/gi, '__SCOPED_VH__')
      .replace(/var\(\s*--aexus-vw\s*,\s*var\(\s*--web-vw\s*,\s*100vw\s*\)\s*\)/gi, '__SCOPED_VW__')
      .replace(/var\(\s*--aexus-vh\s*,\s*100dvh\s*\)/gi, '__SCOPED_VH__')
      .replace(/var\(\s*--aexus-vw\s*,\s*100vw\s*\)/gi, '__SCOPED_VW__')
    const leftoverViewport = cleanWithoutAllowedViewportFallbacks.match(/\b\d+(?:\.\d+)?(?:d|s|l)?v[hw]\b/gi)
    assert.equal(
      leftoverViewport,
      null,
      `${relPath} must have 0 raw vh/vw/100dvh/100vw outside --aexus-vh/--aexus-vw fallbacks (found: ${leftoverViewport?.join(', ')})`,
    )
  }

  // Audit 66th file: src/renderer/src/web/web.css
  const webCssPath = path.join(RENDERER, 'web/web.css')
  const webCssRaw = fs.readFileSync(webCssPath, 'utf8')
  const webTransformed = await transform(webCssRaw, { loader: 'css' })
  assert.equal(
    webTransformed.warnings.length,
    0,
    `web/web.css emitted esbuild CSS warnings: ${webTransformed.warnings.map((w) => w.text).join('; ')}`,
  )
  assert.match(webCssRaw, /^\s*@layer\s+views\s*\{/, 'web/web.css must be wrapped in @layer views')
  assert.doesNotMatch(webCssRaw, /^\s*@layer\s+surfaces\b/, 'web/web.css must NOT use @layer surfaces')
  assert.doesNotMatch(webCssRaw, /\b(100vh|9vh|8vw)\b/i, 'web/web.css must contain 0 raw 100vh / 9vh / 8vw')
  assert.ok(
    webCssRaw.includes('html[data-client-mode=web] :is(body, .aexus-bot-portal-host)>:is('),
    'web/web.css must target :is(body, .aexus-bot-portal-host) for --web portal zoom parity',
  )

  pass('Static audit passed across all 66 Batch 2 CSS files (@layer, root/html/body scoping, 0 raw vh/vw/fixed)')

  // =========================================================================
  // 2. Headless Chromium Container-Containment & Theme Isolation Check
  // =========================================================================
  const bundleDir = path.join(tempRoot, 'bundle')
  fs.mkdirSync(bundleDir, { recursive: true })

  const embedEntryCss = [
    `import './styles/tokens.css'`,
    `import './styles/themes.css'`,
    `import './styles/base.css'`,
    ...ALL_65_STYLE_FILES.map((f) => `import './styles/${f}'`),
  ].join('\n')

  const embedBundleOut = path.join(bundleDir, 'embed-batch2.js')
  await build({
    stdin: { contents: embedEntryCss, resolveDir: RENDERER, loader: 'ts' },
    bundle: true,
    outfile: embedBundleOut,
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
  const embedCssBundle = fs.readFileSync(embedBundleOut.replace(/\.js$/, '.css'), 'utf8')

  const webEntryCss = `${embedEntryCss}\nimport './web/web.css'\n`
  const webBundleOut = path.join(bundleDir, 'web-batch2.js')
  await build({
    stdin: { contents: webEntryCss, resolveDir: RENDERER, loader: 'ts' },
    bundle: true,
    outfile: webBundleOut,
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
  const webCssBundle = fs.readFileSync(webBundleOut.replace(/\.js$/, '.css'), 'utf8')

  browser = await chromium.launch({
    headless: true,
    ...(process.env.AGENTS_BROWSER_CHANNEL
      ? { channel: process.env.AGENTS_BROWSER_CHANNEL }
      : process.platform === 'darwin' && !fs.existsSync(chromium.executablePath())
        ? { channel: 'chrome' }
        : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } })

  // 2A. Embedded 620x440 container next to a sibling host pane
  await page.setContent(
    `<!doctype html>
    <html data-aexus-embedded="true">
      <head>
        <style>
          html, body { margin: 0; padding: 0; width: 1280px; height: 820px; background: #102030; }
          .host-shell { display: flex; flex-direction: row; align-items: flex-start; gap: 20px; padding: 24px; box-sizing: border-box; width: 1280px; height: 820px; }
          #host-sibling-pane { width: 560px; height: 440px; background: #1b2b3b; color: #e2e8f0; flex: none; }
          #host-embed-pane { width: 620px; height: 440px; display: flex; min-width: 0; min-height: 0; flex: none; }
        </style>
        <style id="aexus-embed-css"></style>
      </head>
      <body>
        <div class="host-shell">
          <div id="host-sibling-pane">Host Sibling View</div>
          <div id="host-embed-pane">
            <div id="bot-root" class="aexus-bot-root" data-host-mode="embedded" data-shell-theme="light" data-theme="white">
              <div style="flex:1;min-height:0;position:relative;overflow:hidden;padding:12px;">
                <section id="probe-channel-profile" class="channel-profile" style="height:360px;">
                  <div style="height:600px;">Channel Profile Content</div>
                </section>
              </div>
              <div id="portal-host" class="aexus-bot-portal-host">
                <div id="probe-library-backdrop" class="library-modal-backdrop">
                  <div id="probe-library-card" class="library-modal-card" role="dialog" aria-modal="true" style="padding:16px;">Library Modal</div>
                </div>
                <div id="probe-workspace-overlay" class="message-workspace-overlay">
                  <section id="probe-message-workspace" class="message-workspace" role="dialog" aria-modal="true">Workspace</section>
                </div>
                <div id="probe-group-overlay" class="group-editor-overlay">
                  <section id="probe-group-dialog" class="group-creation-dialog" role="dialog" aria-modal="true">Group Editor</section>
                </div>
                <div id="probe-voice-overlay" class="voice-recorder-overlay">
                  <section id="probe-voice-dialog" class="voice-recorder-dialog" role="dialog" aria-modal="true">Voice Recorder</section>
                </div>
                <div id="probe-messenger-menu" class="messenger-menu" style="left:16px;top:16px;">
                  <button type="button">Reply</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </body>
    </html>`,
  )
  await page.evaluate((cssText) => {
    document.getElementById('aexus-embed-css').textContent = cssText
  }, embedCssBundle)

  const embeddedReport = await page.evaluate(() => {
    const root = document.getElementById('bot-root')
    const sibling = document.getElementById('host-sibling-pane')
    const portal = document.getElementById('portal-host')
    const rootRect = root.getBoundingClientRect()
    const siblingRect = sibling.getBoundingClientRect()

    const overlayIds = [
      'probe-library-backdrop',
      'probe-workspace-overlay',
      'probe-group-overlay',
      'probe-voice-overlay',
      'probe-messenger-menu',
    ]
    const boundedIds = [
      'probe-library-backdrop',
      'probe-library-card',
      'probe-workspace-overlay',
      'probe-message-workspace',
      'probe-group-overlay',
      'probe-group-dialog',
      'probe-voice-overlay',
      'probe-voice-dialog',
      'probe-messenger-menu',
      'probe-channel-profile',
    ]

    const positions = {}
    for (const id of overlayIds) {
      positions[id] = getComputedStyle(document.getElementById(id)).position
    }

    const boxes = {}
    for (const id of boundedIds) {
      const r = document.getElementById(id).getBoundingClientRect()
      boxes[id] = {
        width: r.width,
        height: r.height,
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        withinRoot:
          r.left >= rootRect.left - 0.5 &&
          r.top >= rootRect.top - 0.5 &&
          r.right <= rootRect.right + 0.5 &&
          r.bottom <= rootRect.bottom + 0.5 &&
          r.width <= 620.5 &&
          r.height <= 440.5,
        overlapsSibling:
          r.left < siblingRect.right - 0.5 &&
          r.right > siblingRect.left + 0.5 &&
          r.top < siblingRect.bottom - 0.5 &&
          r.bottom > siblingRect.top + 0.5,
      }
    }

    const htmlStyle = getComputedStyle(document.documentElement)
    const rootLightBg = getComputedStyle(root).getPropertyValue('--bg').trim()
    const rootLightRipple = getComputedStyle(root).getPropertyValue('--tg-ripple-core').trim()
    const menuLightBg = getComputedStyle(document.getElementById('probe-messenger-menu')).backgroundColor

    // Toggle embedded root to dark theme
    root.setAttribute('data-shell-theme', 'dark')
    root.setAttribute('data-theme', 'midnight')

    const rootDarkBg = getComputedStyle(root).getPropertyValue('--bg').trim()
    const rootDarkRipple = getComputedStyle(root).getPropertyValue('--tg-ripple-core').trim()
    const menuDarkBg = getComputedStyle(document.getElementById('probe-messenger-menu')).backgroundColor

    return {
      rootWidth: rootRect.width,
      rootHeight: rootRect.height,
      portalPos: getComputedStyle(portal).position,
      positions,
      boxes,
      htmlLeakSurfaceCanvas: htmlStyle.getPropertyValue('--surface-canvas').trim(),
      htmlLeakRipple: htmlStyle.getPropertyValue('--tg-ripple-core').trim(),
      htmlBg: getComputedStyle(document.body).backgroundColor,
      rootLightBg,
      rootDarkBg,
      rootLightRipple,
      rootDarkRipple,
      menuLightBg,
      menuDarkBg,
    }
  })

  assert.equal(embeddedReport.rootWidth, 620, 'Embedded .aexus-bot-root must fill 620px width without collapse')
  assert.equal(embeddedReport.rootHeight, 440, 'Embedded .aexus-bot-root must fill 440px height without collapse')
  assert.equal(embeddedReport.portalPos, 'absolute', 'Embedded .aexus-bot-portal-host must use position: absolute')

  for (const [id, pos] of Object.entries(embeddedReport.positions)) {
    assert.equal(pos, 'absolute', `Embedded overlay #${id} must compute position === "absolute" (got "${pos}")`)
  }

  for (const [id, box] of Object.entries(embeddedReport.boxes)) {
    assert.ok(
      box.withinRoot,
      `Embedded surface #${id} must remain strictly inside 620x440 pane: ${JSON.stringify(box)}`,
    )
    assert.equal(
      box.overlapsSibling,
      false,
      `Embedded surface #${id} must never overlap sibling host pane: ${JSON.stringify(box)}`,
    )
    assert.ok(box.width > 0 && box.height > 0, `Embedded surface #${id} must render non-zero dimensions`)
  }

  assert.equal(
    embeddedReport.htmlLeakSurfaceCanvas,
    '',
    'html[data-aexus-embedded="true"] must have 0 leaked --surface-canvas token',
  )
  assert.equal(
    embeddedReport.htmlLeakRipple,
    '',
    'html[data-aexus-embedded="true"] must have 0 leaked --tg-ripple-core token from message-polish.css',
  )
  assert.equal(embeddedReport.htmlBg, 'rgb(16, 32, 48)', 'Host body background must remain untouched (#102030)')
  assert.ok(embeddedReport.rootLightBg.length > 0, 'Embedded root must resolve light --bg token')
  assert.ok(embeddedReport.rootDarkBg.length > 0, 'Embedded root must resolve dark --bg token')
  assert.notEqual(
    embeddedReport.rootLightBg,
    embeddedReport.rootDarkBg,
    'Switching embedded root theme light -> dark must update --bg token',
  )
  assert.notEqual(
    embeddedReport.rootLightRipple,
    embeddedReport.rootDarkRipple,
    'Switching embedded root theme light -> dark must update Batch 2 --tg-ripple-core token',
  )
  assert.notEqual(
    embeddedReport.menuLightBg,
    embeddedReport.menuDarkBg,
    'Switching embedded root theme light -> dark must update Batch 2 .messenger-menu surface color',
  )

  pass('Headless Chromium 620x440 embedded containment, position:absolute overlays, theme switching & 0 :root leakage verified')

  // 2B. Standalone --web mode portal-host & plugin-window viewport parity
  await page.setContent(
    `<!doctype html>
    <html data-client-mode="web" data-shell-theme="light" data-theme="white" style="--page-zoom: 1.25;">
      <head>
        <style>html, body { margin: 0; padding: 0; width: 100%; height: 100%; }</style>
        <style id="aexus-web-css"></style>
      </head>
      <body>
        <div class="aexus-bot-root" data-host-mode="standalone">
          <div id="web-plugin-probe" class="web-plugin-window"></div>
          <div class="aexus-bot-portal-host">
            <div id="web-portal-overlay" class="message-workspace-overlay">
              <section id="web-workspace" class="message-workspace" role="dialog" aria-modal="true">Web Workspace</section>
            </div>
          </div>
        </div>
      </body>
    </html>`,
  )
  await page.evaluate((cssText) => {
    document.getElementById('aexus-web-css').textContent = cssText
  }, webCssBundle)

  const webReport = await page.evaluate(() => {
    const overlay = document.getElementById('web-portal-overlay')
    const pluginWin = document.getElementById('web-plugin-probe')
    const overlayStyle = getComputedStyle(overlay)
    const pluginStyle = getComputedStyle(pluginWin)
    return {
      overlayPos: overlayStyle.position,
      overlayWidth: parseFloat(overlayStyle.width),
      overlayHeight: parseFloat(overlayStyle.height),
      pluginLeft: parseFloat(pluginStyle.left),
      pluginTop: parseFloat(pluginStyle.top),
    }
  })

  // Viewport is 1280x820, --page-zoom is 1.25 -> --web-vw = 1024px, --web-vh = 656px
  assert.equal(webReport.overlayPos, 'fixed', 'Standalone --web overlay must remain position: fixed')
  assert.ok(
    Math.abs(webReport.overlayWidth - 1024) <= 1,
    `Expected --web portal-host overlay width ~1024px (1280 / 1.25), got ${webReport.overlayWidth}`,
  )
  assert.ok(
    Math.abs(webReport.overlayHeight - 656) <= 1,
    `Expected --web portal-host overlay height ~656px (820 / 1.25), got ${webReport.overlayHeight}`,
  )
  assert.ok(
    Math.abs(webReport.pluginLeft - 1024 * 0.08) <= 1,
    `Expected .web-plugin-window left ~${1024 * 0.08}px, got ${webReport.pluginLeft}`,
  )
  assert.ok(
    Math.abs(webReport.pluginTop - 656 * 0.09) <= 1,
    `Expected .web-plugin-window top ~${656 * 0.09}px, got ${webReport.pluginTop}`,
  )

  pass('Standalone --web @layer views, .aexus-bot-portal-host zoom sizing & .web-plugin-window viewport parity verified')
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
