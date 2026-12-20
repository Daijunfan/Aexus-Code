// Round 6 Seat 13 Regression Suite — External Link `--web` Parity Sweep (`R6-UI-01`):
// 1. Static, LOC Budget & Zero-Cycle Architecture Audit:
//    - All 8 surviving Seat 13 components stay <= 750 LOC, contain zero `api.call('external.open', ...)`,
//      zero `target="_blank"`, and zero direct `window.open(...)`, and route safe schemes
//      (`http:`, `https:`, `mailto:`) via `api.openExternal(...)`.
//    - Entire `src/renderer/src/**` tree contains zero JSX `target="_blank"` attributes and zero
//      remaining `api.call('external.open', ...)` calls.
//    - `node test/architecture-boundaries-test.mjs` reports `cycles: []`.
// 2. Headless `--web` Browser Parity Across All 8 Surviving Components (`createWebApi().openExternal`):
//    - Clicking (and middle-clicking where applicable) external links in `RichMessageText`,
//      `MessageVisualCards`, `ChannelNewsCard`, `ChannelPostActions`, `ChannelSourcesDialog`,
//      `MessageLibrary`, `HubQuickPeekBody`, and `AgentApproval` invokes
//      `window.open(url, '_blank', 'noopener,noreferrer')` locally in the client browser
//      while sending ZERO `external.open` RPCs to Core and blocking `javascript:`/`data:`/`file:`.
// 3. Desktop Preload Bridge Parity (`window.agents.openExternal`):
//    - Verifies the same components invoke `window.agents.openExternal(url)` in Desktop mode
//      with zero `window.open` popups and zero `external.open` RPCs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { WebSocketServer } from 'ws'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')

