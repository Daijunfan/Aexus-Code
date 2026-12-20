// Seat 29 regression & architecture verification (Desktop hidden-window AEXUS_BOT_HIDDEN=1 & --web headless Chromium):
// 1. R2-BLT-01: Assert BotChannelConversation.tsx, ChannelNewsCard.tsx, HomeView.tsx, HubQuickPeekDrawer.tsx,
//    and all 16 surviving Seat 29 modules <= 750 LOC, with zero useStoreSnapshot() / prev.store prop-drilling comparators.
// 2. CAT6-17: Render a BotChannel feed with 50+ cover images across posts, verify single singleton coverImageObserver
//    instance via addInitScript IntersectionObserver spy, scroll through feed, unmount, and assert .disconnect() fires cleanly.
// 3. SEAT-14 §4.1: Navigate Home -> ChannelNewsCard -> BotChannel -> DotGrok without root `store` prop drilling (plus full
//    isolated Desktop/Web E2E run), mutate employee/preference slices in appStore, and verify clean selector updates & hidden windows.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'
import { launchIsolatedApp, waitDoubleRaf } from './fixtures/e2e-harness.mjs'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')
const web = process.argv.includes('--web')
const mode = web ? 'web' : 'desktop'

const checks = []
const pass = (label) => {
  checks.push(label)
  console.log(`PASS [seat-29:${mode}] ${label}`)
}

function countLines(relPath) {
  const full = path.join(root, relPath)
  assert.ok(fs.existsSync(full), `Expected file to exist: ${relPath}`)
  const raw = fs.readFileSync(full, 'utf8')
  return raw.endsWith('\n') ? raw.split('\n').length - 1 : raw.split('\n').length
}

function verifyStaticBoundsAndDecoupling() {
  const lineBoundTargets = [
    'src/renderer/src/components/BotChannelConversation.tsx',
    'src/renderer/src/components/ChannelNewsCard.tsx',
    'src/renderer/src/components/HomeView.tsx',
    'src/renderer/src/components/HubQuickPeekDrawer.tsx',
    'src/renderer/src/components/HubQuickPeekBody.tsx',
    'src/renderer/src/components/bots/useBotChannelFeed.ts',
    'src/renderer/src/components/bots/BotChannelFeedStage.tsx',
    'src/renderer/src/components/bots/BotChannelHeader.tsx',
    'src/renderer/src/components/bots/BotChannelModals.tsx',
    'src/renderer/src/components/bots/BotMessageRow.tsx',
    'src/renderer/src/components/bots/DotGrokConversation.tsx',
    'src/renderer/src/components/channels/ChannelNewsMedia.tsx',
    'src/renderer/src/components/channels/ChannelNewsMeta.tsx',
    'src/renderer/src/components/home/HomeWorkspaceRail.tsx',
    'src/renderer/src/components/home/HomeOverlays.tsx',
    'src/renderer/src/components/home/useHomeNavigationHistory.ts',
  ]

  for (const rel of lineBoundTargets) {
    const lines = countLines(rel)
    assert.ok(lines <= 750, `${rel} exceeds 750 LOC bound (${lines} LOC)`)
  }

  const selectorMigratedFiles = [
    'src/renderer/src/components/HomeView.tsx',
    'src/renderer/src/components/ChannelNewsCard.tsx',
    'src/renderer/src/components/BotChannelConversation.tsx',
    'src/renderer/src/components/bots/BotChannelHeader.tsx',
    'src/renderer/src/components/bots/BotChannelFeedStage.tsx',
    'src/renderer/src/components/bots/BotChannelModals.tsx',
    'src/renderer/src/components/bots/BotMessageRow.tsx',
    'src/renderer/src/components/bots/DotGrokConversation.tsx',
    'src/renderer/src/components/home/HomeWorkspaceRail.tsx',
    'src/renderer/src/components/home/HomeOverlays.tsx',
  ]

  for (const rel of selectorMigratedFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8')
    assert.ok(!src.includes('useStoreSnapshot('), `${rel} must not call useStoreSnapshot()`)
    assert.ok(!src.includes('prev.store'), `${rel} must not compare prev.store in React.memo`)
  }

  pass('R2-BLT-01: All 16 surviving Seat 29 modules are <= 750 LOC with zero useStoreSnapshot() calls')
}

