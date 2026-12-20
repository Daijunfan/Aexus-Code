// Round 5 Seat 12 Regression Suite — Web Transport Resilience, PDF Windowing & Library/Workbench Parity
// Covers: R5-UI-01, R5-UI-02, R5-UI-03, R5-UI-08
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, _electron as electron, expect } from '@playwright/test'
import { WebSocketServer } from 'ws'
import { desktopExecutable } from './fixtures/desktop-app.mjs'
import { fixtureCore } from './fixtures/headless-core.mjs'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')
const require = createRequire(import.meta.url)
const webOnly = process.argv.includes('--web')

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r5-12] ${label}`)
}

function countLoc(relPath) {
  const full = path.join(root, relPath)
  assert.ok(fs.existsSync(full), `Expected file to exist: ${relPath}`)
  const raw = fs.readFileSync(full, 'utf8')
  const parts = raw.split(/\r?\n/)
  return raw.endsWith('\n') ? parts.length - 1 : parts.length
}

/** Build a deterministic multi-page valid PDF 1.4 binary without external tools. */
function buildMultiPagePdfBytes(numPages = 20) {
  const objects = new Map()
  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>')
  const kids = []
  let nextObjId = 3
  const fontObjId = nextObjId++
  objects.set(fontObjId, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')

  for (let p = 1; p <= numPages; p++) {
    const pageId = nextObjId++
    const contentId = nextObjId++
    kids.push(`${pageId} 0 R`)
    const streamBody = `BT /F1 24 Tf 72 700 Td (Seat 12 PDF Page ${p} of ${numPages}) Tj ET`
    objects.set(
      contentId,
      `<< /Length ${Buffer.byteLength(streamBody, 'utf8')} >>\nstream\n${streamBody}\nendstream`,
    )
    objects.set(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    )
  }
  objects.set(2, `<< /Type /Pages /Count ${numPages} /Kids [ ${kids.join(' ')} ] >>`)

  const maxId = nextObjId - 1
  const chunks = ['%PDF-1.4\n']
  const offsets = [0]
  let offset = Buffer.byteLength(chunks[0], 'utf8')

  for (let id = 1; id <= maxId; id++) {
    offsets[id] = offset
    const block = `${id} 0 obj\n${objects.get(id)}\nendobj\n`
    chunks.push(block)
    offset += Buffer.byteLength(block, 'utf8')
  }

  const xrefOffset = offset
  const xrefLines = [`xref\n0 ${maxId + 1}\n`, '0000000000 65535 f \n']
  for (let id = 1; id <= maxId; id++) {
    xrefLines.push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`)
  }
  xrefLines.push(`trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`)
  chunks.push(...xrefLines)
  return Buffer.from(chunks.join(''), 'utf8')
}

