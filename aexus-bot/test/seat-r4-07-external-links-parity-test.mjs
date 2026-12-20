// Round 4 Seat 07 Regression Suite — Desktop External Links & `--web` Command Palette Parity (`R4-UI-01`, `R4-UI-02`):
// 1. Static, LOC Budget & Zero-Cycle Architecture Audit:
//    - RichMessageText.tsx (<= 750 LOC), ChannelNewsCard.tsx (<= 750 LOC), LibraryFilePreviewMarkdown.tsx (<= 200 LOC),
//      LibraryShelfEmptyState.tsx (<= 750 LOC), and GlobalCommandPalette.tsx (<= 480 LOC) stay within per-module budgets
//      and introduce 0 runtime cycles.
//    - Direct `window.open` absent from RichMessageText / ChannelNewsCard / LibraryFilePreviewMarkdown / LibraryShelfEmptyState
//      and `external.open` RPC absent from GlobalCommandPalette.tsx.
// 2. Desktop Transport Parity (`window.agents.openExternal`):
//    - `RichMessageText` routes `http:`, `https:`, `mailto:` to `api.openExternal` and blocks
//      `javascript:`, `file:`, `data:` in standalone mode without calling `window.open`.
//    - `LibraryFilePreviewMarkdown` (`renderInspectorMarkdown`) renders safe `http:`/`https:`/`mailto:` links with
//      `onClick` -> `e.preventDefault(); api.openExternal(...)` (0 `window.open` popups) and degrades unsafe
//      `javascript:`/`data:`/`file:` links to plain `<span>` text.
//    - `LibraryShelfEmptyState` (`LibrarySavedClipsStage` "View Original") invokes `api.openExternal` for `http(s):`
//      clip URLs and blocks `javascript:`/`file:`/`data:` clip URLs without calling `window.open`.
//    - `GlobalCommandPalette` `clip:open:` action invokes `api.openExternal` instead of `api.call('external.open', ...)`.
// 3. `--web` Client Transport Parity (`createWebApi()`):
//    - `GlobalCommandPalette` `clip:open:` opens the URL in the remote `--web` client browser via `api.openExternal`
//      (`window.open(..., '_blank', 'noopener,noreferrer')`) with zero `external.open` `/api/rpc` calls to Core.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r4-07] ${label}`)
}

function countLoc(relPath) {
  const full = path.join(root, relPath)
  assert.ok(fs.existsSync(full), `Expected file to exist: ${relPath}`)
  const raw = fs.readFileSync(full, 'utf8')
  const parts = raw.split(/\r?\n/)
  return raw.endsWith('\n') ? parts.length - 1 : parts.length
}

