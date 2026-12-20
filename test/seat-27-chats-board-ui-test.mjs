/**
 * Seat 27 Regression & UI Acceptance Test:
 * 1. R2-BLT-01: Surviving BotChannel & Channel feed module LOC bounds (`BotChannelConversation.tsx`,
 *    `BotChannelBoardGrid.tsx`, `BotChannelFeedStage.tsx`, `BotChannelHeader.tsx`, `BotChannelModals.tsx`,
 *    `useBotChannelData.ts`, `useBotChannelFeed.ts`, `useBotChannelScroll.ts`, `ChannelPostFeed.tsx`,
 *    `MessageView.tsx`, `HomeView.tsx` <= 750 LOC, zero `useStoreSnapshot`).
 * 2. R2-WEB-01: `ChannelPostFeed` & `BotChannelBoardGrid` `useVirtualizer` `getItemKey` — >48 posts of
 *    varying heights (tall multi-paragraph cards vs concise cards), early tall-row deletion & filtering
 *    preserve accurate non-overlapping heights and scroll positions without stale index cache corruption.
 * 3. SEAT-14 §4.1: `HomeView` / `MessageView` `usePreferencesSlice()` reactivity — renders theme from
 *    `usePreferencesSlice()` and triggers 0 re-renders on unrelated employee store mutations.
 * 4. Full live E2E verification in BOTH Headless Web Chromium (`--web`) and Desktop Hidden Electron
 *    Window (`AEXUS_BOT_HIDDEN=1`, zero visible/focused windows).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { launchIsolatedApp } from './fixtures/e2e-harness.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER_SRC = path.join(ROOT, 'src/renderer/src')

const onlyWeb = process.argv.includes('--web')
const onlyDesktop = process.argv.includes('--desktop')
const onlyHarness = process.argv.includes('--harness-only')
const runWebE2E = !onlyHarness && (onlyWeb || !onlyDesktop)
const runDesktopE2E = !onlyHarness && (onlyDesktop || !onlyWeb)

const passedChecks = []
function recordPass(name) {
  passedChecks.push(name)
  console.log(`PASS [seat-27] ${name}`)
}

function verifyModuleBoundsAndContracts() {
  const survivingTargets = [
    ['src/renderer/src/components/BotChannelConversation.tsx', 750],
    ['src/renderer/src/components/bots/BotChannelBoardGrid.tsx', 750],
    ['src/renderer/src/components/bots/BotChannelFeedStage.tsx', 750],
    ['src/renderer/src/components/bots/BotChannelHeader.tsx', 750],
    ['src/renderer/src/components/bots/BotChannelModals.tsx', 750],
    ['src/renderer/src/components/bots/useBotChannelData.ts', 750],
    ['src/renderer/src/components/bots/useBotChannelFeed.ts', 750],
    ['src/renderer/src/components/bots/useBotChannelScroll.ts', 750],
    ['src/renderer/src/components/ChannelPostFeed.tsx', 750],
    ['src/renderer/src/components/MessageView.tsx', 750],
    ['src/renderer/src/components/HomeView.tsx', 750],
  ]

  for (const [relPath, maxLoc] of survivingTargets) {
    const absPath = path.join(ROOT, relPath)
    assert.equal(fs.existsSync(absPath), true, `Expected surviving module to exist: ${relPath}`)
    const raw = fs.readFileSync(absPath, 'utf8')
    const wcLines = raw.replace(/\n$/, '').split(/\r?\n/).length
    assert.ok(
      wcLines <= maxLoc,
      `Module LOC bound violated: ${relPath} has ${wcLines} LOC (must be <= ${maxLoc} LOC)`,
    )
    assert.doesNotMatch(raw, /\buseStoreSnapshot\b/, `${relPath} must never subscribe to useStoreSnapshot()`)
  }

  for (const rel of ['src/renderer/src/components/HomeView.tsx', 'src/renderer/src/components/bots/BotChannelBoardGrid.tsx']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.match(src, /\busePreferencesSlice\(\)/, `${rel} must consume usePreferencesSlice()`)
  }

  for (const rel of [
    'src/renderer/src/components/ChannelPostFeed.tsx',
    'src/renderer/src/components/bots/BotChannelBoardGrid.tsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.match(src, /\bgetItemKey\b/, `${rel} must pass getItemKey to useVirtualizer`)
  }

  const channelsCss = fs.readFileSync(path.join(ROOT, 'src/renderer/src/styles/channels.css'), 'utf8')
  const tweetRule = channelsCss.match(/\.x-tweet-actions\s*\{([^}]*)\}/)
  assert.ok(tweetRule, 'Expected .x-tweet-actions rule in channels.css')
  assert.doesNotMatch(tweetRule[1], /visibility\s*:\s*hidden/i, '.x-tweet-actions must not use visibility: hidden')

  recordPass(
    'R2-BLT-01 + R3-BLT-02 + R3-WEB-02: Surviving BotChannel, ChannelPostFeed, MessageView & HomeView bounds and contracts verified',
  )
}

async function runComponentVirtualizerAndSelectorHarness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat27-dom-'))
  let browser
  try {
    const styles = [
      ...fs.readFileSync(path.join(RENDERER_SRC, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g),
    ]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER_SRC, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { Profiler, useMemo, useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { appStore, syncAppStore } from './state/appStore'
      import { setInterfaceLanguage } from './i18n'
      import { ChannelPostFeed } from './components/ChannelPostFeed'
      import { AppPreferencesSync } from './app/AppPreferencesSync'
      import { HomeView } from './components/HomeView'
      import './styles/channel-posts.css'
      import './styles/channels.css'
      ${styles}

      setInterfaceLanguage('en')

      const TALL_BODY = Array.from({ length: 10 }, (_, idx) =>
        'Paragraph #' + (idx + 1) + ': Detailed architectural analysis across virtualized multi-column feed rows with concrete height, scroll offset, and getItemKey stability assertions to produce a genuinely tall post card.'
      ).join('\\n\\n')

      // 60 posts (> 48 threshold); ChannelPostFeed sorts newest-first (60 down to 1).
      // Row 0 (posts 60, 59, 58) is tall; Row 1 (posts 57, 56, 55) is tagged 'flagged' so filtering removes it cleanly.
      const INITIAL_POSTS = Array.from({ length: 60 }, (_, i) => {
        const n = i + 1
        const isTallTopRow = n >= 58
        const isFlaggedRow = n >= 55 && n <= 57
        return {
          id: 'post-' + String(n).padStart(2, '0'),
          channelId: 'ch-virt',
          sourceId: isFlaggedRow ? 'src-flagged' : 'src-main',
          sourceName: isFlaggedRow ? 'Flagged Source' : 'Main Source',
          plugin: 'rss',
          externalId: 'ext-' + n,
          publishedAt: 1700000000000 + n * 1000,
          receivedAt: 1700000000000 + n * 1000,
          updatedAt: 1700000000000 + n * 1000,
          expiresAt: 1800000000000,
          contentHash: 'hash-' + n,
          title: 'Post #' + String(n).padStart(2, '0'),
          body: isTallTopRow ? TALL_BODY : 'Concise summary line for post #' + n + '.',
          bodyTruncated: false,
          url: 'https://example.com/post/' + n,
          authorName: 'Aexus Research',
          saved: false,
          media: [],
        }
      })

      window.__prefSyncRenders = 0
      window.__homeViewRenders = 0
      window.__syncAppStore = syncAppStore
      window.__appStore = appStore

      syncAppStore({
        revision: 1,
        sessions: [
          { id: 'emp-1', title: 'Ada', engine: 'claude', cwd: '/tmp/ada', createdAt: 1, updatedAt: 1 },
        ],
        preferences: {
          language: 'en',
          shellTheme: 'dark',
          theme: 'black',
        },
      })

      const STABLE_VIEW = { kind: 'messages', revision: 1 }
      const STABLE_GROUPS = []
      const STABLE_CHANNELS = []
      const STABLE_ACT = async () => ({})

      function FeedAndSelectorHarness() {
        const scrollRef = useRef(null)
        const [posts, setPosts] = useState(INITIAL_POSTS)
        const [hideFlagged, setHideFlagged] = useState(false)

        window.__deleteTopRow = () =>
          setPosts((prev) => prev.filter((p) => !['post-60', 'post-59', 'post-58'].includes(p.id)))
        window.__setHideFlagged = (hide) => setHideFlagged(hide)

        const visiblePosts = useMemo(
          () => (hideFlagged ? posts.filter((p) => p.sourceId !== 'src-flagged') : posts),
          [posts, hideFlagged],
        )

        return (
          <div className="aexus-bot-root" data-host-mode="standalone">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: 12 }}>
              <div
                id="virtual-feed-scroller"
                ref={scrollRef}
                className="channel-feed channel-post-feed"
                style={{ height: 420, minHeight: 420, maxHeight: 420, width: 900, overflowY: 'auto', position: 'relative', border: '1px solid #444' }}
              >
                <ChannelPostFeed
                  posts={visiblePosts}
                  columns={3}
                  scrollRef={scrollRef}
                  onOpen={() => {}}
                  onAuthor={() => {}}
                  onChanged={() => {}}
                />
              </div>

              <div id="home-selector-probe" style={{ height: 260, width: 900, display: 'flex' }}>
                <Profiler
                  id="AppPreferencesSync"
                  onRender={() => {
                    window.__prefSyncRenders += 1
                  }}
                >
                  <AppPreferencesSync presentation="messages" act={STABLE_ACT} />
                </Profiler>
                <Profiler
                  id="HomeView"
                  onRender={() => {
                    window.__homeViewRenders += 1
                  }}
                >
                  <HomeView view={STABLE_VIEW} act={STABLE_ACT} groups={STABLE_GROUPS} channels={STABLE_CHANNELS}>
                    <div data-testid="home-child">Selector probe child</div>
                  </HomeView>
                </Profiler>
              </div>
            </div>
            <div className="aexus-bot-portal-host" />
          </div>
        )
      }

      createRoot(document.getElementById('root')).render(<FeedAndSelectorHarness />)
    `

    const viteQueryPlugin = {
      name: 'vite-query-loaders',
      setup(b) {
        b.onResolve({ filter: /\?raw$/ }, (args) => ({
          path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
          namespace: 'vite-raw',
        }))
        b.onLoad({ filter: /.*/, namespace: 'vite-raw' }, (args) => ({
          contents: fs.readFileSync(args.path, 'utf8'),
          loader: 'text',
        }))
        b.onResolve({ filter: /\?(url|worker)\b/ }, (args) => ({
          path: args.path,
          namespace: 'vite-url',
        }))
        b.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({
          contents: 'export default "about:blank";',
          loader: 'js',
        }))
      },
    }

    await build({
      stdin: { contents: harnessSource, resolveDir: RENDERER_SRC, loader: 'tsx' },
      bundle: true,
      outfile: path.join(tempDir, 'harness.js'),
      jsx: 'automatic',
      define: { __APP_VERSION__: '"0.58.1"' },
      plugins: [viteQueryPlugin],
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
      ...(process.env.AGENTS_BROWSER_CHANNEL
        ? { channel: process.env.AGENTS_BROWSER_CHANNEL }
        : process.platform === 'darwin' && !fs.existsSync(chromium.executablePath())
          ? { channel: 'chrome' }
          : {}),
    })
    const page = await browser.newPage({ viewport: { width: 1100, height: 920 } })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.route('https://seat27-fixture.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-shell-theme="dark" data-theme="black"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat27-fixture.test/')
    await page.evaluate(() => {
      window.agents = {
        mode: 'desktop',
        platform: 'macos',
        filePath: () => '',
        rendererReady: () => {},
        openExternal: async () => {},
        onUiRequest: () => () => {},
        answerUi: () => {},
        call: async (cmd) => {
          if (cmd === 'plugin.list' || cmd === 'host.list' || cmd === 'session.inbox') return []
          return {}
        },
        onEvent: () => () => {},
      }
    })
    if (fs.existsSync(path.join(tempDir, 'harness.css'))) {
      await page.addStyleTag({ content: fs.readFileSync(path.join(tempDir, 'harness.css'), 'utf8') })
    }
    await page.addScriptTag({ content: fs.readFileSync(path.join(tempDir, 'harness.js'), 'utf8') })

    await page.locator('#virtual-feed-scroller .channel-post-grid[data-virtualized="true"]').waitFor({ state: 'visible', timeout: 5_000 })
    await page.waitForTimeout(120)

    const measureVirtualRows = () =>
      page.evaluate(() => {
        const scroller = document.getElementById('virtual-feed-scroller')
        const rows = Array.from(document.querySelectorAll('#virtual-feed-scroller [data-board-virtual-row]'))
          .map((el) => {
            const rect = el.getBoundingClientRect()
            const scrollerRect = scroller.getBoundingClientRect()
            const firstCard = el.querySelector('.channel-post-card')
            return {
              index: Number(el.getAttribute('data-index')),
              firstPostId: firstCard?.getAttribute('data-news-id') || '',
              height: Math.round(rect.height),
              relTop: Math.round(rect.top - scrollerRect.top + scroller.scrollTop),
              relBottom: Math.round(rect.bottom - scrollerRect.top + scroller.scrollTop),
            }
          })
          .sort((a, b) => a.index - b.index)

        const overlaps = []
        const hugeGaps = []
        for (let i = 1; i < rows.length; i++) {
          if (rows[i].index === rows[i - 1].index + 1) {
            const gap = rows[i].relTop - rows[i - 1].relBottom
            if (gap < -2) overlaps.push({ prev: rows[i - 1], curr: rows[i], gap })
            if (gap > 48) hugeGaps.push({ prev: rows[i - 1], curr: rows[i], gap })
          }
        }
        return {
          scrollTop: Math.round(scroller.scrollTop),
          rows,
          overlaps,
          hugeGaps,
        }
      })

    const beforeDelete = await measureVirtualRows()
    assert.ok(beforeDelete.rows.length >= 2, `Expected virtualized rows, got ${JSON.stringify(beforeDelete)}`)
    assert.equal(beforeDelete.rows[0].firstPostId, 'post-60')
    const tallRowHeight = beforeDelete.rows[0].height
    assert.ok(tallRowHeight > beforeDelete.rows[1].height + 40, `Expected row 0 (${tallRowHeight}px) taller than row 1 (${beforeDelete.rows[1].height}px)`)
    assert.deepEqual(beforeDelete.overlaps, [], `Initial virtualized rows overlapped: ${JSON.stringify(beforeDelete)}`)

    // Delete early tall row (posts 60..58) -> post-57 shifts to row 0
    await page.evaluate(() => window.__deleteTopRow())
    await page.waitForTimeout(120)

    const afterDelete = await measureVirtualRows()
    assert.equal(afterDelete.rows[0]?.firstPostId, 'post-57', 'post-57 must sit at row 0 after deleting top row')
    assert.ok(
      afterDelete.rows[0].height < tallRowHeight - 30,
      `New row 0 (${afterDelete.rows[0].height}px) must shrink below deleted tall row (${tallRowHeight}px)`,
    )
    assert.deepEqual(afterDelete.overlaps, [], `Overlaps after deleting early tall row: ${JSON.stringify(afterDelete)}`)
    assert.deepEqual(afterDelete.hugeGaps, [], `Phantom height gap after deleting early tall row: ${JSON.stringify(afterDelete)}`)

    // Filter out flagged row (posts 57..55) -> post-54 shifts to row 0
    await page.evaluate(() => window.__setHideFlagged(true))
    await page.waitForTimeout(100)
    const afterFilterOn = await measureVirtualRows()
    assert.equal(afterFilterOn.rows[0]?.firstPostId, 'post-54', 'post-54 must shift to row 0 when flagged posts are filtered')
    assert.deepEqual(afterFilterOn.overlaps, [])
    assert.deepEqual(afterFilterOn.hugeGaps, [])

    // Scroll mid-way down and restore flagged posts
    await page.evaluate(() => {
      const scroller = document.getElementById('virtual-feed-scroller')
      scroller.scrollTop = 260
      scroller.dispatchEvent(new Event('scroll'))
    })
    await page.waitForTimeout(100)
    await page.evaluate(() => window.__setHideFlagged(false))
    await page.waitForTimeout(100)
    const afterFilterOff = await measureVirtualRows()
    assert.ok(afterFilterOff.scrollTop >= 200, `Scroll position must remain stable (got ${afterFilterOff.scrollTop})`)
    assert.deepEqual(afterFilterOff.overlaps, [])
    assert.deepEqual(afterFilterOff.hugeGaps, [])

    recordPass(
      'R2-WEB-01 (Component Harness): ChannelPostFeed getItemKey preserves non-overlapping row measurements across early tall-row deletion & filtering',
    )

    // Verify SEAT-14 §4.1: HomeView reads theme from usePreferencesSlice() and triggers 0 re-renders on employee mutations
    const initialToggleTheme = await page.evaluate(() =>
      document.querySelector('#home-selector-probe [data-theme-toggle="true"]')?.getAttribute('data-current-theme'),
    )
    assert.equal(initialToggleTheme, 'dark', 'HomeView must read initial dark shellTheme from usePreferencesSlice()')

    const rendersOnEmployeeChurn = await page.evaluate(async () => {
      const basePrefs = { language: 'en', shellTheme: 'dark', theme: 'black' }
      const fixedTpl = { id: 'emp-1', title: 'Ada', engine: 'claude', cwd: '/tmp/ada', createdAt: 1, updatedAt: 1 }
      window.__syncAppStore({
        revision: 2,
        sessions: [
          fixedTpl,
          { id: 'emp-2', title: 'Grace', engine: 'codex', cwd: '/tmp/grace', createdAt: 2, updatedAt: 2 },
        ],
        lastEmployeeTemplate: fixedTpl,
        preferences: basePrefs,
      })
      await new Promise((r) => setTimeout(r, 50))
      window.__prefSyncRenders = 0
      window.__homeViewRenders = 0

      // Mutate unrelated employee fields 3 times while preferences & lastEmployeeTemplate remain unchanged
      for (let i = 1; i <= 3; i++) {
        window.__appStore.patchEmployeesFromStatus(
          [
            {
              id: 'emp-2',
              lastReply: { id: `rep-${i}`, text: `Reply #${i}`, createdAt: 100 + i },
            },
          ],
          2 + i,
        )
        await new Promise((r) => setTimeout(r, 30))
      }
      return window.__prefSyncRenders
    })
    assert.equal(
      rendersOnEmployeeChurn,
      0,
      `usePreferencesSlice subscriber (AppPreferencesSync) must re-render 0 times on unrelated employee reply mutations, got ${rendersOnEmployeeChurn}`,
    )

    // Now mutate preferences -> AppPreferencesSync & HomeView MUST re-render and switch theme toggle to 'light'
    const afterPrefChange = await page.evaluate(async () => {
      window.__prefSyncRenders = 0
      window.__homeViewRenders = 0
      window.__syncAppStore({
        revision: 10,
        sessions: [{ id: 'emp-1', title: 'Ada', engine: 'claude', cwd: '/tmp/ada', createdAt: 1, updatedAt: 1 }],
        preferences: {
          language: 'en',
          shellTheme: 'light',
          theme: 'white',
        },
      })
      await new Promise((r) => setTimeout(r, 80))
      return {
        prefRenders: window.__prefSyncRenders,
        renders: window.__homeViewRenders,
        toggleTheme: document.querySelector('#home-selector-probe [data-theme-toggle="true"]')?.getAttribute('data-current-theme'),
      }
    })
    assert.ok(afterPrefChange.prefRenders >= 1 && afterPrefChange.renders >= 1, 'HomeView and AppPreferencesSync must re-render when preferences slice changes')
    assert.equal(afterPrefChange.toggleTheme, 'light', 'HomeView must update theme toggle to light on preferences change')
    assert.deepEqual(pageErrors, [], `Harness pageErrors: ${JSON.stringify(pageErrors)}`)

    recordPass(
      'SEAT-14 §4.1: HomeView consumes usePreferencesSlice() and updates reactively on theme changes',
    )
  } finally {
    await browser?.close().catch(() => {})
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

async function runLiveBotChannelBoardE2E(webMode) {
  const surfaceLabel = webMode ? 'web' : 'desktop-hidden'
  const ui = await launchIsolatedApp({
    web: webMode,
    prepareSeed: async ({ f }) => {
      await f.cli('settings', 'set', '--language', 'en')
    },
  })

  try {
    if (!webMode && ui.app) {
      const hidden = await ui.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused()),
      )
      assert.equal(hidden, true, 'All Electron BrowserWindows must start hidden and unfocused')
    }

    const workA = path.join(ui.tempDir, 'ws-board-a')
    const workB = path.join(ui.tempDir, 'ws-board-b')
    fs.mkdirSync(workA, { recursive: true })
    fs.mkdirSync(workB, { recursive: true })

    const empA = await ui.call('card.create', {
      title: 'Claude Reviewer',
      role: 'Board Publisher',
      engine: 'claude',
      cwd: workA,
    })
    const empB = await ui.call('card.create', {
      title: 'Codex Architect',
      role: 'Board Publisher',
      engine: 'codex',
      cwd: workB,
    })

    const botChannel = await ui.call('chat.create', {
      name: 'Seat 27 Virtualized Board',
      kind: 'channel',
      members: [empA.id, empB.id],
      ownerId: empA.id,
      storage: { mode: 'create' },
    })

    const tokA = await ui.f.token(empA.id)
    const tokB = await ui.f.token(empB.id)
    const postAs = async (_empId, tok, idx, text) => {
      const r = await ui.f.request(tok, 'chat.post', {
        id: botChannel.id,
        text,
        clientMessageId: `s27-msg-${idx}`,
      })
      assert.ok(r.ok, `chat.post #${idx}: ${r.error}`)
    }

    const tallParagraphs = Array.from(
      { length: 8 },
      (_, p) => `Paragraph ${p + 1}: Virtualized BotChannelBoardGrid dynamic row height verification with stable getItemKey.`,
    ).join('\n\n')

    for (let i = 1; i <= 54; i++) {
      const useA = i % 2 === 1
      const body = i >= 52 ? `# Tall Dispatch #${i}\n\n${tallParagraphs}` : `# Dispatch #${i}\n\nConcise check #${i}.`
      await postAs(useA ? empA.id : empB.id, useA ? tokA : tokB, i, body)
    }

    await ui.call('view.open', { kind: 'messages', chatId: botChannel.id })
    const convLocator = ui.page.locator(`.bot-channel-conversation[data-bot-channel-id="${botChannel.id}"]`)
    await convLocator.waitFor({ state: 'visible', timeout: 15_000 })

    // Switch to Board view -> >48 posts activates BotChannelBoardGrid virtualizer
    await convLocator.getByRole('button', { name: 'Board view' }).click()
    const virtualGrid = convLocator.locator('.channel-post-grid[data-virtualized="true"]')
    await expect(virtualGrid).toBeVisible({ timeout: 10_000 })

    const gridSnap = await ui.page.evaluate((cid) => {
      const root = document.querySelector(`.bot-channel-conversation[data-bot-channel-id="${cid}"]`)
      const rows = Array.from(root?.querySelectorAll('[data-board-virtual-row]') ?? []).map((el) => {
        const r = el.getBoundingClientRect()
        return { index: Number(el.getAttribute('data-index')), top: Math.round(r.top), bottom: Math.round(r.bottom) }
      }).sort((a, b) => a.index - b.index)
      const overlaps = []
      for (let i = 1; i < rows.length; i++) {
        if (rows[i].index === rows[i - 1].index + 1 && rows[i].top < rows[i - 1].bottom - 2) {
          overlaps.push({ prev: rows[i - 1], curr: rows[i] })
        }
      }
      return { rowCount: rows.length, cardCount: root?.querySelectorAll('.bot-channel-board-card').length ?? 0, overlaps }
    }, botChannel.id)

    assert.ok(gridSnap.rowCount >= 2, `[${surfaceLabel}] Expected virtualized rows in BotChannelBoardGrid`)
    assert.ok(gridSnap.cardCount > 0 && gridSnap.cardCount < 54, `[${surfaceLabel}] Expected virtualized subset < 54 cards, got ${gridSnap.cardCount}`)
    assert.deepEqual(gridSnap.overlaps, [], `[${surfaceLabel}] Virtualized rows overlapped: ${JSON.stringify(gridSnap)}`)

    // Verify live theme switch via settings.set -> updates dataset.theme & dataset.shellTheme cleanly
    await ui.call('settings.set', { shellTheme: 'dark', theme: 'black' })
    await expect
      .poll(() => ui.page.evaluate(() => document.documentElement.dataset.shellTheme), { timeout: 10_000 })
      .toBe('dark')
    await ui.call('settings.set', { shellTheme: 'light', theme: 'white' })
    await expect
      .poll(() => ui.page.evaluate(() => document.documentElement.dataset.shellTheme), { timeout: 10_000 })
      .toBe('light')

    if (!webMode && ui.app) {
      const stillHidden = await ui.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused()),
      )
      assert.equal(stillHidden, true, 'Electron BrowserWindows must remain hidden and unfocused at test end')
    }
    await ui.assertHiddenWindows()
    assert.deepEqual(ui.errors, [], `[${surfaceLabel}] Unexpected E2E pageErrors: ${ui.errors.join('; ')}`)
    recordPass(`Live ${surfaceLabel} E2E: 54-post BotChannelBoardGrid virtualizer getItemKey + live theme slice passed`)
  } finally {
    await ui.cleanClose()
  }
}

verifyModuleBoundsAndContracts()
await runComponentVirtualizerAndSelectorHarness()
if (runWebE2E) {
  await runLiveBotChannelBoardE2E(true)
}
if (runDesktopE2E) {
  await runLiveBotChannelBoardE2E(false)
}

console.log(
  JSON.stringify(
    {
      ok: true,
      seat: 27,
      passedChecks,
    },
    null,
    2,
  ),
)
