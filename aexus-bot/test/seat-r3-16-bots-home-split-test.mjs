// Seat R3-16 regression verification:
// 1. LOC & Cleanup Audit: HubBotDispatcher.tsx, hubBotDispatchEngine.ts, BotMessageRow.tsx, BotChannelBoardGrid.tsx, HomeView.tsx <= 600 LOC;
//    HomeView.tsx free of _deprecatedStore/_deprecatedSessions/unused Session & Store imports and useStoreSnapshot().
// 2. Engine & Component Harness (headless Chromium, isolated temp dir):
//    - Verify all public named/default exports preserved on HubBotDispatcher.tsx and BotMessageRow.tsx.
//    - Verify dispatchHubAgent streams session:delta -> session:turn-end into usePostSynthesis subscribers and detaches listeners on completion/error.
//    - Verify BotChannelBoardGrid virtualizes > 48 posts (data-virtualized="true") and BotChannelMessageCard + HomeView render cleanly.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { waitDoubleRaf } from './fixtures/e2e-harness.mjs'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [seat-r3-16] ${label}`)
}

function readRel(relPath) {
  const full = path.join(root, relPath)
  assert.ok(fs.existsSync(full), `Expected file to exist: ${relPath}`)
  return fs.readFileSync(full, 'utf8')
}

function verifyStaticBoundsAndCleanup() {
  const targets = [
    ['src/renderer/src/components/HubBotDispatcher.tsx', 430],
    ['src/renderer/src/components/bots/hubBotDispatchEngine.ts', 340],
    ['src/renderer/src/components/bots/BotMessageRow.tsx', 400],
    ['src/renderer/src/components/bots/BotChannelBoardGrid.tsx', 370],
    ['src/renderer/src/components/HomeView.tsx', 390],
  ]

  for (const [rel, maxLoc] of targets) {
    const src = readRel(rel)
    const lines = src.split('\n').length
    assert.ok(lines <= maxLoc, `${rel} exceeds ${maxLoc} LOC target (${lines} LOC, hard ceiling 650)`)
    assert.ok(!src.includes('useStoreSnapshot('), `${rel} must not call useStoreSnapshot()`)
  }

  const homeSrc = readRel('src/renderer/src/components/HomeView.tsx')
  assert.ok(!homeSrc.includes('_deprecatedStore'), 'HomeView.tsx must not retain _deprecatedStore')
  assert.ok(!homeSrc.includes('_deprecatedSessions'), 'HomeView.tsx must not retain _deprecatedSessions')
  assert.ok(!homeSrc.includes('store?: Store'), 'HomeView.tsx must not declare store?: Store prop')
  assert.ok(!homeSrc.includes('sessions?: Session[]'), 'HomeView.tsx must not declare sessions?: Session[] prop')
  assert.doesNotMatch(
    homeSrc,
    /import\s+type\s*\{[^}]*\b(Session|Store)\b[^}]*\}\s*from\s*['"]\.\.\/\.\.\/\.\.\/shared\/types['"]/,
    'HomeView.tsx must remove unused Session and Store type imports',
  )
  assert.match(
    homeSrc,
    /import\s+type\s*\{\s*StoredSession\s*\}\s*from\s*['"]\.\.\/\.\.\/\.\.\/shared\/types['"]/,
    'HomeView.tsx must keep StoredSession type import',
  )

  pass('LOC & Cleanup Audit: All 5 Seat 16 files <= 600 LOC, zero useStoreSnapshot(), HomeView deprecated props/imports removed')
}