const SEAT_13_COMPONENTS = [
  'src/renderer/src/chat/RichMessageText.tsx',
  'src/renderer/src/chat/MessageVisualCard.tsx',
  'src/renderer/src/components/ChannelNewsCard.tsx',
  'src/renderer/src/components/ChannelPostActions.tsx',
  'src/renderer/src/components/ChannelSourcesDialog.tsx',
  'src/renderer/src/components/MessageLibrary.tsx',
  'src/renderer/src/components/HubQuickPeekBody.tsx',
  'src/renderer/src/components/AgentApproval.tsx',
]

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r6-13] ${label}`)
}

function countLoc(relPath) {
  const full = path.join(root, relPath)
  assert.ok(fs.existsSync(full), `Expected file to exist: ${relPath}`)
  const raw = fs.readFileSync(full, 'utf8')
  const parts = raw.split(/\r?\n/)
  return raw.endsWith('\n') ? parts.length - 1 : parts.length
}

function collectRendererSourceFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectRendererSourceFiles(full))
    } else if (/\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

function runStaticAudit() {
  for (const relPath of SEAT_13_COMPONENTS) {
    const loc = countLoc(relPath)
    assert.ok(loc <= 750, `${relPath} has ${loc} LOC (must remain <= 750)`)
    const src = fs.readFileSync(path.join(root, relPath), 'utf8')
    assert.doesNotMatch(
      src,
      /['"]external\.open['"]/,
      `${relPath} must not invoke Core host external.open RPC`,
    )
    assert.doesNotMatch(
      src,
      /\btarget\s*=\s*['"]_blank['"]/,
      `${relPath} must not render target="_blank"`,
    )
    assert.doesNotMatch(
      src,
      /\bwindow\.open\s*\(/,
      `${relPath} must not call window.open(...) directly`,
    )
    assert.match(
      src,
      /\bapi\.openExternal\s*\(/,
      `${relPath} must route external links through api.openExternal(...)`,
    )
    assert.match(
      src,
      /mailto:/,
      `${relPath} must validate safe http:/https:/mailto: schemes`,
    )
  }

  const allRendererFiles = collectRendererSourceFiles(renderer)
  assert.ok(allRendererFiles.length > 50, 'Expected to scan renderer source tree')

  for (const absPath of allRendererFiles) {
    const relPath = path.relative(root, absPath).replace(/\\/g, '/')
    const src = fs.readFileSync(absPath, 'utf8')
    assert.doesNotMatch(
      src,
      /\btarget\s*=\s*['"]_blank['"]/,
      `${relPath} must not contain target="_blank"`,
    )
    assert.doesNotMatch(
      src,
      /\bapi\.call\s*(?:<[^>]*>)?\s*\(\s*['"]external\.open['"]/,
      `${relPath} must not call api.call('external.open', ...)`,
    )
  }

  const archOut = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report cycles: []')

  pass('Static audit across 8 surviving Seat 13 components, renderer tree target="_blank"/external.open sweep, and 0 cycles verified')
}

function createMockWebCoreServer(bundleJsPath, bundleCssPath) {
  const rpcCalls = []
  const now = 1_735_000_000_000

  const sources = [
    {
      id: 'src-1',
      plugin: 'x',
      locator: '@aexus_official',
      targetId: 'aexus_official',
      name: 'Aexus Official',
      authorUrl: 'https://x.com/aexus_official',
      enabled: true,
      pollSeconds: 3600,
      channelId: 'ch-x',
      createdAt: 1,
      updatedAt: 1,
    },
  ]

  const channels = [
    {
      id: 'ch-x',
      name: 'X Intelligence',
      kind: 'x',
      createdAt: 1,
      updatedAt: 1,
      adminIds: [],
      revision: 1,
    },
  ]

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    if (reqUrl.pathname === '/api/bootstrap') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          data: {
            csrf: 'seat-r6-13-csrf',
            server: { os: 'macos', hostname: 'seat-r6-13-core' },
          },
        }),
      )
      return
    }
    if (reqUrl.pathname === '/api/rpc' && req.method === 'POST') {
      let raw = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        raw += chunk
      })
      req.on('end', () => {
        const payload = JSON.parse(raw || '{}')
        rpcCalls.push(payload)
        let data = {}
        if (payload.cmd === 'channel.sources') {
          data = sources
        } else if (payload.cmd === 'channel.list') {
          data = channels
        } else if (payload.cmd === 'channel.subscription-status') {
          data = { collectors: [] }
        } else if (payload.cmd === 'messenger.search') {
          data = {
            total: 1,
            hasMore: false,
            messages: [
              {
                id: 'lib-msg-1',
                conversation: 'group:g-core',
                conversationTitle: 'Core Engineering',
                author: 'Junfan',
                role: 'user',
                text: 'Review https://github.com/Daijunfan/Aexus-Bot/pull/613 before merge',
                images: [],
                files: [],
                createdAt: now,
                preferences: {},
              },
            ],
          }
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, data }))
      })
      return
    }
    if (reqUrl.pathname === '/harness.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(fs.readFileSync(bundleJsPath))
      return
    }
    if (reqUrl.pathname === '/harness.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
      res.end(fs.existsSync(bundleCssPath) ? fs.readFileSync(bundleCssPath) : '')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      '<!doctype html><html data-theme="white" data-shell-theme="light"><head><link rel="stylesheet" href="/harness.css"></head><body><div id="root"></div><script src="/harness.js"></script></body></html>',
    )
  })

  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'ready', seq: 1, epoch: 'seat-r6-13-epoch' }))
    })
  })

  return {
    rpcCalls,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      return server.address().port
    },
    async close() {
      for (const client of wss.clients) {
        try {
          client.terminate()
        } catch {}
      }
      await new Promise((resolve) => wss.close(resolve))
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function runParitySuites() {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r6-13-'))
  process.env.AEXUS_BOT_HOME = path.join(tempHome, 'bot-home')
  fs.mkdirSync(process.env.AEXUS_BOT_HOME, { recursive: true })

  let browser
  let webServer
  try {
    const styles = [
      ...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
    ]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useEffect, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { api } from './api'
      import { initializeWeb } from './web/transport'
      import { setInterfaceLanguage } from './i18n'
      import { syncAppStore } from './state/appStore'
      import { MessengerProvider, useMessenger } from './components/useMessenger'
      import { RichMessageText } from './chat/RichMessageText'
      import { MessageVisualCards } from './chat/MessageVisualCard'
      import { ChannelNewsCard } from './components/ChannelNewsCard'
      import { ChannelSourcesDialog } from './components/ChannelSourcesDialog'
      import { MessageLibrary } from './components/MessageLibrary'
      import { HubQuickPeekBody } from './components/HubQuickPeekBody'
      import { AgentApproval } from './components/AgentApproval'
      ${styles}

      setInterfaceLanguage('en')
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

      const richMarkdown = [
        'Explore [Docs HTTPS](https://example.com/r6/rich-https),',
        '[Plain HTTP](http://example.org/r6/rich-http),',
        'or email [Ops Mail](mailto:ops@example.com).',
        'Blocked: [EvilJS](javascript:alert(1)) [EvilData](data:text/html,<script>alert(1)</script>) [EvilFile](file:///etc/passwd).',
      ].join(' ')

      const visualCards = [
        {
          id: 'vc-safe-notion',
          kind: 'summary',
          title: 'Notion Spec Card',
          summary: 'External Notion jump check',
          jump: {
            kind: 'external-notion',
            url: 'https://www.notion.so/aexus/R6-Seat-13',
            label: 'Open Notion Spec',
          },
        },
        {
          id: 'vc-unsafe-notion',
          kind: 'summary',
          title: 'Unsafe Notion Card',
          summary: 'Blocked scheme check',
          jump: {
            kind: 'external-notion',
            url: 'javascript:alert(1)',
            label: 'Open Unsafe Notion',
          },
        },
      ]

      const safePost = {
        id: 'card-post-safe',
        channelId: 'ch-x',
        sourceId: 'src-1',
        externalId: 'tweet-613',
        plugin: 'x',
        sourceName: 'Aexus Team',
        authorName: 'Aexus Team',
        title: 'Round 6 External Parity',
        body: 'Post body without inline links.',
        url: 'https://x.com/aexus/status/60013',
        publishedAt: 1735000000000,
        media: [],
        saved: false,
      }

      const unsafePost = {
        ...safePost,
        id: 'card-post-unsafe',
        title: 'Unsafe URL Post',
        url: 'javascript:alert(1)',
      }

      function LibraryMountHelper() {
        const messenger = useMessenger()
        useEffect(() => {
          window.__openLinksLibrary = () => messenger?.setLibrary({ filter: 'links' })
          window.__closeLinksLibrary = () => messenger?.setLibrary(null)
        }, [messenger])
        return messenger?.library ? <MessageLibrary /> : null
      }

      function Stage({ ready }: { ready: boolean }) {
        const [activeModal, setActiveModal] = useState<'none' | 'sources'>('none')
        window.__setActiveModal = setActiveModal

        if (!ready) return <div id="booting">Booting...</div>

        return (
          <MessengerProvider enabled={false}>
            <div id="seat-r6-13-stage" style={{ padding: 16, display: 'grid', gap: 16 }}>
              <section id="rich-text-section">
                <RichMessageText text={richMarkdown} stateKey="r6-13-rich" />
              </section>

              <section id="visual-card-section">
                <MessageVisualCards cards={visualCards as any} employee="emp-1" messageId="m-1" />
              </section>

              <section id="news-card-safe-section">
                <ChannelNewsCard post={safePost as any} onAuthor={() => {}} onChanged={() => {}} />
              </section>

              <section id="news-card-unsafe-section">
                <ChannelNewsCard post={unsafePost as any} onAuthor={() => {}} onChanged={() => {}} />
              </section>

              <section id="quick-peek-section">
                <HubQuickPeekBody
                  isZh={false}
                  title="Quick Peek External Parity"
                  bodyText="Read [RFC 9110](https://datatracker.ietf.org/doc/html/rfc9110) or contact [Security](mailto:sec@example.com) and ignore [BadJS](javascript:alert(1))."
                  contextPills={['Channel Post']}
                  preview={{
                    title: 'Quick Peek External Parity',
                    subtitle: 'RFC Archive',
                    url: 'https://example.com/r6/peek-source',
                  } as any}
                  origin={undefined}
                  quoteHighlight=""
                  showingSavedClips={false}
                  savedClips={[]}
                  savedClipsLoading={false}
                  loading={false}
                  clipBusy={{}}
                  onOpenSavedClip={() => {}}
                  onAskBotSavedClip={() => {}}
                  onUnsaveClip={() => {}}
                />
              </section>

              <section id="approval-safe-section">
                <AgentApproval
                  compact
                  approval={{
                    id: 'appr-safe',
                    title: 'Authorize OAuth Provider',
                    url: 'https://auth.example.com/oauth/authorize?client_id=aexus',
                  } as any}
                  respond={async () => ({})}
                />
              </section>

              <section id="approval-unsafe-section">
                <AgentApproval
                  compact
                  approval={{
                    id: 'appr-unsafe',
                    title: 'Malicious Approval URL',
                    url: 'javascript:alert(1)',
                  } as any}
                  respond={async () => ({})}
                />
              </section>

              {activeModal === 'sources' && (
                <ChannelSourcesDialog
                  sourceId="src-1"
                  channelId="ch-x"
                  onClose={() => setActiveModal('none')}
                />
              )}

              <LibraryMountHelper />
            </div>
          </MessengerProvider>
        )
      }

      async function boot() {
        const rootEl = createRoot(document.getElementById('root')!)
        if (api.mode === 'web') {
          rootEl.render(<Stage ready={false} />)
          await initializeWeb()
        }
        rootEl.render(<Stage ready={true} />)
      }

      void boot()
    `

    const outfile = path.join(tempHome, 'harness.js')
    const cssOut = outfile.replace(/\.js$/, '.css')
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

    webServer = createMockWebCoreServer(outfile, cssOut)
    const port = await webServer.listen()

    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
    })

    // ---- Suite A: Headless `--web` Browser Mode (`window.agents` absent -> `createWebApi()`) ----
    {
      const context = await browser.newContext({ viewport: { width: 1280, height: 920 } })
      await context.addInitScript(() => {
        window.__windowOpenCalls = []
        window.open = (...args) => {
          window.__windowOpenCalls.push(args)
          return null
        }
      })
      const page = await context.newPage()
      await page.emulateMedia({ reducedMotion: 'reduce' })
      const pageErrors = []
      page.on('pageerror', (err) => pageErrors.push(err.message))

      const baseUrl = `http://127.0.0.1:${port}/`
      await page.goto(baseUrl)
      await expect(page.locator('#seat-r6-13-stage')).toBeVisible()

      const drainWindowOpens = () =>
        page.evaluate(() => {
          const copy = [...window.__windowOpenCalls]
          window.__windowOpenCalls.length = 0
          return copy
        })

      // 1. RichMessageText (`MessageAnchor`): http, https, mailto, middle-click, no target="_blank", unsafe blocked
      const richSection = page.locator('#rich-text-section')
      await expect(richSection.locator('a.aexus-inline-link.is-external')).toHaveCount(3)
      const richTargets = await richSection
        .locator('a')
        .evaluateAll((els) => els.map((a) => ({ href: a.getAttribute('href'), target: a.getAttribute('target') })))
      assert.deepEqual(richTargets, [
        { href: 'https://example.com/r6/rich-https', target: null },
        { href: 'http://example.org/r6/rich-http', target: null },
        { href: 'mailto:ops@example.com', target: null },
      ])
      assert.equal(await richSection.locator('a[href^="javascript:"], a[href^="data:"], a[href^="file:"]').count(), 0)

      await drainWindowOpens()
      await richSection.locator('a', { hasText: 'Docs HTTPS' }).click()
      await richSection.locator('a', { hasText: 'Plain HTTP' }).click({ button: 'middle' })
      await richSection.locator('a', { hasText: 'Ops Mail' }).click()
      await richSection.locator('span', { hasText: 'EvilJS' }).click()
      await richSection.locator('span', { hasText: 'EvilData' }).click()
      await richSection.locator('span', { hasText: 'EvilFile' }).click()

      assert.equal(page.url(), baseUrl, 'RichMessageText anchor clicks must prevent default navigation')
      assert.deepEqual(await drainWindowOpens(), [
        ['https://example.com/r6/rich-https', '_blank', 'noopener,noreferrer'],
        ['http://example.org/r6/rich-http', '_blank', 'noopener,noreferrer'],
        ['mailto:ops@example.com', '_blank', 'noopener,noreferrer'],
      ])
      pass('RichMessageText (--web): http/https/mailto click & middle-click invoke window.open(..., noopener,noreferrer) and degrade unsafe schemes')

      // 2. MessageVisualCard (`external-notion`)
      const vcSection = page.locator('#visual-card-section')
      await vcSection.locator('[data-visual-card-id="vc-safe-notion"] .vc-jump-btn.primary').click()
      await vcSection.locator('[data-visual-card-id="vc-unsafe-notion"] .vc-jump-btn.primary').click()
      assert.deepEqual(await drainWindowOpens(), [
        ['https://www.notion.so/aexus/R6-Seat-13', '_blank', 'noopener,noreferrer'],
      ])
      pass('MessageVisualCard (--web): external-notion jump opens in browser via api.openExternal and blocks javascript:')

      // 3. ChannelNewsCard (`openOriginalPost`) & 4. ChannelPostActions (`Original` menuitem)
      const safeCard = page.locator('#news-card-safe-section article.channel-news-card')
      const unsafeCard = page.locator('#news-card-unsafe-section article.channel-news-card')
      await safeCard.getByRole('button', { name: /Open on X/i }).click()
      await unsafeCard.getByRole('button', { name: /Open on X/i }).click()
      assert.deepEqual(await drainWindowOpens(), [
        ['https://x.com/aexus/status/60013', '_blank', 'noopener,noreferrer'],
      ])

      await safeCard.click({ button: 'right' })
      const menu = page.getByRole('menu', { name: 'Article actions', exact: true })
      await expect(menu).toBeVisible()
      await menu.getByRole('menuitem', { name: 'Original', exact: true }).click()
      await expect(menu).toHaveCount(0)
      assert.deepEqual(await drainWindowOpens(), [
        ['https://x.com/aexus/status/60013', '_blank', 'noopener,noreferrer'],
      ])
      pass('ChannelNewsCard & ChannelPostActions (--web): toolbar Open and context menu Original invoke window.open and block unsafe URLs')

      // 5. HubQuickPeekBody (inline external links + preview.url Source Link, left-click & middle-click)
      const peekSection = page.locator('#quick-peek-section')
      await peekSection.locator('button.hub-peek-external-link', { hasText: 'RFC 9110' }).click()
      await peekSection.locator('button.hub-peek-external-link', { hasText: 'Security' }).click({ button: 'middle' })
      await peekSection.locator('button.hub-peek-external-link', { hasText: 'Source Link' }).click()
      await peekSection.locator('button.hub-peek-external-link', { hasText: 'Source Link' }).click({ button: 'middle' })
      assert.equal(await peekSection.locator('button.hub-peek-external-link', { hasText: 'BadJS' }).count(), 0)
      assert.deepEqual(await drainWindowOpens(), [
        ['https://datatracker.ietf.org/doc/html/rfc9110', '_blank', 'noopener,noreferrer'],
        ['mailto:sec@example.com', '_blank', 'noopener,noreferrer'],
        ['https://example.com/r6/peek-source', '_blank', 'noopener,noreferrer'],
        ['https://example.com/r6/peek-source', '_blank', 'noopener,noreferrer'],
      ])
      pass('HubQuickPeekBody (--web): inline links & Source Link support click + middle-click via api.openExternal and reject javascript:')

      // 6. AgentApproval (`approval.url`)
      await page.locator('#approval-safe-section .approval-link-btn').click()
      await page.locator('#approval-unsafe-section .approval-link-btn').click()
      assert.deepEqual(await drainWindowOpens(), [
        ['https://auth.example.com/oauth/authorize?client_id=aexus', '_blank', 'noopener,noreferrer'],
      ])
      pass('AgentApproval (--web): authorization link opens in client browser via api.openExternal and blocks javascript:')

      // 7. ChannelSourcesDialog (`ChannelSourceEditor` -> `Author profile`)
      await page.evaluate(() => window.__setActiveModal('sources'))
      const sourcesDialog = page.locator('.channel-sources-dialog')
      await expect(sourcesDialog).toBeVisible()
      const authorProfileBtn = sourcesDialog.getByRole('button', { name: 'Author profile', exact: true })
      await expect(authorProfileBtn).toBeVisible()
      await authorProfileBtn.click()
      assert.deepEqual(await drainWindowOpens(), [
        ['https://x.com/aexus_official', '_blank', 'noopener,noreferrer'],
      ])
      await page.evaluate(() => window.__setActiveModal('none'))
      await expect(sourcesDialog).toHaveCount(0)
      pass('ChannelSourcesDialog (--web): Author profile button opens in client browser via api.openExternal')

      // 8. MessageLibrary (`filter === 'links'` -> `.message-shared-link`)
      await page.evaluate(() => window.__openLinksLibrary())
      const libDialog = page.locator('.message-library')
      await expect(libDialog).toBeVisible()
      const sharedLinkBtn = libDialog.locator('button.message-shared-link')
      await expect(sharedLinkBtn).toBeVisible()
      await sharedLinkBtn.click()
      assert.deepEqual(await drainWindowOpens(), [
        ['https://github.com/Daijunfan/Aexus-Bot/pull/613', '_blank', 'noopener,noreferrer'],
      ])
      await page.evaluate(() => window.__closeLinksLibrary())
      await expect(libDialog).toHaveCount(0)
      pass('MessageLibrary (--web): shared link button opens in client browser via api.openExternal')

      // Verify ZERO `external.open` RPCs ever reached Core across the entire `--web` session!
      assert.equal(
        webServer.rpcCalls.some((c) => c.cmd === 'external.open'),
        false,
        `Expected zero external.open RPCs to Core, saw: ${JSON.stringify(webServer.rpcCalls)}`,
      )
      assert.deepEqual(pageErrors, [], `Unexpected page errors in --web suite: ${JSON.stringify(pageErrors)}`)
      pass('Core RPC audit (--web): zero external.open RPCs sent to Core across all 8 surviving components')

      await context.close()
    }

    // ---- Suite B: Desktop Preload Bridge Parity (`window.agents.openExternal`) ----
    {
      const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 920 } })
      await desktopContext.addInitScript(() => {
        window.__openExternalCalls = []
        window.__desktopRpcCalls = []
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
            window.__desktopRpcCalls.push({ cmd, args })
            return {}
          },
        }
      })
      const desktopPage = await desktopContext.newPage()
      await desktopPage.emulateMedia({ reducedMotion: 'reduce' })
      const desktopErrors = []
      desktopPage.on('pageerror', (err) => desktopErrors.push(err.message))

      await desktopPage.goto(`http://127.0.0.1:${port}/`)
      await expect(desktopPage.locator('#seat-r6-13-stage')).toBeVisible()

      await desktopPage.locator('#rich-text-section a', { hasText: 'Docs HTTPS' }).click()
      await desktopPage.locator('#rich-text-section a', { hasText: 'Plain HTTP' }).click({ button: 'middle' })
      await desktopPage.locator('[data-visual-card-id="vc-safe-notion"] .vc-jump-btn.primary').click()
      await desktopPage.locator('#news-card-safe-section article.channel-news-card').getByRole('button', { name: /Open on X/i }).click()
      await desktopPage.locator('#quick-peek-section button.hub-peek-external-link', { hasText: 'Source Link' }).click()
      await desktopPage.locator('#approval-safe-section .approval-link-btn').click()

      const desktopAudit = await desktopPage.evaluate(() => ({
        ext: window.__openExternalCalls,
        rpcs: window.__desktopRpcCalls.map((c) => c.cmd),
        popups: window.__windowOpenCalls,
      }))
      assert.deepEqual(desktopAudit.ext, [
        'https://example.com/r6/rich-https',
        'http://example.org/r6/rich-http',
        'https://www.notion.so/aexus/R6-Seat-13',
        'https://x.com/aexus/status/60013',
        'https://example.com/r6/peek-source',
        'https://auth.example.com/oauth/authorize?client_id=aexus',
      ])
      assert.equal(desktopAudit.rpcs.includes('external.open'), false)
      assert.deepEqual(desktopAudit.popups, [])
      assert.deepEqual(desktopErrors, [])
      pass('Desktop preload bridge parity: delegates to window.agents.openExternal with 0 window.open popups and 0 external.open RPCs')

      await desktopContext.close()
    }
  } finally {
    await browser?.close().catch(() => {})
    await webServer?.close().catch(() => {})
    fs.rmSync(tempHome, { recursive: true, force: true })
  }
}

runStaticAudit()
await runParitySuites()
console.log(`ALL SEAT-R6-13 CHECKS PASSED (${checks.length} checks)`)