async function freePort() {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

function runStaticContractAudit() {
  const mdLoc = countLoc('src/renderer/src/library/LibraryFilePreviewMarkdown.tsx')
  assert.ok(mdLoc <= 200, `LibraryFilePreviewMarkdown.tsx must stay <= 200 LOC (got ${mdLoc})`)
  const qlLoc = countLoc('src/renderer/src/library/LibraryQuickLookSidebar.tsx')
  assert.ok(qlLoc <= 750, `LibraryQuickLookSidebar.tsx must stay <= 750 LOC (got ${qlLoc})`)

  for (const relPath of [
    'src/renderer/src/library/LibraryFilePreviewMarkdown.tsx',
    'src/renderer/src/library/LibraryQuickLookSidebar.tsx',
  ]) {
    const src = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.doesNotMatch(src, /target\s*=\s*['"]_blank['"]/, `${relPath} must not render target="_blank"`)
    assert.doesNotMatch(src, /\bwindow\.open\s*\(/, `${relPath} must not invoke window.open directly`)
    assert.match(src, /\bapi\.openExternal\s*\(/, `${relPath} must route safe links via api.openExternal(...)`)
  }

  for (const relPath of [
    'src/renderer/src/components/EmployeeWorkbench.tsx',
    'src/renderer/src/components/ConversationWorkspace.tsx',
  ]) {
    const src = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.match(
      src,
      /revealAvailable\s*=\s*\{\s*api\.mode\s*!==\s*['"]web['"]\s*\}/,
      `${relPath} must pass revealAvailable={api.mode !== 'web'} to FileWorkspace`,
    )
  }

  const docViewerSrc = fs.readFileSync(
    path.join(root, 'src/renderer/src/library/LibraryDocumentViewer.tsx'),
    'utf8',
  )
  assert.doesNotMatch(docViewerSrc, /\b100vh\b/, 'LibraryDocumentViewer.tsx must not use raw 100vh')
  assert.match(
    docViewerSrc,
    /calc\(var\(--web-vh,\s*100dvh\)\s*-\s*140px\)/,
    'LibraryDocumentViewer.tsx must use calc(var(--web-vh, 100dvh) - 140px)',
  )
  assert.match(
    docViewerSrc,
    /\bdownloadWebAsset\b/,
    'LibraryDocumentViewer.tsx must route --web /api/download through transport.ts downloadWebAsset',
  )

  const archOut = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report cycles: []')

  pass('Static LOC, target="_blank" removal, revealAvailable parity, --web-vh, and cycles: [] verified')
}

function createHarnessAssetPlugins() {
  return [
    {
      name: 'seat-r5-12-assets',
      setup(b) {
        // Inline real pdf.worker.mjs as a Blob URL so pdfjs-dist renders real PDF pages in headless Chromium
        b.onResolve({ filter: /pdf\.worker\.mjs\?url$/ }, () => ({
          path: require.resolve('pdfjs-dist/build/pdf.worker.mjs'),
          namespace: 'pdf-worker-blob',
        }))
        b.onLoad({ filter: /.*/, namespace: 'pdf-worker-blob' }, (args) => {
          const workerCode = fs.readFileSync(args.path, 'utf8')
          return {
            contents: `
              const blob = new Blob([${JSON.stringify(workerCode)}], { type: 'text/javascript' });
              export default URL.createObjectURL(blob);
            `,
            loader: 'js',
          }
        })
        b.onResolve({ filter: /\?(url|worker)$/ }, (args) => ({
          path: args.path,
          namespace: 'stub-url',
        }))
        b.onLoad({ filter: /.*/, namespace: 'stub-url' }, () => ({
          contents: 'export default "data:text/javascript,"',
          loader: 'js',
        }))
      },
    },
  ]
}

async function runMarkdownLinksWorkbenchAndPdfSuite() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r5-12-ui-'))
  let browser
  try {
    const pdfBytes = buildMultiPagePdfBytes(20)
    const pdfBase64 = pdfBytes.toString('base64')

    const styles = [
      ...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
    ]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { setInterfaceLanguage } from './i18n'
      import { syncAppStore } from './state/appStore'
      import { renderInspectorMarkdown } from './library/LibraryFilePreviewMarkdown'
      import { renderQuickLookMarkdown } from './library/LibraryQuickLookSidebar'
      import { LibraryDocumentViewer } from './library/LibraryDocumentViewer'
      import { EmployeeWorkbench } from './components/EmployeeWorkbench'
      import { ConversationWorkspace } from './components/ConversationWorkspace'
      ${styles}

      setInterfaceLanguage('en')
      syncAppStore({
        revision: 1,
        sessions: [
          {
            id: 'emp-1',
            title: 'Engineer',
            role: 'Software Engineer',
            managementRole: 'employee',
            engine: 'codex',
            createdAt: 1,
          },
        ],
        preferences: {
          theme: 'white',
          shellTheme: 'light',
          language: 'en',
          explorerCollapsed: false,
          explorerTreeCollapsed: false,
          explorerWidth: 240,
        },
      })

      const mdSample = [
        '# External Link Hardening',
        '',
        'Safe: [Docs](https://example.com/r5/docs) and [HTTP](http://example.org/r5/plain) and [Mail](mailto:sec@example.com) and [Parens](https://en.wikipedia.org/wiki/PDF_(format)).',
        '',
        'Unsafe: [BadJS](javascript:alert(1)) and [BadFile](file:///etc/hosts) and [BadData](data:text/html,<svg/onload=alert(1)>).',
      ].join('\\n')

      function Harness() {
        const [stage, setStage] = useState('links')
        const [convOpen, setConvOpen] = useState(false)
        const [docTarget, setDocTarget] = useState({
          assetId: 'shared|handbook.pdf',
          assetRoot: 'shared',
          path: 'handbook.pdf',
          name: 'handbook.pdf',
          title: 'handbook.pdf',
          folderName: 'Shared Workspace',
          bytes: ${pdfBytes.length},
        })
        window.__setStage = setStage
        window.__setConvOpen = setConvOpen
        window.__setDocTarget = setDocTarget

        if (stage === 'links') {
          return (
            <div style={{ padding: 16 }}>
              <section id="ql-md">{renderQuickLookMarkdown(mdSample)}</section>
              <section id="insp-md">{renderInspectorMarkdown(mdSample)}</section>
            </div>
          )
        }
        if (stage === 'workbench') {
          return (
            <div style={{ height: '720px', display: 'flex' }}>
              <div id="emp-wb" style={{ flex: 1, minHeight: 0, display: 'flex' }}>
                <EmployeeWorkbench employee="emp-1" autoOpenTerminal={false} terminalReady={false} onAttachImage={() => {}}>
                  <div>Chat Pane</div>
                </EmployeeWorkbench>
              </div>
              {convOpen && <ConversationWorkspace conversation="group:grp-1" onClose={() => setConvOpen(false)} />}
            </div>
          )
        }
        if (stage === 'pdf') {
          return (
            <div className="library-view" style={{ height: '660px', display: 'flex', flexDirection: 'column' }}>
              <LibraryDocumentViewer target={docTarget} onBack={() => {}} />
            </div>
          )
        }
        return null
      }

      createRoot(document.getElementById('root')).render(<Harness />)
    `

    const outfile = path.join(temp, 'ui-harness.js')
    await build({
      stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
      bundle: true,
      outfile,
      jsx: 'automatic',
      plugins: createHarnessAssetPlugins(),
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

    // ---- 1. Desktop mode: Markdown link interception (left, Cmd, middle click), Workbench Finder visible, & 20-page PDF shared IO + eviction ----
    {
      const page = await browser.newPage({ viewport: { width: 1320, height: 860 } })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      const pageErrors = []
      const popups = []
      page.on('pageerror', (err) => pageErrors.push(err.message))
      page.on('popup', (p) => popups.push(p.url()))

      await page.route('https://seat-r5-12-desktop.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html data-theme="white" data-shell-theme="light"><body><div id="root"></div></body></html>',
        }),
      )
      await page.goto('https://seat-r5-12-desktop.test/')

      await page.evaluate((b64) => {
        window.__openExternalCalls = []
        window.__windowOpenCalls = []
        window.__ioCreatedCount = 0
        window.__ioDisconnectedCount = 0

        const NativeIO = window.IntersectionObserver
        window.IntersectionObserver = class SpyIntersectionObserver extends NativeIO {
          constructor(cb, opts) {
            super(cb, opts)
            window.__ioCreatedCount++
          }
          disconnect() {
            window.__ioDisconnectedCount++
            return super.disconnect()
          }
        }

        window.open = (...args) => {
          window.__windowOpenCalls.push(args)
          return null
        }

        const pdfRaw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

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
            if (cmd === 'workspace.list' || cmd === 'conversation.file') {
              if (args.operation && args.operation !== 'list') return {}
              return {
                entries: [
                  {
                    name: 'notes.md',
                    path: 'notes.md',
                    directory: false,
                    symlink: false,
                    bytes: 128,
                    modifiedAt: Date.now(),
                    writable: true,
                  },
                ],
              }
            }
            if (cmd === 'conversation.workspace') {
              return {
                name: 'Engineering Group',
                root: '/tmp/group-1',
                storage: { kind: 'local', directory: '/tmp/group-1' },
                members: [],
              }
            }
            if (cmd === 'assets.file' && args.operation === 'chunk') {
              const offset = Number(args.offset || 0)
              const slice = pdfRaw.subarray(offset, offset + 262144)
              let binary = ''
              for (let i = 0; i < slice.length; i++) binary += String.fromCharCode(slice[i])
              return { data: btoa(binary), bytes: slice.length }
            }
            return {}
          },
        }
      }, pdfBase64)

      if (fs.existsSync(cssOut)) await page.addStyleTag({ path: cssOut })
      await page.addScriptTag({ path: outfile })

      // Verify both QuickLook (#ql-md) and PreviewMarkdown (#insp-md)
      for (const selector of ['#ql-md', '#insp-md']) {
        await page.evaluate(() => {
          window.__openExternalCalls = []
          window.__windowOpenCalls = []
        })
        const container = page.locator(selector)
        await expect(container.locator('a')).toHaveCount(4)

        const targets = await container.locator('a').evaluateAll((els) => els.map((a) => a.getAttribute('target')))
        assert.deepEqual(targets, [null, null, null, null], `${selector} links must have no target attribute`)

        const unsafeSpans = await container.locator('span').evaluateAll((els) => els.map((s) => s.textContent))
        assert.deepEqual(unsafeSpans, ['BadJS', 'BadFile', 'BadData'], `${selector} must degrade unsafe schemes to <span>`)

        // Plain left-click
        await container.locator('a', { hasText: 'Docs' }).click()
        // Cmd/Meta-click (must NOT open popup or bypass openExternal)
        await container.locator('a', { hasText: 'HTTP' }).click({ modifiers: ['Meta'] })
        // Middle-click (button: 'middle' -> auxclick button 1, must NOT open popup)
        await container.locator('a', { hasText: 'Mail' }).click({ button: 'middle' })
        await container.locator('a', { hasText: 'Parens' }).click()

        // Unsafe spans do nothing
        await container.locator('span', { hasText: 'BadJS' }).click()
        await container.locator('span', { hasText: 'BadFile' }).click()
        await container.locator('span', { hasText: 'BadData' }).click()

        assert.equal(page.url(), 'https://seat-r5-12-desktop.test/')
        const audit = await page.evaluate(() => ({
          ext: window.__openExternalCalls,
          winOpen: window.__windowOpenCalls,
        }))
        assert.deepEqual(audit.ext, [
          'https://example.com/r5/docs',
          'http://example.org/r5/plain',
          'mailto:sec@example.com',
          'https://en.wikipedia.org/wiki/PDF_(format)',
        ])
        assert.deepEqual(audit.winOpen, [])
        assert.deepEqual(popups, [])
      }
      pass('R5-UI-01: QuickLook & PreviewMarkdown intercept left/Cmd/middle clicks via api.openExternal with 0 target="_blank" bypasses and block unsafe schemes')

      // Desktop Workbench & ConversationWorkspace MUST show "Open current folder in Finder"
      await page.evaluate(() => window.__setStage('workbench'))
      await expect(page.locator('#emp-wb .file-row')).toHaveCount(1)
      await expect(page.locator('#emp-wb').getByRole('button', { name: 'Open current folder in Finder' })).toHaveCount(1)
      await page.locator('#emp-wb .file-row').first().hover()
      await page.locator('#emp-wb .file-row-more-trigger').first().click()
      await expect(page.getByRole('menuitem', { name: 'Open in Finder' })).toHaveCount(1)
      await page.keyboard.press('Escape')

      await page.evaluate(() => window.__setConvOpen(true))
      const desktopConv = page.locator('section.conversation-workspace')
      await expect(desktopConv.locator('.file-row')).toHaveCount(1)
      await expect(desktopConv.getByRole('button', { name: 'Open current folder in Finder' })).toHaveCount(1)
      await desktopConv.locator('.file-row').first().hover()
      await desktopConv.locator('.file-row-more-trigger').first().click()
      await expect(page.getByRole('menuitem', { name: 'Open in Finder' })).toHaveCount(1)
      await page.keyboard.press('Escape')
      await page.evaluate(() => window.__setConvOpen(false))

      // Switch to 20-page PDF viewer and verify single IntersectionObserver + offscreen canvas eviction + scroll currentPage
      await page.evaluate(() => {
        window.__ioCreatedCount = 0
        window.__setStage('pdf')
      })

      const viewer = page.locator('[data-library-document-viewer="true"]')
      await expect(viewer.locator('[data-pdf-page]')).toHaveCount(20, { timeout: 15000 })
      await expect(viewer.locator('[data-pdf-page-indicator="true"]')).toHaveText('1 / 20')

      // Wait for page 1 canvas to finish rendering
      await expect
        .poll(() =>
          viewer.locator('[data-pdf-page="1"] canvas').evaluate((c) => c.width > 0 && c.height > 0),
        )
        .toBe(true)

      const initialPdfAudit = await page.evaluate(() => {
        const canvases = [...document.querySelectorAll('[data-pdf-page]')]
        const allocated = canvases
          .filter((el) => {
            const c = el.querySelector('canvas')
            return c && (c.width > 0 || c.height > 0)
          })
          .map((el) => Number(el.getAttribute('data-pdf-page')))
        const zeroedFar = canvases
          .filter((el) => Number(el.getAttribute('data-pdf-page')) >= 6)
          .every((el) => {
            const c = el.querySelector('canvas')
            return c && c.width === 0 && c.height === 0
          })
        return {
          ioCreatedCount: window.__ioCreatedCount,
          allocated,
          zeroedFar,
        }
      })

      assert.equal(
        initialPdfAudit.ioCreatedCount,
        1,
        `Expected exactly 1 shared IntersectionObserver across 20 PDF pages, got ${initialPdfAudit.ioCreatedCount}`,
      )
      assert.ok(initialPdfAudit.allocated.includes(1), 'Page 1 canvas must be rendered initially')
      assert.ok(
        initialPdfAudit.allocated.length <= 5,
        `Initial allocated PDF canvases must stay bounded (<= 5), got ${JSON.stringify(initialPdfAudit.allocated)}`,
      )
      assert.equal(initialPdfAudit.zeroedFar, true, 'Far offscreen pages (6..20) must have 0x0 canvas buffers')

      // Scroll workspace down to Page 14 and verify currentPage updates on scroll AND Page 1 & 2 canvases are evicted (0x0)!
      await viewer.locator('.library-inspect-workspace').evaluate((sc) => {
        const page14 = sc.querySelector('[data-pdf-page="14"]')
        page14.scrollIntoView({ behavior: 'instant', block: 'start' })
        sc.dispatchEvent(new Event('scroll'))
      })

      await expect
        .poll(() =>
          viewer
            .locator('[data-pdf-page-indicator="true"]')
            .textContent()
            .then((t) => Number((t || '').split('/')[0].trim())),
        )
        .toBeGreaterThanOrEqual(13)

      await expect
        .poll(() =>
          viewer.locator('[data-pdf-page="14"] canvas').evaluate((c) => c.width > 0 && c.height > 0),
        )
        .toBe(true)

      const midScrollPdfAudit = await page.evaluate(() => {
        const page1Canvas = document.querySelector('[data-pdf-page="1"] canvas')
        const page2Canvas = document.querySelector('[data-pdf-page="2"] canvas')
        const allocatedPages = [...document.querySelectorAll('[data-pdf-page]')]
          .filter((el) => {
            const c = el.querySelector('canvas')
            return c && (c.width > 0 || c.height > 0)
          })
          .map((el) => Number(el.getAttribute('data-pdf-page')))
        return {
          ioCreatedCount: window.__ioCreatedCount,
          page1Evicted: page1Canvas.width === 0 && page1Canvas.height === 0,
          page2Evicted: page2Canvas.width === 0 && page2Canvas.height === 0,
          allocatedPages,
        }
      })

      assert.equal(midScrollPdfAudit.ioCreatedCount, 1, 'Scrolling must not create extra IntersectionObservers')
      assert.equal(midScrollPdfAudit.page1Evicted, true, 'Offscreen Page 1 canvas must be evicted to 0x0')
      assert.equal(midScrollPdfAudit.page2Evicted, true, 'Offscreen Page 2 canvas must be evicted to 0x0')
      assert.ok(
        midScrollPdfAudit.allocatedPages.length <= 7,
        `Mid-scroll allocated PDF canvases must stay bounded (<= 7), got ${JSON.stringify(midScrollPdfAudit.allocatedPages)}`,
      )

      // Switch target to a video and verify maxHeight uses var(--web-vh, 100dvh)
      await page.evaluate(() => {
        window.__setDocTarget({
          assetId: 'shared|demo.mp4',
          assetRoot: 'shared',
          path: 'demo.mp4',
          name: 'demo.mp4',
          title: 'demo.mp4',
          kind: 'video',
          folderName: 'Shared Workspace',
          bytes: 64,
        })
      })
      const videoMaxHeight = await viewer.locator('video').evaluate((v) => v.style.maxHeight)
      assert.match(videoMaxHeight, /var\(--web-vh,\s*100dvh\)/, `Expected --web-vh on video maxHeight, got ${videoMaxHeight}`)
      assert.deepEqual(pageErrors, [])
      pass('R5-UI-08: LibraryDocumentViewer uses 1 shared IntersectionObserver, updates currentPage on scroll, evicts offscreen canvases to 0x0, and uses --web-vh')

      await page.close()
    }

    // ---- 2. `--web` mode: EmployeeWorkbench & ConversationWorkspace hide "Open in Finder" (`R5-UI-02`) ----
    {
      const webPage = await browser.newPage({ viewport: { width: 1320, height: 860 } })
      await webPage.emulateMedia({ reducedMotion: 'reduce' })
      const webErrors = []
      webPage.on('pageerror', (err) => webErrors.push(err.message))

      await webPage.route('https://seat-r5-12-web-wb.test/**', async (route) => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.pathname === '/api/bootstrap') {
          await route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, data: { csrf: 'csrf-1', server: { os: 'macos', hostname: 'host' } } }),
          })
          return
        }
        if (url.pathname === '/api/rpc') {
          const body = JSON.parse(req.postData() || '{}')
          if (body.cmd === 'workspace.list' || body.cmd === 'conversation.file') {
            await route.fulfill({
              contentType: 'application/json',
              body: JSON.stringify({
                ok: true,
                data: {
                  entries: [
                    {
                      name: 'notes.md',
                      path: 'notes.md',
                      directory: false,
                      symlink: false,
                      bytes: 128,
                      modifiedAt: Date.now(),
                      writable: true,
                    },
                  ],
                },
              }),
            })
            return
          }
          if (body.cmd === 'conversation.workspace') {
            await route.fulfill({
              contentType: 'application/json',
              body: JSON.stringify({
                ok: true,
                data: {
                  name: 'Engineering Group',
                  root: '/tmp/group-1',
                  storage: { kind: 'local', directory: '/tmp/group-1' },
                  members: [],
                },
              }),
            })
            return
          }
          await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, data: {} }) })
          return
        }
        await route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html data-client-mode="web" data-theme="white"><body><div id="root"></div></body></html>',
        })
      })

      await webPage.goto('https://seat-r5-12-web-wb.test/')
      // Inject window.agents with mode: 'web' before mounting harness so api.mode === 'web'
      await webPage.evaluate(() => {
        window.agents = {
          mode: 'web',
          platform: 'macos',
          filePath: () => '',
          rendererReady: () => {},
          onEvent: () => () => {},
          onUiRequest: () => () => {},
          answerUi: () => {},
          openExternal: async () => {},
          call: async (cmd) => {
            if (cmd === 'workspace.list' || cmd === 'conversation.file') {
              return {
                entries: [
                  {
                    name: 'notes.md',
                    path: 'notes.md',
                    directory: false,
                    symlink: false,
                    bytes: 128,
                    modifiedAt: Date.now(),
                    writable: true,
                  },
                ],
              }
            }
            if (cmd === 'conversation.workspace') {
              return {
                name: 'Engineering Group',
                root: '/tmp/group-1',
                storage: { kind: 'local', directory: '/tmp/group-1' },
                members: [],
              }
            }
            return {}
          },
        }
      })
      if (fs.existsSync(cssOut)) await webPage.addStyleTag({ path: cssOut })
      await webPage.addScriptTag({ path: outfile })
      await webPage.evaluate(() => window.__setStage('workbench'))

      // Wait for file rows to render in EmployeeWorkbench
      await expect(webPage.locator('#emp-wb .file-row')).toHaveCount(1)

      // Toolbar "Open current folder in Finder" MUST be absent in --web mode
      await expect(webPage.locator('#emp-wb').getByRole('button', { name: 'Open current folder in Finder' })).toHaveCount(0)

      // Row action menu in EmployeeWorkbench MUST omit "Open in Finder" while keeping "Download file"
      await webPage.locator('#emp-wb .file-row').first().hover()
      await webPage.locator('#emp-wb .file-row-more-trigger').first().click()
      await expect(webPage.getByRole('menuitem', { name: 'Download file' })).toHaveCount(1)
      await expect(webPage.getByRole('menuitem', { name: 'Open in Finder' })).toHaveCount(0)
      await webPage.keyboard.press('Escape')

      // Open ConversationWorkspace modal and verify toolbar & row menu omit "Open in Finder" in --web mode
      await webPage.evaluate(() => window.__setConvOpen(true))
      const webConv = webPage.locator('section.conversation-workspace')
      await expect(webConv.locator('.file-row')).toHaveCount(1)
      await expect(webConv.getByRole('button', { name: 'Open current folder in Finder' })).toHaveCount(0)
      await webConv.locator('.file-row').first().hover()
      await webConv.locator('.file-row-more-trigger').first().click()
      await expect(webPage.getByRole('menuitem', { name: 'Download file' })).toHaveCount(1)
      await expect(webPage.getByRole('menuitem', { name: 'Open in Finder' })).toHaveCount(0)
      await webPage.keyboard.press('Escape')

      assert.deepEqual(webErrors, [])
      pass('R5-UI-02: EmployeeWorkbench & ConversationWorkspace hide "Open in Finder" toolbar & row-menu actions in --web mode')
      await webPage.close()
    }
  } finally {
    await browser?.close().catch(() => {})
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

async function runWebTransportResilienceSuite() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r5-12-transport-'))
  const port = await freePort()
  let server, wss, browser
  const activeSockets = new Set()

  const serverMode = {
    bootstrapStatus: 200,
    logoutStatus: 200,
    downloadStatus: 200,
    wsBehavior: 'ready', // 'ready' | 'close-4000-once' | 'close-4000-always'
    ws4000SentOnce: false,
    wsConnectTimes: [],
    wsClientIds: [],
    bootstrapCount: 0,
    logoutCount: 0,
  }

  try {
    const styles = [
      ...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
    ]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const transportHarness = `
      import React, { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { setInterfaceLanguage } from './i18n'
      import { onPluginFlush } from './plugins'
      import { WebGate } from './web/Gate'
      import {
        getWebTransportDebugState,
        logoutWeb,
        reconnectWebNow,
      } from './web/transport'
      import { LibraryDocumentViewer } from './library/LibraryDocumentViewer'
      ${styles}

      setInterfaceLanguage('en')
      window.__transportTest = {
        getDebug: getWebTransportDebugState,
        logoutWeb,
        reconnectWebNow,
        registerFailingFlush() {
          return onPluginFlush(async () => {
            throw new Error('Simulated offline flush failure')
          })
        },
      }

      function AppUnderGate() {
        const [openPdf, setOpenPdf] = useState(false)
        window.__setOpenPdf = setOpenPdf
        return (
          <div data-testid="authed-workspace">
            <span>Authenticated Workspace Ready</span>
            {openPdf && (
              <div className="library-view" style={{ height: '500px', display: 'flex' }}>
                <LibraryDocumentViewer
                  target={{
                    assetId: 'shared|expired.pdf',
                    assetRoot: 'shared',
                    path: 'expired.pdf',
                    name: 'expired.pdf',
                    title: 'expired.pdf',
                    folderName: 'Shared',
                    bytes: 120,
                  }}
                  onBack={() => setOpenPdf(false)}
                />
              </div>
            )}
          </div>
        )
      }

      createRoot(document.getElementById('root')).render(
        <WebGate>
          <AppUnderGate />
        </WebGate>,
      )
    `

    const outfile = path.join(temp, 'transport-harness.js')
    await build({
      stdin: { contents: transportHarness, resolveDir: renderer, loader: 'tsx' },
      bundle: true,
      outfile,
      jsx: 'automatic',
      plugins: createHarnessAssetPlugins(),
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
    const bundleJs = fs.readFileSync(outfile, 'utf8')
    const bundleCss = fs.existsSync(cssOut) ? fs.readFileSync(cssOut, 'utf8') : ''

    wss = new WebSocketServer({ noServer: true })
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(
          `<!doctype html><html data-client-mode="web" data-theme="white"><head><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`,
        )
        return
      }
      if (url.pathname === '/bundle.js') {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
        res.end(bundleJs)
        return
      }
      if (url.pathname === '/bundle.css') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
        res.end(bundleCss)
        return
      }
      if (url.pathname === '/api/login') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, data: { csrf: 'csrf-token-1' } }))
        return
      }
      if (url.pathname === '/api/bootstrap') {
        serverMode.bootstrapCount++
        if (serverMode.bootstrapStatus !== 200) {
          res.writeHead(serverMode.bootstrapStatus, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: `Bootstrap ${serverMode.bootstrapStatus}` }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            data: { csrf: 'csrf-token-1', server: { os: 'macos', hostname: 'core-test' } },
          }),
        )
        return
      }
      if (url.pathname === '/api/logout') {
        serverMode.logoutCount++
        res.writeHead(serverMode.logoutStatus, { 'content-type': 'application/json' })
        res.end(
          serverMode.logoutStatus === 200
            ? JSON.stringify({ ok: true, data: {} })
            : JSON.stringify({ ok: false, error: 'Simulated server logout failure' }),
        )
        return
      }
      if (url.pathname === '/api/download') {
        if (serverMode.downloadStatus === 401) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Authentication expired' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/pdf' })
        res.end(buildMultiPagePdfBytes(2))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, data: {} }))
    })

    server.on('upgrade', (req, sock, head) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
      wss.handleUpgrade(req, sock, head, (ws) => {
        activeSockets.add(ws)
        ws.on('close', () => activeSockets.delete(ws))
        serverMode.wsConnectTimes.push(Date.now())
        serverMode.wsClientIds.push(url.searchParams.get('client') || '')

        if (serverMode.wsBehavior === 'close-4000-once' && !serverMode.ws4000SentOnce) {
          serverMode.ws4000SentOnce = true
          ws.close(4000, 'Client already connected')
          return
        }
        if (serverMode.wsBehavior === 'close-4000-always') {
          ws.close(4000, 'Client already connected')
          return
        }
        ws.send(JSON.stringify({ type: 'ready', seq: 5, epoch: 'epoch-1' }))
      })
    })

    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))

    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
    })
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    // ---- 3A. Single WS `4000` conflict rotates clientId with jittered backoff (NOT 0ms synchronous connect) ----
    serverMode.wsBehavior = 'close-4000-once'
    await page.goto(`http://127.0.0.1:${port}/`)
    await expect(page.locator('[data-testid="authed-workspace"]')).toBeVisible({ timeout: 10000 })
    await expect
      .poll(() => page.evaluate(() => window.__transportTest.getDebug().connected), { timeout: 5000 })
      .toBe(true)

    assert.equal(serverMode.wsClientIds.length, 2, 'Expected 1 initial WS + 1 rotated WS after 4000')
    assert.notEqual(serverMode.wsClientIds[0], serverMode.wsClientIds[1], '4000 must rotate clientId')
    const deltaMs = serverMode.wsConnectTimes[1] - serverMode.wsConnectTimes[0]
    assert.ok(deltaMs >= 180, `4000 rotation must apply jittered backoff (>= 180ms), got ${deltaMs}ms`)
    assert.equal(
      await page.evaluate(() => window.__transportTest.getDebug().conflictRotateAttempt),
      0,
      'conflictRotateAttempt must reset to 0 upon ready',
    )
    pass(`R5-UI-03a: WS close 4000 rotates clientId with jittered backoff (${deltaMs}ms) and resets counter on ready`)

    // ---- 3B. Repeated WS `4000` storm trips loop guard instead of spinning forever ----
    serverMode.wsConnectTimes.length = 0
    serverMode.wsBehavior = 'close-4000-always'
    // Override setTimeout only for >= 200ms transport timers? No need: let's test probeAndConnect first, or fast-forward!
    // Actually we can test probeAndConnect transient 503 failure right now cleanly!

    // ---- 3B. `probeAndConnect()` on transient `/api/bootstrap` 503 calls `scheduleReconnect()` without blind `connect()` ----
    serverMode.wsBehavior = 'ready'
    serverMode.bootstrapStatus = 503
    const wsCountBeforeDrop = serverMode.wsClientIds.length
    for (const ws of [...activeSockets]) ws.terminate()

    await expect
      .poll(() => page.evaluate(() => window.__transportTest.getDebug().connected), { timeout: 5000 })
      .toBe(false)

    const bootstrapsBeforeOnline = serverMode.bootstrapCount
    await page.evaluate(() => window.__transportTest.reconnectWebNow())
    await expect.poll(() => serverMode.bootstrapCount).toBeGreaterThan(bootstrapsBeforeOnline)
    await new Promise((r) => setTimeout(r, 150))

    assert.equal(
      serverMode.wsClientIds.length,
      wsCountBeforeDrop,
      'probeAndConnect() MUST NOT call connect() when /api/bootstrap fails with 503',
    )
    const afterFailedProbe = await page.evaluate(() => window.__transportTest.getDebug())
    assert.equal(afterFailedProbe.authenticated, true, 'Transient 503 must keep authenticated === true')
    assert.equal(afterFailedProbe.hasPendingRetry, true, 'Transient 503 must scheduleReconnect()')
    assert.ok(afterFailedProbe.reconnectAttempt >= 1, 'Transient 503 must increment reconnectAttempt')

    // Restore /api/bootstrap -> 200 and trigger reconnectWebNow()
    serverMode.bootstrapStatus = 200
    await page.evaluate(() => window.__transportTest.reconnectWebNow())
    await expect
      .poll(() => page.evaluate(() => window.__transportTest.getDebug().connected), { timeout: 5000 })
      .toBe(true)
    pass('R5-UI-03b: probeAndConnect() skips blind connect() on transient /api/bootstrap 503 and schedules backoff reconnect')

    // ---- 3C. Repeated WS `4000` loop guard caps retries and halts infinite rotation ----
    // Temporarily cap transport setTimeout delays >= 200ms down to 15ms inside page so 6 backoff steps complete in <250ms!
    await page.evaluate(() => {
      const origSetTimeout = window.setTimeout.bind(window)
      window.__origSetTimeout = origSetTimeout
      window.setTimeout = (fn, ms, ...rest) => origSetTimeout(fn, typeof ms === 'number' && ms >= 200 ? 15 : ms, ...rest)
    })
    const wsBeforeLoop = serverMode.wsClientIds.length
    serverMode.wsBehavior = 'close-4000-always'
    for (const ws of [...activeSockets]) ws.close(4000, 'Client already connected')

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const d = window.__transportTest.getDebug()
            return !d.connected && !d.hasPendingRetry && d.conflictRotateAttempt >= 6
          }),
        { timeout: 5000 },
      )
      .toBe(true)

    const wsAfterGuardTripped = serverMode.wsClientIds.length - wsBeforeLoop
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(
      serverMode.wsClientIds.length - wsBeforeLoop,
      wsAfterGuardTripped,
      'Once 4000 loop guard trips, zero additional WebSocket connections may be opened automatically',
    )
    await page.evaluate(() => {
      if (window.__origSetTimeout) window.setTimeout = window.__origSetTimeout
    })

    // Recover manually when server stops returning 4000
    serverMode.wsBehavior = 'ready'
    await page.evaluate(() => window.__transportTest.reconnectWebNow())
    await expect
      .poll(() => page.evaluate(() => window.__transportTest.getDebug().connected), { timeout: 5000 })
      .toBe(true)
    pass(`R5-UI-03c: Repeated WS 4000 storm trips loop guard after ${wsAfterGuardTripped} rotations and recovers via reconnectWebNow()`)

    // ---- 3D. `LibraryDocumentViewer` `/api/download` HTTP `401` transitions `authenticated: false` ----
    serverMode.downloadStatus = 401
    await page.evaluate(() => window.__setOpenPdf(true))
    await expect(page.locator('.web-login-overlay .web-login input')).toBeVisible({ timeout: 5000 })
    const afterDownload401 = await page.evaluate(() => window.__transportTest.getDebug())
    assert.equal(afterDownload401.authenticated, false, '/api/download 401 must drop authenticated to false')
    assert.equal(afterDownload401.connected, false, '/api/download 401 must close connected state')
    pass('R5-UI-03d: LibraryDocumentViewer /api/download HTTP 401 resets authenticated = false and shows Web login gate')

    // ---- 3E. `logoutWeb()` clears local auth/socket/retry state in `finally` even when `flushPlugins` & `/api/logout` fail ----
    serverMode.downloadStatus = 200
    await page.evaluate(() => window.__setOpenPdf(false))
    await page.locator('.web-login input').fill('valid-control-token')
    await page.getByRole('button', { name: 'Enter workspace', exact: true }).click()
    await expect
      .poll(() => page.evaluate(() => window.__transportTest.getDebug().connected), { timeout: 5000 })
      .toBe(true)

    serverMode.logoutStatus = 500
    const logoutAudit = await page.evaluate(async () => {
      const offFlush = window.__transportTest.registerFailingFlush()
      try {
        await window.__transportTest.logoutWeb()
      } finally {
        offFlush()
      }
      return window.__transportTest.getDebug()
    })

    assert.equal(logoutAudit.authenticated, false, 'logoutWeb() must clear authenticated = false even on flush/HTTP failure')
    assert.equal(logoutAudit.connected, false, 'logoutWeb() must clear connected = false')
    assert.equal(logoutAudit.lastEventSeq, 0, 'logoutWeb() must reset lastEventSeq = 0')
    assert.equal(logoutAudit.hasPendingRetry, false, 'logoutWeb() must clear pending retry timers')
    await expect(page.locator('.web-login-overlay .web-login input')).toBeVisible({ timeout: 5000 })
    assert.deepEqual(pageErrors, [])
    pass('R5-UI-03e: logoutWeb() clears auth, socket, and retry timers in finally even when flushPlugins() throws and /api/logout returns 500')

    await page.close()
  } finally {
    await browser?.close().catch(() => {})
    for (const ws of [...activeSockets]) {
      try {
        ws.terminate()
      } catch {}
    }
    wss?.close()
    if (server) await new Promise((resolve) => server.close(resolve))
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

async function runHiddenDesktopSmokeCheck() {
  let f, app
  const pageErrors = []
  try {
    const application = process.env.AEXUS_BOT_TEST_APP
    f = await fixtureCore(
      application ? { AEXUS_BOT_BUILTIN_PLUGINS: path.join(application, 'Contents/Resources/plugins') } : {},
    )
    const core = async (cmd, args = {}) => {
      const r = await f.request(null, cmd, args)
      assert.ok(r.ok, `${cmd}: ${r.error}`)
      return r.data
    }
    await core('settings.set', { language: 'en' })
    const emp = await f.create('Seat12 Desktop Agent', 'Parity Lab')
    await core('workspace.write', { employee: emp.id, path: 'readme.md', content: '# Hello [Aexus](https://example.com)\n', create: true })
    await f.stop()

    const env = {
      ...f.env,
      AEXUS_BOT_HIDDEN: '1',
      AEXUS_BOT_WIDTH: '1320',
      AEXUS_BOT_HEIGHT: '860',
    }
    delete env.AEXUS_BOT_HEADLESS
    delete env.ELECTRON_RUN_AS_NODE

    app = await electron.launch({
      executablePath: application ? desktopExecutable(application) : require('electron'),
      args: application ? [] : [root],
      env,
    })
    const page = await app.firstWindow()
    page.setDefaultTimeout(20000)
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await expect(page.locator('.company-header')).toBeVisible({ timeout: 20000 })

    const windows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
    )
    assert.ok(
      windows.length > 0 && windows.every((w) => !w.visible && !w.focused),
      `Desktop BrowserWindows must remain strictly hidden and unfocused: ${JSON.stringify(windows)}`,
    )
    assert.deepEqual(pageErrors, [])
    pass('Hidden Electron BrowserWindow smoke check passed with 0 visible/focused windows')
  } finally {
    await app?.close().catch(() => {})
    await f?.close().catch(() => {})
  }
}

runStaticContractAudit()
await runMarkdownLinksWorkbenchAndPdfSuite()
await runWebTransportResilienceSuite()
if (!webOnly) {
  await runHiddenDesktopSmokeCheck()
}
console.log(`ALL SEAT-R5-12 CHECKS PASSED (${checks.length} checks)`)