async function runHarnessVerification() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat-r3-16-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import HubBotPopoverDefault, {
        HUB_AGENT_PRESETS,
        HubBotPopover,
        dispatchHubAgent,
        getCachedPostSynthesis,
        pickRememberedHubBot,
        rememberHubBotId,
        setCachedPostSynthesis,
        usePostSynthesis,
      } from './components/HubBotDispatcher'
      import * as EngineDirect from './components/bots/hubBotDispatchEngine'
      import {
        BotChannelBoardGrid,
        BotChannelMessageCard,
        BotChannelPostCard,
        BotMessageRow,
        allMessageImagePaths,
        extractHeadingAndExcerpt,
        messageFileAttachments,
        messageImageDimensions,
        messageImagePaths,
      } from './components/bots/BotMessageRow'
      import * as GridDirect from './components/bots/BotChannelBoardGrid'
      import { HomeView } from './components/HomeView'
      import { MessengerProvider } from './components/useMessenger'
      import { syncAppStore } from './state/appStore'
      import { sessionStore } from './state/sessionStore'
      import { setInterfaceLanguage } from './i18n'
      ${styles}

      setInterfaceLanguage('en')

      const SEED_BOT = {
        id: 'emp-synth-1',
        title: 'Iris Synthesizer',
        role: 'Research Bot',
        managementRole: 'secretary',
        engine: 'codex',
        avatar: 'robot',
        color: 'ocean',
        cwd: '/tmp/iris',
        createdAt: 1700000001000,
      }

      syncAppStore({
        revision: 1,
        preferences: { language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
        sessions: [SEED_BOT],
        lastEmployeeTemplate: SEED_BOT,
      })
      sessionStore.setSummaries([])

      const GROUP = {
        id: 'grp-r3-16',
        name: 'R3-16 Dispatch Channel',
        kind: 'channel',
        ownerId: 'emp-synth-1',
        memberIds: ['emp-synth-1'],
        members: [{ id: 'emp-synth-1', title: 'Iris Synthesizer', conversationRole: 'owner' }],
        unread: false,
        readSequence: 60,
        revision: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000200000,
      }

      const POSTS_60 = Array.from({ length: 60 }, (_, idx) => ({
        id: 'r3-post-' + (idx + 1),
        sequence: idx + 1,
        createdAt: 1700000100000 + idx * 1000,
        author: { kind: 'agent', employeeId: 'emp-synth-1' },
        authorName: 'Iris Synthesizer',
        text: '# R3 Heading ' + (idx + 1) + '\\n\\nDetailed body for post #' + (idx + 1),
        attachments: [],
      }))

      window.__r316ExportsCheck = {
        defaultMatchesNamed: HubBotPopoverDefault === HubBotPopover,
        presetsCount: HUB_AGENT_PRESETS.length,
        engineReExportsMatch:
          dispatchHubAgent === EngineDirect.dispatchHubAgent &&
          usePostSynthesis === EngineDirect.usePostSynthesis &&
          getCachedPostSynthesis === EngineDirect.getCachedPostSynthesis &&
          setCachedPostSynthesis === EngineDirect.setCachedPostSynthesis &&
          pickRememberedHubBot === EngineDirect.pickRememberedHubBot &&
          rememberHubBotId === EngineDirect.rememberHubBotId,
        rowReExportsMatch:
          BotChannelMessageCard === BotMessageRow &&
          BotChannelBoardGrid === GridDirect.BotChannelBoardGrid &&
          BotChannelPostCard === GridDirect.BotChannelPostCard &&
          typeof allMessageImagePaths === 'function' &&
          typeof extractHeadingAndExcerpt === 'function' &&
          typeof messageFileAttachments === 'function' &&
          typeof messageImageDimensions === 'function' &&
          typeof messageImagePaths === 'function',
      }

      window.__r316Dispatch = {
        dispatchHubAgent,
        getCachedPostSynthesis,
        setCachedPostSynthesis,
      }

      function SynthesisObserver({ postId }) {
        const syn = usePostSynthesis(postId)
        return (
          <div
            data-testid={'syn-' + postId}
            data-status={syn?.status ?? 'empty'}
          >
            {syn?.summaryMd ?? ''}
          </div>
        )
      }

      function Harness() {
        const scrollRef = useRef(null)
        const [popoverOpen, setPopoverOpen] = useState(true)
        return (
          <div className="app" style={{ width: '100vw', height: '100vh', display: 'flex' }}>
            <MessengerProvider>
              <HomeView
                view={{ kind: 'news', chatId: GROUP.id }}
                act={async () => ({})}
                groups={[GROUP]}
                channels={[]}
              >
                <div style={{ display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden' }}>
                  <SynthesisObserver postId="post-stream-ok" />
                  <SynthesisObserver postId="post-stream-err" />
                  <div data-testid="single-message-card">
                    <BotChannelMessageCard
                      message={POSTS_60[0]}
                      group={GROUP}
                      conversation={'chat:' + GROUP.id}
                      postMode={true}
                      isNewest={true}
                      onFilterAuthor={() => {}}
                      onPrivate={() => {}}
                      onWithdraw={() => {}}
                    />
                  </div>
                  <div
                    ref={scrollRef}
                    data-testid="board-scroll"
                    style={{ height: '360px', overflowY: 'auto' }}
                  >
                    <BotChannelBoardGrid
                      messages={POSTS_60}
                      group={GROUP}
                      conversation={'chat:' + GROUP.id}
                      savedIds={new Set(['r3-post-60'])}
                      columns={3}
                      scrollRef={scrollRef}
                      onOpen={() => {}}
                      onFilterAuthor={() => {}}
                    />
                  </div>
                  {popoverOpen && (
                    <HubBotPopover
                      source={{ postId: 'post-popover', channelId: GROUP.id, title: 'Popover Source', text: 'Sample text' }}
                      onClose={() => setPopoverOpen(false)}
                    />
                  )}
                </div>
              </HomeView>
            </MessengerProvider>
          </div>
        )
      }

      createRoot(document.getElementById('root')).render(<Harness />)
    `

    const viteRawPlugin = {
      name: 'vite-query-loaders',
      setup(b) {
        b.onResolve({ filter: /\?raw$/ }, (args) => ({
          path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
          namespace: 'vite-raw',
        }))
        b.onLoad({ filter: /.*/, namespace: 'vite-raw' }, (args) => ({
          contents: `export default ${JSON.stringify(fs.readFileSync(args.path, 'utf8'))};`,
          loader: 'js',
        }))
        b.onResolve({ filter: /\?url\b/ }, (args) => ({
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
      stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
      bundle: true,
      outfile: path.join(temp, 'harness.js'),
      jsx: 'automatic',
      plugins: [viteRawPlugin],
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
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.stack || err.message))

    await page.addInitScript(() => {
      const listeners = new Set()
      window.__r316Listeners = listeners
      window.__r316Calls = []
      window.__emitR316Event = (channel, payload) => {
        for (const fn of [...listeners]) fn({ channel, payload })
      }
      window.agents = {
        mode: 'desktop',
        platform: 'macos',
        filePath: (file) => file?.name ?? '',
        rendererReady: () => {},
        call: async (cmd, args = {}) => {
          window.__r316Calls.push({ cmd, args })
          if (cmd === 'hub.agent.dispatch') {
            throw new Error('hub.agent.dispatch unavailable in fallback test')
          }
          if (cmd === 'session.send') {
            return { ok: true }
          }
          if (cmd === 'messenger.state') {
            return { conversations: {}, messages: {}, categories: [], channelViews: {}, profile: {} }
          }
          if (cmd === 'plugin.list' || cmd === 'host.list') return []
          return {}
        },
        onEvent: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        onUiRequest: () => () => {},
        answerUi: () => {},
        openExternal: async () => {},
      }
    })

    await page.route('https://seat-r3-16.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat-r3-16.test/')
    if (fs.existsSync(path.join(temp, 'harness.css'))) {
      await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    }
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })
    await waitDoubleRaf(page)
    assert.deepEqual(pageErrors, [], `Harness startup page errors: ${pageErrors.join('; ')}`)

    // 1. Public export identity assertions
    const exportReport = await page.evaluate(() => window.__r316ExportsCheck)
    assert.deepEqual(exportReport, {
      defaultMatchesNamed: true,
      presetsCount: 4,
      engineReExportsMatch: true,
      rowReExportsMatch: true,
    })
    pass('Barrel exports: HubBotDispatcher.tsx and BotMessageRow.tsx preserve every public named & default export')

    // 2. BotChannelBoardGrid (> 48 posts virtualization) + BotChannelMessageCard + HubBotPopover rendering
    const gridLoc = page.locator('.channel-post-grid')
    await expect(gridLoc).toHaveAttribute('data-virtualized', 'true')
    const renderedCardCount = await page.locator('.bot-channel-board-card').count()
    assert.ok(
      renderedCardCount > 0 && renderedCardCount < 60,
      `Expected virtualized board grid to mount >0 and <60 cards, got ${renderedCardCount}`,
    )
    await expect(page.locator('[data-testid="single-message-card"] .bot-channel-news-card')).toContainText('Detailed body for post #1')
    await expect(page.locator('[data-testid="single-message-card"] [data-channel-action="ask-bot"]')).toBeVisible()
    await expect(page.locator('.hub-bot-popover [data-hub-preset="summarize-facts"]')).toBeVisible()
    pass(`Component rendering: BotChannelBoardGrid virtualizes 60 posts (${renderedCardCount} mounted), BotChannelMessageCard & HubBotPopover render cleanly`)

    // 3. dispatchHubAgent streaming (session:delta -> session:turn-end) & listener cleanup
    const streamOutcome = await page.evaluate(async () => {
      const baselineListeners = window.__r316Listeners.size
      const resPromise = window.__r316Dispatch.dispatchHubAgent({
        source: {
          postId: 'post-stream-ok',
          channelId: 'grp-r3-16',
          title: 'Test Dispatch',
          text: 'Alpha Beta Gamma content',
        },
        writeBack: 'inline-card',
        preset: 'summarize-facts',
      })
      const res = await resPromise
      const duringStreamListeners = window.__r316Listeners.size
      window.__emitR316Event('session:delta', { id: 'emp-synth-1', delta: 'Point 1: Alpha. ' })
      window.__emitR316Event('session:delta', { id: 'emp-synth-1', delta: 'Point 2: Beta.' })
      const midSnapshot = window.__r316Dispatch.getCachedPostSynthesis('post-stream-ok')
      window.__emitR316Event('session:turn-end', { id: 'emp-synth-1' })
      const afterEndListeners = window.__r316Listeners.size
      // Emit post-settlement delta to prove detached listener ignores late events
      window.__emitR316Event('session:delta', { id: 'emp-synth-1', delta: ' LATE_NOOP' })
      const finalSnapshot = window.__r316Dispatch.getCachedPostSynthesis('post-stream-ok')
      return {
        ok: res.ok,
        baselineListeners,
        duringStreamListeners,
        afterEndListeners,
        midStatus: midSnapshot?.status,
        midText: midSnapshot?.summaryMd,
        finalStatus: finalSnapshot?.status,
        finalText: finalSnapshot?.summaryMd,
      }
    })
    assert.equal(streamOutcome.ok, true)
    assert.equal(streamOutcome.duringStreamListeners, streamOutcome.baselineListeners + 1)
    assert.equal(streamOutcome.afterEndListeners, streamOutcome.baselineListeners, 'Listener must detach on session:turn-end')
    assert.equal(streamOutcome.midStatus, 'streaming')
    assert.equal(streamOutcome.midText, 'Point 1: Alpha. Point 2: Beta.')
    assert.equal(streamOutcome.finalStatus, 'done')
    assert.equal(streamOutcome.finalText, 'Point 1: Alpha. Point 2: Beta.')
    await expect(page.locator('[data-testid="syn-post-stream-ok"]')).toHaveAttribute('data-status', 'done')
    await expect(page.locator('[data-testid="syn-post-stream-ok"]')).toHaveText('Point 1: Alpha. Point 2: Beta.')

    // 4. dispatchHubAgent error path listener cleanup
    const errorOutcome = await page.evaluate(async () => {
      const baselineListeners = window.__r316Listeners.size
      await window.__r316Dispatch.dispatchHubAgent({
        source: {
          postId: 'post-stream-err',
          channelId: 'grp-r3-16',
          title: 'Error Dispatch',
          text: 'Error path test',
        },
        writeBack: 'inline-card',
        preset: 'verify-sources',
      })
      window.__emitR316Event('session:delta', { id: 'emp-synth-1', delta: 'Partial before failure' })
      window.__emitR316Event('session:error', { id: 'emp-synth-1', error: 'Upstream interrupted' })
      const afterErrListeners = window.__r316Listeners.size
      const snap = window.__r316Dispatch.getCachedPostSynthesis('post-stream-err')
      return {
        baselineListeners,
        afterErrListeners,
        status: snap?.status,
        summaryMd: snap?.summaryMd,
      }
    })
    assert.equal(errorOutcome.afterErrListeners, errorOutcome.baselineListeners, 'Listener must detach on session:error')
    assert.equal(errorOutcome.status, 'error')
    assert.match(errorOutcome.summaryMd, /Partial before failure/)
    assert.match(errorOutcome.summaryMd, /Upstream interrupted/)
    await expect(page.locator('[data-testid="syn-post-stream-err"]')).toHaveAttribute('data-status', 'error')

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`)
    pass('hubBotDispatchEngine: session:delta -> turn-end/error updates usePostSynthesis reactively and cleans up listeners with zero leaks')
  } finally {
    await browser?.close().catch(() => {})
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

verifyStaticBoundsAndCleanup()
await runHarnessVerification()
console.log(`ALL ${checks.length} SEAT-R3-16 CHECKS PASSED`)