function runStaticAndBoundaryAudit() {
  const budgets = [
    ['src/renderer/src/chat/RichMessageText.tsx', 750],
    ['src/renderer/src/components/ChannelNewsCard.tsx', 750],
    ['src/renderer/src/library/LibraryFilePreviewMarkdown.tsx', 200],
    ['src/renderer/src/library/LibraryShelfEmptyState.tsx', 750],
    ['src/renderer/src/components/GlobalCommandPalette.tsx', 480],
  ]

  for (const [relPath, maxLoc] of budgets) {
    const loc = countLoc(relPath)
    assert.ok(loc <= maxLoc, `${relPath} has ${loc} LOC (must be <= ${maxLoc})`)
  }

  for (const relPath of [
    'src/renderer/src/chat/RichMessageText.tsx',
    'src/renderer/src/components/ChannelNewsCard.tsx',
    'src/renderer/src/library/LibraryFilePreviewMarkdown.tsx',
    'src/renderer/src/library/LibraryShelfEmptyState.tsx',
  ]) {
    const src = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.doesNotMatch(src, /\bwindow\.open\s*\(/, `${relPath} must not call window.open(...) directly`)
    assert.match(src, /\bapi\.openExternal\s*\(/, `${relPath} must route external links through api.openExternal(...)`)
  }

  const paletteSrc = fs.readFileSync(
    path.join(root, 'src/renderer/src/components/GlobalCommandPalette.tsx'),
    'utf8',
  )
  assert.doesNotMatch(
    paletteSrc,
    /['"]external\.open['"]/,
    'GlobalCommandPalette.tsx must not invoke server-side external.open RPC',
  )
  assert.match(
    paletteSrc,
    /\bapi\.openExternal\s*\(/,
    'GlobalCommandPalette.tsx must invoke client-aware api.openExternal(...)',
  )

  const archOut = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report cycles: []')

  pass('Static audit, LOC budgets, and zero-cycle architecture boundaries verified')
}

async function runHeadlessParitySuite() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r4-07-'))
  let browser
  try {
    const styles = [
      ...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
    ]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { setInterfaceLanguage } from './i18n'
      import { syncAppStore } from './state/appStore'
      import { RichMessageText } from './chat/RichMessageText'
      import { renderInspectorMarkdown } from './library/LibraryFilePreviewMarkdown'
      import { LibrarySavedClipsStage } from './library/LibraryShelfEmptyState'
      import { GlobalCommandPalette, warmCommandPaletteIndexes } from './components/GlobalCommandPalette'
      ${styles}

      setInterfaceLanguage('en')
      warmCommandPaletteIndexes()

      syncAppStore({
        revision: 1,
        sessions: [],
        preferences: {
          theme: 'white',
          shellTheme: 'light',
          language: 'en',
          keepBackgroundTasksRunning: true,
        },
      })

      const richMsgSample = [
        'Visit [Citation HTTPS](https://example.com/board/citation-1)',
        'or [Plain HTTP](http://example.org/plain-http)',
        'or [Team Mail](mailto:team@example.com).',
        'Blocked: [BadJS](javascript:alert(1)) [BadFile](file:///etc/passwd) [BadData](data:text/html,<script>alert(1)</script>).',
      ].join(' ')

      const markdownSample = [
        '# External Links Parity',
        '',
        'Read [Safe Docs](https://example.com/docs/guide) or email [Support](mailto:support@example.com) or visit [Wiki](https://en.wikipedia.org/wiki/Rust_(programming_language)).',
        '',
        'Blocked links: [EvilJS](javascript:alert(1)) and [EvilData](data:text/html,<script>alert(1)</script>) and [EvilFile](file:///etc/passwd).',
      ].join('\\n')

      const savedClips = [
        {
          id: 'clip-safe',
          conversation: 'channel:ch-1',
          title: 'Safe Release Post',
          snippet: 'Verified HTTPS link',
          url: 'https://example.com/releases/v0.58.1',
        },
        {
          id: 'clip-js',
          conversation: 'channel:ch-1',
          title: 'Unsafe JS Clip',
          snippet: 'Should be blocked',
          url: 'javascript:alert(1)',
        },
        {
          id: 'clip-file',
          conversation: 'channel:ch-1',
          title: 'Unsafe File Clip',
          snippet: 'Should be blocked',
          url: 'file:///etc/passwd',
        },
        {
          id: 'clip-data',
          conversation: 'channel:ch-1',
          title: 'Unsafe Data Clip',
          snippet: 'Should be blocked',
          url: 'data:text/html,<h1>xss</h1>',
        },
      ]

      function Harness() {
        const [paletteOpen, setPaletteOpen] = useState(false)
        const shelfScrollRef = useRef(null)
        window.__setPaletteOpen = setPaletteOpen

        return (
          <div style={{ padding: 16 }}>
            <section id="rich-msg-preview">
              <RichMessageText text={richMsgSample} stateKey="r4-07-rich" />
            </section>

            <section id="md-preview" data-inspector-md-preview="true">
              {renderInspectorMarkdown(markdownSample)}
            </section>

            <section id="saved-clips">
              <LibrarySavedClipsStage
                pageHeaderInfo={{ title: 'Saved Clips', subtitle: 'Parity harness' }}
                shelfScrollRef={shelfScrollRef}
                savedClips={savedClips}
                employeesById={new Map()}
              />
            </section>

            <GlobalCommandPalette
              open={paletteOpen}
              closing={false}
              onClose={() => {
                window.__paletteClosedCount = (window.__paletteClosedCount || 0) + 1
                setPaletteOpen(false)
              }}
              groups={[]}
              channels={[]}
              view={{ kind: 'messages', revision: 1 }}
              focusMode={false}
              onToggleFocusMode={() => {}}
              onOpenShortcuts={() => {}}
              onRefreshHosts={() => {}}
              act={async () => ({})}
            />
          </div>
        )
      }

      createRoot(document.getElementById('root')).render(<Harness />)
    `

    const outfile = path.join(temp, 'harness.js')
    await build({
      stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
      bundle: true,
      outfile,
      jsx: 'automatic',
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

    const cssOut = outfile.replace(/\.js$/, '.css')

    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
    })

    // ---- Scenario 1: Desktop mode (`window.agents` preload bridge active, `window.open` denied) ----
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      const pageErrors = []
      page.on('pageerror', (err) => pageErrors.push(err.message))

      await page.route('https://seat-r4-07-desktop.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html data-theme="white" data-shell-theme="light"><body><div id="root"></div></body></html>',
        }),
      )
      await page.goto('https://seat-r4-07-desktop.test/')

      await page.evaluate(() => {
        window.__openExternalCalls = []
        window.__rpcCalls = []
        window.__windowOpenCalls = []
        window.open = (...args) => {
          window.__windowOpenCalls.push(args)
          return null
        }
        window.agents = {
          mode: 'desktop',
          platform: 'macos',
          filePath: () => '',
          rendererReady: () => {},
          onEvent: () => () => {},
          onUiRequest: () => () => {},
          answerUi: () => {},
          openExternal: async (url) => {
            window.__openExternalCalls.push(url)
          },
          call: async (cmd, args = {}) => {
            window.__rpcCalls.push({ cmd, args })
            return {}
          },
        }
      })

      if (fs.existsSync(cssOut)) await page.addStyleTag({ path: cssOut })
      await page.addScriptTag({ path: outfile })

      // 1A. RichMessageText safe URLs -> api.openExternal, unsafe schemes blocked
      const richMsg = page.locator('#rich-msg-preview')
      await expect(richMsg.locator('a.aexus-inline-link.is-external')).toHaveCount(3)
      assert.equal(await richMsg.locator('a[href^="javascript:"], a[href^="file:"], a[href^="data:"]').count(), 0)
      await richMsg.locator('a', { hasText: 'Citation HTTPS' }).click()
      await richMsg.locator('a', { hasText: 'Plain HTTP' }).click()
      await richMsg.locator('a', { hasText: 'Team Mail' }).click()
      await richMsg.locator('span', { hasText: 'BadJS' }).click()
      await richMsg.locator('span', { hasText: 'BadFile' }).click()
      await richMsg.locator('span', { hasText: 'BadData' }).click()

      assert.deepEqual(
        await page.evaluate(() => ({
          ext: window.__openExternalCalls,
          popups: window.__windowOpenCalls,
        })),
        {
          ext: [
            'https://example.com/board/citation-1',
            'http://example.org/plain-http',
            'mailto:team@example.com',
          ],
          popups: [],
        },
        'RichMessageText must invoke api.openExternal for http/https/mailto and block unsafe schemes',
      )
      pass('RichMessageText invokes api.openExternal for safe URLs and blocks javascript:/file:/data:')

      // 1B. LibraryFilePreviewMarkdown links
      await page.evaluate(() => {
        window.__openExternalCalls = []
        window.__windowOpenCalls = []
      })

      const mdPreview = page.locator('#md-preview')
      await expect(mdPreview.locator('a')).toHaveCount(3)
      const anchorHrefs = await mdPreview.locator('a').evaluateAll((els) => els.map((a) => a.getAttribute('href')))
      assert.deepEqual(anchorHrefs, [
        'https://example.com/docs/guide',
        'mailto:support@example.com',
        'https://en.wikipedia.org/wiki/Rust_(programming_language)',
      ])

      // Unsafe schemes must render as <span>, never <a>
      const unsafeSpans = await mdPreview.locator('span').evaluateAll((els) => els.map((s) => s.textContent))
      assert.deepEqual(unsafeSpans, ['EvilJS', 'EvilData', 'EvilFile'])

      await mdPreview.locator('a', { hasText: 'Safe Docs' }).click()
      await mdPreview.locator('a', { hasText: 'Support' }).click()
      await mdPreview.locator('a', { hasText: 'Wiki' }).click()
      await mdPreview.locator('span', { hasText: 'EvilJS' }).click()
      await mdPreview.locator('span', { hasText: 'EvilData' }).click()
      await mdPreview.locator('span', { hasText: 'EvilFile' }).click()

      assert.equal(page.url(), 'https://seat-r4-07-desktop.test/', 'Clicking markdown links must preventDefault navigation')
      assert.deepEqual(
        await page.evaluate(() => ({
          ext: window.__openExternalCalls,
          popups: window.__windowOpenCalls,
        })),
        {
          ext: [
            'https://example.com/docs/guide',
            'mailto:support@example.com',
            'https://en.wikipedia.org/wiki/Rust_(programming_language)',
          ],
          popups: [],
        },
        'LibraryFilePreviewMarkdown must route safe links to api.openExternal and degrade unsafe links to inert <span>',
      )
      pass('LibraryFilePreviewMarkdown intercepts safe links via api.openExternal and degrades unsafe schemes to <span>')

      // 1C. LibraryShelfEmptyState ("View Original" on saved clips)
      await page.evaluate(() => {
        window.__openExternalCalls = []
        window.__windowOpenCalls = []
      })

      await page.locator('[data-clip-open-original="clip-safe"]').click()
      await page.locator('[data-clip-open-original="clip-js"]').click()
      await page.locator('[data-clip-open-original="clip-file"]').click()
      await page.locator('[data-clip-open-original="clip-data"]').click()

      assert.deepEqual(
        await page.evaluate(() => ({
          ext: window.__openExternalCalls,
          popups: window.__windowOpenCalls,
        })),
        {
          ext: ['https://example.com/releases/v0.58.1'],
          popups: [],
        },
        'LibrarySavedClipsStage View Original button must call api.openExternal for http(s) and block unsafe schemes',
      )
      pass('LibraryShelfEmptyState View Original button calls api.openExternal and blocks javascript:/file:/data:')

      // 1D. GlobalCommandPalette `clip:open:` in Desktop mode
      await page.evaluate(() => {
        window.__openExternalCalls = []
        window.__rpcCalls = []
        window.__windowOpenCalls = []
        window.__setPaletteOpen(true)
      })

      const dialog = page.locator('.spotlight-dialog')
      await expect(dialog).toBeVisible()
      const targetUrl = 'https://github.com/Daijunfan/Aexus-Bot'
      await dialog.locator('input[role="combobox"]').fill(targetUrl)
      const clipRow = dialog.locator(`[data-spotlight-item="clip:open:${targetUrl}"]`)
      await expect(clipRow).toBeVisible()
      await clipRow.click()
      await expect(dialog).toHaveCount(0)

      const paletteDesktopAudit = await page.evaluate(() => ({
        ext: window.__openExternalCalls,
        rpcCmds: window.__rpcCalls.map((c) => c.cmd),
        popups: window.__windowOpenCalls,
        closedCount: window.__paletteClosedCount,
      }))
      assert.deepEqual(paletteDesktopAudit.ext, [targetUrl])
      assert.equal(paletteDesktopAudit.rpcCmds.includes('external.open'), false)
      assert.deepEqual(paletteDesktopAudit.popups, [])
      assert.equal(paletteDesktopAudit.closedCount, 1)
      assert.deepEqual(pageErrors, [])
      pass('GlobalCommandPalette clip:open: action calls api.openExternal (not external.open RPC) in Desktop mode')

      await page.close()
    }

    // ---- Scenario 2: `--web` mode (`window.agents` absent -> `createWebApi()` opens on client browser) ----
    {
      const webPage = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      await webPage.emulateMedia({ reducedMotion: 'reduce' })
      const webErrors = []
      const rpcRequests = []
      webPage.on('pageerror', (err) => webErrors.push(err.message))

      await webPage.route('https://seat-r4-07-web.test/**', async (route) => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.pathname === '/api/rpc') {
          rpcRequests.push(JSON.parse(req.postData() || '{}'))
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, data: {} }) })
          return
        }
        await route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html data-theme="white" data-shell-theme="light"><body><div id="root"></div></body></html>',
        })
      })
      await webPage.goto('https://seat-r4-07-web.test/')

      await webPage.evaluate(() => {
        window.__windowOpenCalls = []
        window.open = (...args) => {
          window.__windowOpenCalls.push(args)
          return null
        }
      })

      if (fs.existsSync(cssOut)) await webPage.addStyleTag({ path: cssOut })
      await webPage.addScriptTag({ path: outfile })
      await webPage.evaluate(() => window.__setPaletteOpen(true))

      const dialog = webPage.locator('.spotlight-dialog')
      await expect(dialog).toBeVisible()
      const targetUrl = 'https://example.com/web-client-clipper'
      await dialog.locator('input[role="combobox"]').fill(targetUrl)
      const clipRow = dialog.locator(`[data-spotlight-item="clip:open:${targetUrl}"]`)
      await expect(clipRow).toBeVisible()
      await clipRow.click()
      await expect(dialog).toHaveCount(0)

      const webOpenCalls = await webPage.evaluate(() => window.__windowOpenCalls)
      assert.deepEqual(webOpenCalls, [[targetUrl, '_blank', 'noopener,noreferrer']])
      assert.equal(
        rpcRequests.some((r) => r.cmd === 'external.open'),
        false,
        '--web client must open links locally in client browser without calling Core external.open',
      )
      assert.deepEqual(webErrors, [])
      pass('GlobalCommandPalette clip:open: opens URL in remote --web client browser via createWebApi().openExternal')

      await webPage.close()
    }
  } finally {
    await browser?.close().catch(() => {})
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

runStaticAndBoundaryAudit()
await runHeadlessParitySuite()
console.log(`ALL SEAT-R4-07 CHECKS PASSED (${checks.length} checks)`)