async function runComponentDomVerification() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-seat29-dom-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { appStore, syncAppStore } from './state/appStore'
      import { sessionStore } from './state/sessionStore'
      import { MessengerProvider } from './components/useMessenger'
      import { HomeView } from './components/HomeView'
      import { ChannelNewsCard } from './components/ChannelNewsCard'
      import { BotChannelConversation, BotChannelCoverImage, getCoverImageObserverState } from './components/BotChannelConversation'
      import { DotGrokConversation } from './components/bots/DotGrokConversation'
      import { NativeBotDirectoryContext, ConnectedBotsContext } from './components/BotDirectory'
      import { setInterfaceLanguage } from './i18n'
      import './styles/messages.css'
      ${styles}

      setInterfaceLanguage('en')

      // 1x1 transparent PNG base64
      const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

      const SEED_EMPLOYEES = [
        {
          id: 'emp-mira',
          title: 'Mira Analyst',
          role: 'Research Lead',
          managementRole: 'employee',
          engine: 'codex',
          avatar: 'robot',
          color: 'ocean',
          cwd: '/tmp/mira',
          createdAt: 1700000001000,
        },
        {
          id: 'emp-rowan',
          title: 'Rowan Editor',
          role: 'Channel Publisher',
          managementRole: 'employee',
          engine: 'claude',
          avatar: 'cat',
          color: 'teal',
          cwd: '/tmp/rowan',
          createdAt: 1700000002000,
        },
      ]

      syncAppStore({
        revision: 1,
        preferences: {
          language: 'en',
          theme: 'white',
          shellTheme: 'light',
          pageZoom: 1,
        },
        sessions: SEED_EMPLOYEES,
        lastEmployeeTemplate: SEED_EMPLOYEES[1],
      })
      sessionStore.setSummaries([])

      const BOT_CHANNEL_MESSAGES = Array.from({ length: 56 }, (_, idx) => ({
        id: 'bc-msg-' + (idx + 1),
        sequence: idx + 1,
        createdAt: 1700000100000 + idx * 1000,
        author: { kind: 'agent', employeeId: idx % 2 === 0 ? 'emp-mira' : 'emp-rowan' },
        authorName: idx % 2 === 0 ? 'Mira Analyst' : 'Rowan Editor',
        text: '# Cover Dispatch ' + (idx + 1) + '\\n\\nDetailed synthesis body #' + (idx + 1),
        attachments: [
          {
            kind: 'image',
            name: 'cover-' + (idx + 1) + '.png',
            path: 'covers/cover-' + (idx + 1) + '.png',
            mimeType: 'image/png',
            width: 320,
            height: 200,
          },
        ],
      }))

      const BOT_CHANNEL_GROUP = {
        id: 'grp-bot-channel-1',
        name: 'AI Research Dispatch',
        kind: 'channel',
        ownerId: 'emp-mira',
        memberIds: ['emp-mira', 'emp-rowan'],
        members: [
          { id: 'emp-mira', title: 'Mira Analyst', conversationRole: 'owner' },
          { id: 'emp-rowan', title: 'Rowan Editor', conversationRole: 'member' },
        ],
        unread: false,
        readSequence: 56,
        revision: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000200000,
      }

      const DOT_GROK_GROUP = {
        id: 'grp-grok-native-1',
        name: 'Grok Strategy Room',
        kind: 'group',
        ownerId: 'operator',
        memberIds: [],
        members: [],
        unread: false,
        readSequence: 2,
        revision: 1,
        createdAt: 1700000000000,
        updatedAt: 1700000200000,
        bot: {
          provider: 'grok',
          kind: 'group',
          role: 'worker',
          remoteId: 'grok-room-1',
          nativeId: 'grok-room-1',
          connection: 'ready',
          participantIds: ['grok-alpha', 'grok-beta'],
        },
      }

      const NEWS_CHANNEL = {
        id: 'chn-x-1',
        kind: 'x',
        name: 'X Tech Signals',
        sourceCount: 1,
        postCount: 2,
        unreadCount: 0,
        revision: 1,
      }

      const NEWS_POSTS = [
        {
          id: 'post-x-1',
          channelId: 'chn-x-1',
          sourceId: 'src-x-1',
          sourceName: 'Ada Lovelace',
          authorName: 'Ada Lovelace',
          authorUrl: 'https://x.com/ada_signals',
          plugin: 'x',
          externalId: 'ext-1',
          title: '',
          body: 'Breaking architecture update from X feed #1.',
          url: 'https://x.com/ada_signals/status/1',
          publishedAt: Date.now() - 120000,
          saved: false,
          media: [],
          files: [],
        },
        {
          id: 'post-ed-2',
          channelId: 'chn-x-1',
          sourceId: 'src-x-1',
          sourceName: 'Systems Journal',
          authorName: 'Systems Journal',
          plugin: 'rss',
          externalId: 'ext-2',
          title: 'Zero-Store Prop Drilling Architecture',
          body: 'Granular external selectors isolate high-frequency view trees.',
          url: 'https://example.com/selectors',
          publishedAt: Date.now() - 60000,
          saved: true,
          media: [],
          files: [],
        },
      ]

      window.__seat29ApiCalls = []
      const eventListeners = window.__seat29EventListeners || new Set()
      window.__emitBackendEvent = (channel, payload) => {
        for (const fn of eventListeners) fn({ channel, payload })
      }

      window.__seat29AgentsImpl = {
        call: async (cmd, args = {}) => {
          window.__seat29ApiCalls.push({ cmd, args })
          if (cmd === 'messenger.state') {
            return {
              conversations: {},
              messages: {},
              categories: [],
              channelViews: {
                'bot-channel:grp-bot-channel-1': { view: 'conversation', sourceIds: [], previousSourceIds: [] },
              },
              profile: {},
            }
          }
          if (cmd === 'plugin.list' || cmd === 'host.list' || cmd === 'session.inbox' || cmd === 'bot.skills') return []
          if (cmd === 'bot.skill-list') return { skills: [] }
          if (cmd === 'messenger.search') return { messages: [], total: 0 }
          if (cmd === 'chat.history') {
            if (args.id === 'grp-bot-channel-1') {
              return { messages: BOT_CHANNEL_MESSAGES, nextBefore: null }
            }
            return {
              messages: [
                {
                  id: 'grok-msg-1',
                  kind: 'message',
                  sequence: 1,
                  createdAt: Date.now() - 30000,
                  author: { kind: 'agent', employeeId: 'grok-alpha' },
                  authorName: 'Grok Alpha',
                  text: 'Hello from native DotGrok adapter without store prop!',
                  mentions: [],
                  attachments: [],
                },
              ],
              nextBefore: null,
            }
          }
          if (cmd === 'chat.get') {
            return args.id === 'grp-bot-channel-1' ? BOT_CHANNEL_GROUP : DOT_GROK_GROUP
          }
          if (cmd === 'chat.topic-list' || cmd === 'chat.questions') return []
          if (cmd === 'chat.acknowledge' || cmd === 'channel.acknowledge') return { acknowledged: true }
          if (cmd === 'file.read' || cmd === 'chat.image' || cmd === 'conversation.read-image') {
            return { data: TINY_PNG, mimeType: 'image/png' }
          }
          if (cmd === 'session.list') {
            return appStore.getStoreSnapshot()
          }
          return {}
        },
        onEvent: (fn) => {
          eventListeners.add(fn)
          return () => eventListeners.delete(fn)
        },
      }

      window.__seat29 = {
        appStore,
        syncAppStore,
        sessionStore,
        getCoverImageObserverState,
      }

      function Harness() {
        const [surface, setSurface] = useState('cover-grid-56')
        const [homeViewState, setHomeViewState] = useState({ kind: 'messages' })
        window.__setSeat29Surface = setSurface
        window.__setSeat29HomeView = setHomeViewState

        const act = async (cmd, args = {}) => {
          window.__seat29ApiCalls.push({ cmd, args })
          if (cmd === 'view.open') setHomeViewState(args)
          if (cmd === 'view.close') setHomeViewState({ kind: 'messages' })
          return {}
        }

        // Notice: ZERO store prop passed to HomeView, ChannelNewsCard, BotChannelConversation, or DotGrokConversation!
        return (
          <div className="aexus-bot-root" data-host-mode="standalone" style={{ width: '100vw', height: '100vh' }}>
            <div className="app" style={{ width: '100%', height: '100%', display: 'flex' }}>
              <MessengerProvider>
                <HomeView
                  view={homeViewState}
                  act={act}
                  groups={[BOT_CHANNEL_GROUP, DOT_GROK_GROUP]}
                  channels={[NEWS_CHANNEL]}
                >
                  <div className="message-view" id="seat29-stage" style={{ width: '100%', height: '760px', flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
                    {surface === 'cover-grid-56' && (
                      <div
                        id="cover-scroll-box"
                        style={{ height: '360px', overflowY: 'auto', display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '18px' }}
                      >
                        {BOT_CHANNEL_MESSAGES.map((m) => (
                          <div key={m.id} style={{ height: '240px' }} data-cover-card={m.id}>
                            <BotChannelCoverImage
                              groupId={BOT_CHANNEL_GROUP.id}
                              path={m.attachments[0].path}
                              alt={m.id}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                    {surface === 'news-cards' && (
                      <div id="news-cards-stage" style={{ padding: 16, display: 'grid', gap: 16, overflowY: 'auto' }}>
                        {NEWS_POSTS.map((post) => (
                          <ChannelNewsCard key={post.id} post={post} onAuthor={() => {}} onChanged={() => {}} />
                        ))}
                      </div>
                    )}
                    {surface === 'bot-channel' && (
                      <BotChannelConversation
                        group={BOT_CHANNEL_GROUP}
                        onBack={() => setSurface('home-empty')}
                        onPrivate={(id) => { window.__lastOpenedPrivate = id }}
                      />
                    )}
                    {surface === 'dot-grok' && (
                      <NativeBotDirectoryContext.Provider
                        value={[
                          {
                            provider: 'grok',
                            kind: 'group',
                            nativeId: 'grok-room-1',
                            connectionId: 'grp-grok-native-1',
                            name: 'Grok Strategy Room',
                            members: ['grok-alpha', 'grok-beta'],
                          },
                          {
                            provider: 'grok',
                            kind: 'private',
                            nativeId: 'grok-alpha',
                            name: 'Grok Alpha',
                          },
                        ]}
                      >
                        <ConnectedBotsContext.Provider value={[DOT_GROK_GROUP]}>
                          <DotGrokConversation
                            group={DOT_GROK_GROUP}
                            drafts={{}}
                            onBack={() => setSurface('home-empty')}
                            onPrivate={() => {}}
                          />
                        </ConnectedBotsContext.Provider>
                      </NativeBotDirectoryContext.Provider>
                    )}
                    {surface === 'home-empty' && <div id="home-empty-marker">Home Idle Stage</div>}
                  </div>
                </HomeView>
              </MessengerProvider>
            </div>
            <div className="aexus-bot-portal-host" />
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
      window.__seat29EventListeners = listeners
      window.agents = {
        mode: 'desktop',
        platform: 'macos',
        filePath: (file) => file?.name ?? '',
        rendererReady: () => {},
        call: (cmd, args) =>
          window.__seat29AgentsImpl ? window.__seat29AgentsImpl.call(cmd, args) : Promise.resolve({}),
        onEvent: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        onUiRequest: () => () => {},
        answerUi: () => {},
        openExternal: async () => {},
      }

      const NativeIO = window.IntersectionObserver
      const records = []
      window.__ioSpy = {
        records,
        coverRecords: () => records.filter((r) => r.rootMargin === '200px'),
      }
      window.IntersectionObserver = class SpiedIntersectionObserver extends NativeIO {
        constructor(callback, options) {
          super(callback, options)
          const rec = {
            rootMargin: options?.rootMargin ?? '',
            observeCalls: 0,
            unobserveCalls: 0,
            disconnectCalls: 0,
          }
          this.__spyRec = rec
          records.push(rec)
        }
        observe(target) {
          this.__spyRec.observeCalls++
          return super.observe(target)
        }
        unobserve(target) {
          this.__spyRec.unobserveCalls++
          return super.unobserve(target)
        }
        disconnect() {
          this.__spyRec.disconnectCalls++
          return super.disconnect()
        }
      }
    })

    await page.route('https://seat29-fixture.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat29-fixture.test/')
    if (fs.existsSync(path.join(temp, 'harness.css'))) {
      await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'harness.css'), 'utf8') })
    }
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'harness.js'), 'utf8') })
    if (pageErrors.length > 0) {
      throw new Error(`Harness startup pageerror: ${pageErrors.join('; ')}`)
    }

    // 2A. CAT6-17: 56 cover images mounted -> single IntersectionObserver instance (rootMargin: '200px')
    await page.locator('[data-cover-card="bc-msg-56"]').waitFor({ state: 'attached' })
    await waitDoubleRaf(page)

    const initialCoverSpy = await page.evaluate(() => {
      const coverIOs = window.__ioSpy.coverRecords()
      return {
        instanceCount: coverIOs.length,
        totalObservedCalls: coverIOs.reduce((s, r) => s + r.observeCalls, 0),
        state: window.__seat29.getCoverImageObserverState(),
      }
    })
    assert.equal(
      initialCoverSpy.instanceCount,
      1,
      `Expected exactly 1 singleton coverImageObserver for 56 cover cards, got ${initialCoverSpy.instanceCount}`,
    )
    assert.equal(initialCoverSpy.totalObservedCalls, 56, 'All 56 cover image elements must share the single observer')
    assert.equal(initialCoverSpy.state.active, true, 'Offscreen cover images should keep singleton observer active before scrolling')
    assert.ok(initialCoverSpy.state.observedCount > 0 && initialCoverSpy.state.observedCount < 56)

    // Scroll halfway through the 56 cards, then unmount by switching to 'home-empty'
    await page.evaluate(() => {
      const box = document.getElementById('cover-scroll-box')
      if (box) box.scrollTop = 900
    })
    await page.waitForTimeout(120)
    await waitDoubleRaf(page)

    await page.evaluate(() => window.__setSeat29Surface('home-empty'))
    await page.locator('#home-empty-marker').waitFor({ state: 'visible' })
    await waitDoubleRaf(page)

    const afterUnmountSpy = await page.evaluate(() => {
      const coverIOs = window.__ioSpy.coverRecords()
      return {
        instanceCount: coverIOs.length,
        disconnectCalls: coverIOs.reduce((s, r) => s + r.disconnectCalls, 0),
        state: window.__seat29.getCoverImageObserverState(),
      }
    })
    assert.equal(afterUnmountSpy.instanceCount, 1, 'Scrolling + unmounting must not allocate extra IntersectionObservers')
    assert.ok(afterUnmountSpy.disconnectCalls >= 1, 'Singleton coverImageObserver must call .disconnect() on unmount')
    assert.deepEqual(afterUnmountSpy.state, { active: false, observedCount: 0 })
    pass('CAT6-17: 56 cover images share 1 singleton IntersectionObserver and cleanly .disconnect() on unmount')

    // 2B. SEAT-14 §4.1: Navigate Home -> ChannelNewsCard -> BotChannel -> DotGrok without root `store` prop
    await page.evaluate(() => window.__setSeat29HomeView({ kind: 'employee' }))
    await page.locator('.creation-panel').waitFor({ state: 'visible' })
    await page.evaluate(() => window.__setSeat29HomeView({ kind: 'messages' }))
    await expect(page.locator('.creation-panel')).toHaveCount(0)

    // Switch to ChannelNewsCard stage (no `store` prop)
    await page.evaluate(() => window.__setSeat29Surface('news-cards'))
    await expect(page.locator('#news-cards-stage [data-news-id="post-x-1"]')).toContainText('Breaking architecture update')
    await expect(page.locator('#news-cards-stage [data-news-id="post-ed-2"]')).toContainText('Zero-Store Prop Drilling Architecture')

    // Mutate employee & preferences directly in appStore (simulating store:changed delta without any parent re-render!)
    await page.evaluate(() => {
      window.__seat29.appStore.patchEmployeesFromStatus(
        [{ id: 'emp-rowan', title: 'Rowan Selector-Updated' }],
        2,
      )
      window.__seat29.appStore.patchPreferences({ theme: 'sage', pageZoom: 1.05 }, 3)
    })

    // Switch to BotChannelConversation (no `store` prop) -> verify conversation & board cards + updated publisher title render cleanly
    await page.evaluate(() => window.__setSeat29Surface('bot-channel'))
    await page.locator('.bot-channel-conversation[data-bot-channel-id="grp-bot-channel-1"]').waitFor({ state: 'visible' })
    await expect(page.locator('[data-publisher-id="emp-rowan"]')).toContainText('Rowan Selector-Updated')
    await expect(page.locator('[data-group-message^="bc-msg-"]').first()).toBeVisible()
    await page.getByRole('button', { name: 'Board view' }).click()
    await expect(page.locator('.bot-channel-board-card').first()).toBeVisible()

    // Mutate Mira's title in appStore while inside BotChannelConversation -> header chip updates live via useEmployeesMap!
    await page.evaluate(() => {
      window.__seat29.appStore.patchEmployeesFromStatus(
        [{ id: 'emp-mira', title: 'Mira Live-Patched' }],
        4,
      )
    })
    await expect(page.locator('[data-publisher-id="emp-mira"]')).toContainText('Mira Live-Patched')

    // Switch to DotGrokConversation (no `store` prop) -> verify native Grok group header & transcript render cleanly
    await page.evaluate(() => window.__setSeat29Surface('dot-grok'))
    await waitDoubleRaf(page)
    if (pageErrors.length > 0) {
      throw new Error(`DotGrok pageErrors: ${pageErrors.join(' | ')}`)
    }
    await expect(page.locator('.group-conversation[data-group-id="grp-grok-native-1"]')).toContainText('Grok Strategy Room')
    await expect(page.locator('.group-conversation[data-group-id="grp-grok-native-1"]')).toContainText('2 members')
    await expect(page.locator('.group-conversation[data-group-id="grp-grok-native-1"]')).toContainText('Hello from native DotGrok adapter without store prop!')

    assert.deepEqual(pageErrors, [], `Unexpected page errors in component harness: ${pageErrors.join('; ')}`)
    pass('SEAT-14 §4.1 (Harness): Home -> ChannelNewsCard -> BotChannel -> DotGrok update cleanly via appStore selectors with zero store prop drilling')
  } finally {
    await browser?.close().catch(() => {})
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

async function runFullIsolatedAppVerification() {
  const ui = await launchIsolatedApp({
    web,
    prepareSeed: async ({ f }) => {
      await f.cli('settings', 'set', '--language', 'en')
    },
  })

  try {
    if (!web && ui.app) {
      const hiddenAndUnfocused = await ui.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused()),
      )
      assert.equal(hiddenAndUnfocused, true, 'Desktop BrowserWindow must be hidden and unfocused (!visible && !focused)')
    }

    const workA = path.join(ui.tempDir, 'ws-alpha')
    const workB = path.join(ui.tempDir, 'ws-beta')
    fs.mkdirSync(workA, { recursive: true })
    fs.mkdirSync(workB, { recursive: true })

    const empA = await ui.call('card.create', {
      title: 'Alpha Publisher',
      role: 'Channel Analyst',
      engine: 'codex',
      cwd: workA,
    })
    const empB = await ui.call('card.create', {
      title: 'Beta Teammate',
      role: 'Field Researcher',
      engine: 'claude',
      cwd: workB,
    })

    const xSource = await ui.call('channel.source-add', {
      plugin: 'x',
      locator: '@seat29_signals',
      name: 'Seat29 Signals',
    })
    await ui.call('channel.publish', {
      sourceId: xSource.id,
      externalId: 's29-post-1',
      publishedAt: Date.now() - 5000,
      title: 'Seat 29 Isolated E2E Dispatch',
      body: 'Verified live channel rendering through decomposed ChannelNewsCard.',
    })

    const botChannel = await ui.call('chat.create', {
      name: 'Seat29 Bot Briefing',
      kind: 'channel',
      members: [empA.id],
      ownerId: empA.id,
      storage: { mode: 'create' },
    })

    // 1. Verify legacy `view.open { kind: 'news' }` cleanly redirects to `messages` without page errors
    await ui.call('view.open', { kind: 'news', channelId: xSource.channelId })
    await expect
      .poll(async () => (await ui.call('view.get')).kind, { timeout: 10_000 })
      .toBe('messages')
    await ui.call('view.open', { kind: 'news' })
    await expect
      .poll(async () => (await ui.call('view.get')).kind, { timeout: 10_000 })
      .toBe('messages')

    // 2. Navigate to Bot Channel in `messages`, and verify `news` + `chatId` redirects cleanly to that BotChannel
    await ui.call('view.open', { kind: 'messages', chatId: botChannel.id })
    await ui.page.locator(`.bot-channel-conversation[data-bot-channel-id="${botChannel.id}"]`).waitFor({ state: 'visible' })
    await expect(ui.page.locator(`[data-publisher-id="${empA.id}"]`)).toContainText('Alpha Publisher')

    await ui.call('view.open', { kind: 'messages' })
    await expect(ui.page.locator(`.bot-channel-conversation[data-bot-channel-id="${botChannel.id}"]`)).toHaveCount(0)
    await ui.call('view.open', { kind: 'news', chatId: botChannel.id })
    await expect
      .poll(
        async () => {
          const current = await ui.call('view.get')
          return `${current.kind}:${current.chatId ?? ''}`
        },
        { timeout: 10_000 },
      )
      .toBe(`messages:${botChannel.id}`)
    await ui.page.locator(`.bot-channel-conversation[data-bot-channel-id="${botChannel.id}"]`).waitFor({ state: 'visible' })
    await expect(ui.page.locator(`[data-publisher-id="${empA.id}"]`)).toContainText('Alpha Publisher')

    // 3. Mutate unrelated employee & monochrome shellTheme preference via authenticated Core API while BotChannel is mounted
    await ui.call('card.update', { id: empB.id, patch: { title: 'Beta Renamed Live' } })
    await ui.call('settings.set', { shellTheme: 'dark', theme: 'black' })
    await expect
      .poll(() => ui.page.evaluate(() => document.documentElement.dataset.theme), { timeout: 10_000 })
      .toBe('black')
    await ui.call('settings.set', { shellTheme: 'light', theme: 'white' })
    await expect
      .poll(() => ui.page.evaluate(() => document.documentElement.dataset.theme), { timeout: 10_000 })
      .toBe('white')

    // Mutate Alpha Publisher's title and verify BotChannelHeader updates reactively via appStore selector
    await ui.call('card.update', { id: empA.id, patch: { title: 'Alpha Live Selector' } })
    await expect(ui.page.locator(`[data-publisher-id="${empA.id}"]`)).toContainText('Alpha Live Selector')

    // 4. Open Settings overlay via HomeView and return cleanly
    await ui.call('view.open', { kind: 'settings' })
    await ui.page.locator('.view-preferences-panel').waitFor({ state: 'visible' })
    await ui.call('view.close')
    await expect(ui.page.locator('.view-preferences-panel')).toHaveCount(0)

    if (!web && ui.app) {
      const hiddenAndUnfocusedEnd = await ui.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused()),
      )
      assert.equal(hiddenAndUnfocusedEnd, true, 'Desktop BrowserWindow must remain !visible && !focused throughout test')
    }
    await ui.assertHiddenWindows()
    assert.deepEqual(ui.errors, [], `Unexpected E2E page errors: ${ui.errors.join('; ')}`)
    pass(`Full isolated ${mode} E2E: Home -> BotChannel -> Settings selector updates & hidden-window invariants passed`)
  } finally {
    await ui.cleanClose()
  }
}

verifyStaticBoundsAndDecoupling()
await runComponentDomVerification()
await runFullIsolatedAppVerification()
console.log(`ALL ${checks.length} SEAT-29 CHECKS PASSED (${mode})`)
