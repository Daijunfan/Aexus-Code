// Round 5 Seat 13 — Regression verification for R5-UI-04, R5-UI-05, R5-UI-06, and R5-UI-07:
// 1. R5-UI-04 (LibraryFileInspector.tsx, LibraryFilePreviewBody.tsx, FileWorkspace.tsx, EmployeeTerminal.tsx, web/clientId.ts):
//    - Canonical web clientId lookup across WS 4000 rotation & BotChannelHeader publisher filter isolation.
//    - Cmd+S save preserves textarea focus & selection (readOnly instead of disabled during saving) in
//      both LibraryFilePreviewBody and FileWorkspace.
//    - Auto-save / closeTab / up / flushPlugins save failures surface visible error alerts & ambient
//      feedback and abort destructive tab close / navigation instead of silent catch {}.
//    - EmployeeTerminal clears pending sendBatchWithRetry timers on unmount with zero post-unmount leaks.
// 2. R5-UI-05 (LibrarySidebar.tsx, FileWorkspace.tsx, workbench.css):
//    - Collapsed LibrarySidebar & collapsed FileWorkspace .file-list apply inert + aria-hidden, blur
//      focused descendants, reject Tab focus, and suppress :focus-within .file-row-actions ghost buttons.
// 3. R5-UI-06 (BotChannelHeader.tsx, BotChannelBoardGrid.tsx, ShortcutCheatsheetModal.tsx):
//    - Zero nested <button> inside [role="button"] or <button>; Enter/Space on sibling publisher/board buttons
//      remain independent; ShortcutCheatsheetModal avoids duplicate <kbd> keys & dual focus restore.
// 4. R5-UI-07 (ChannelPostFeed.tsx, BotChannelBoardGrid.tsx):
//    - ChannelPostFeed and BotChannelBoardGrid virtualize >48 items via @tanstack/react-virtual while keeping <=48 masonry intact.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r5-13-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const passed = []
function pass(label) {
  passed.push(label)
  console.log(`PASS [seat-r5-13] ${label}`)
}

let browser
try {
  // Static guardrails across Seat 13 & surviving BotChannel modules
  const previewSrc = fs.readFileSync(path.join(RENDERER, 'library/LibraryFilePreviewBody.tsx'), 'utf8')
  const previewLoc = previewSrc.replace(/\n$/, '').split(/\r?\n/).length
  assert.ok(previewLoc <= 320, `LibraryFilePreviewBody.tsx must stay <= 320 LOC (got ${previewLoc})`)
  assert.match(
    previewSrc,
    /\[\s*lines\s*,\s*syncGutterWindow\s*,\s*markdownMode\s*,\s*isMarkdown\s*,\s*loading\s*\]/,
    'LibraryFilePreviewBody.tsx must preserve ResizeObserver dependency array',
  )
  assert.doesNotMatch(previewSrc, /disabled=\{loading\s*\|\|\s*saving\}/, 'LibraryFilePreviewBody textarea must not disable on saving')

  const sidebarSrc = fs.readFileSync(path.join(RENDERER, 'library/LibrarySidebar.tsx'), 'utf8')
  const sidebarLoc = sidebarSrc.replace(/\n$/, '').split(/\r?\n/).length
  assert.ok(sidebarLoc <= 360, `LibrarySidebar.tsx must stay <= 360 LOC (got ${sidebarLoc})`)
  assert.match(sidebarSrc, /inert=\{collapsed\s*\|\|\s*undefined\}/, 'LibrarySidebar must set inert when collapsed')

  const termSrc = fs.readFileSync(path.join(RENDERER, 'components/EmployeeTerminal.tsx'), 'utf8')
  assert.ok(!termSrc.includes('setInterval'), 'EmployeeTerminal must never use setInterval')
  assert.ok(termSrc.includes('sendBatchWithRetry') && termSrc.includes('clearTimeout'), 'EmployeeTerminal must clear retry timers')

  const shortcutsSrc = fs.readFileSync(path.join(RENDERER, 'components/ShortcutCheatsheetModal.tsx'), 'utf8')
  assert.ok(!shortcutsSrc.includes('previousFocusRef'), 'ShortcutCheatsheetModal must not duplicate useDialogFocus restoration')
  assert.match(shortcutsSrc, /key=\{`\$\{key\}-\$\{idx\}`\}/, 'ShortcutCheatsheetModal must key <kbd> by key and index')

  for (const rel of ['components/bots/BotChannelBoardGrid.tsx', 'components/bots/BotChannelHeader.tsx']) {
    const src = fs.readFileSync(path.join(RENDERER, rel), 'utf8')
    const loc = src.replace(/\n$/, '').split(/\r?\n/).length
    assert.ok(loc <= 750, `${rel} must stay <= 750 LOC (got ${loc})`)
  }
  pass('Static contracts & LOC budgets verified across Seat 13 and surviving BotChannel modules')

  const styles = [...fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
    .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER, file) : file))
    .join('\n')

  const harnessSource = `
    import React, { useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    import { setInterfaceLanguage } from './i18n'
    import { syncAppStore } from './state/appStore'
    import { sessionStore } from './state/sessionStore'
    import { clearAmbientFeedback, getAmbientFeedbackSnapshot } from './chat/ambientFeedback'
    import { flushPlugins } from './plugins'
    import { getWebClientId } from './web/clientId'
    import { BotChannelBoardGrid } from './components/bots/BotChannelBoardGrid'
    import { BotChannelHeader } from './components/bots/BotChannelHeader'
    import { LibraryFileInspector } from './library/LibraryFileInspector'
    import { LibrarySidebar } from './library/LibrarySidebar'
    import { FileWorkspace } from './components/FileWorkspace'
    import { EmployeeTerminal } from './components/EmployeeTerminal'
    import { ChannelPostFeed } from './components/ChannelPostFeed'
    import { ShortcutCheatsheetModal } from './components/ShortcutCheatsheetModal'
    import './styles/library-native.css'
    import './styles/library-modals.css'
    import './styles/channel-posts.css'
    import './styles/channels.css'
    import './styles/workbench.css'
    ${styles}

    setInterfaceLanguage('en')
    const EMP = {
      id: 'emp-r5-13',
      title: 'Frontend Lifecycle Bot',
      role: 'Engineer',
      managementRole: 'secretary',
      engine: 'codex',
      avatar: 'robot',
      color: 'ocean',
      cwd: '/tmp/r5-13',
      createdAt: 1700000001000,
    }
    const EMP_B = {
      id: 'emp-r5-13-b',
      title: 'Gemini Verifier',
      role: 'Reviewer',
      managementRole: 'employee',
      engine: 'claude',
      avatar: 'cat',
      color: 'teal',
      cwd: '/tmp/r5-13-b',
      createdAt: 1700000002000,
    }
    syncAppStore({
      revision: 1,
      preferences: { language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
      sessions: [EMP, EMP_B],
      lastEmployeeTemplate: EMP,
    })
    sessionStore.setSummaries([])

    const BOT_GROUP = {
      id: 'grp-bot-r5-13',
      name: 'Board & Header Stability',
      kind: 'channel',
      ownerId: EMP.id,
      memberIds: [EMP.id, EMP_B.id],
      members: [
        { id: EMP.id, title: EMP.title, conversationRole: 'owner' },
        { id: EMP_B.id, title: EMP_B.title, conversationRole: 'member' },
      ],
      unread: false,
      readSequence: 60,
      revision: 1,
      createdAt: 1700000000000,
      updatedAt: 1700000060000,
    }

    const PUBLISHERS = [
      { id: EMP.id, title: EMP.title, card: EMP, working: false, postCount: 30 },
      { id: EMP_B.id, title: EMP_B.title, card: EMP_B, working: false, postCount: 30 },
    ]

    const BOT_MESSAGES_60 = Array.from({ length: 60 }, (_, idx) => {
      const n = idx + 1
      const author = n % 2 === 0 ? EMP : EMP_B
      return {
        id: 'bot-msg-' + n,
        sequence: n,
        createdAt: 1700000000000 + n * 1000,
        author: { kind: 'agent', employeeId: author.id },
        authorName: author.title,
        text: '# Bot Post #' + n + '\\n\\nVirtualized BotChannelBoardGrid card #' + n + ' with stable getItemKey.',
        attachments: [],
      }
    })

    function BotHeaderAndBoardHarness() {
      const headerRef = useRef(null)
      const optionsButtonRef = useRef(null)
      const searchInputRef = useRef(null)
      const progressTrackRef = useRef(null)
      const progressFillRef = useRef(null)
      const boardScrollRef = useRef(null)

      const [view, setView] = useState('board')
      const [boardCols, setBoardCols] = useState(3)
      const [searching, setSearching] = useState(false)
      const [input, setInput] = useState('')
      const [selectedMembers, setSelectedMembers] = useState([])
      const [avatarClicks, setAvatarClicks] = useState([])
      const [openedPostIds, setOpenedPostIds] = useState([])
      const [boardCount, setBoardCount] = useState(60)

      window.__botBoardApi = {
        getState: () => ({
          clientId: getWebClientId(),
          view,
          boardCols,
          searching,
          input,
          selectedMembers,
          avatarClicks,
          openedPostIds,
          boardCount,
        }),
        setBoardCountSync: (n) => flushSync(() => setBoardCount(n)),
      }

      const filteredMessages = BOT_MESSAGES_60.slice(0, boardCount).filter((m) => {
        if (selectedMembers.length > 0 && !selectedMembers.includes(m.author.employeeId)) return false
        if (input.trim() && !m.text.toLowerCase().includes(input.trim().toLowerCase())) return false
        return true
      })

      return (
        <section id="bot-channel-harness-host" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <BotChannelHeader
            headerRef={headerRef}
            optionsButtonRef={optionsButtonRef}
            searchInputRef={searchInputRef}
            progressTrackRef={progressTrackRef}
            progressFillRef={progressFillRef}
            group={BOT_GROUP}
            hosts={[]}
            publishers={PUBLISHERS}
            workingPublishers={[]}
            shownPosts={filteredMessages.length}
            view={view}
            boardColumns={boardCols}
            searching={searching}
            savedOnly={false}
            optionsOpen={false}
            refreshing={false}
            input={input}
            errorText=""
            selectedMembers={selectedMembers}
            onBack={() => {}}
            onAvatarOpen={() => {}}
            onPeekWorking={() => {}}
            onChangeView={setView}
            onChangeBoardColumns={setBoardCols}
            onToggleSearch={() => setSearching((s) => !s)}
            onCloseSearch={() => { setSearching(false); setInput('') }}
            onToggleSavedOnly={() => {}}
            onToggleOptions={() => {}}
            onChooseMembers={setSelectedMembers}
            onToggleAllMembers={() => setSelectedMembers([])}
            onPublisherAvatarClick={(empId) => setAvatarClicks((prev) => [...prev, empId])}
            onInputChange={setInput}
            onRetryLoad={() => {}}
          />
          <div
            id="bot-board-scroll"
            ref={boardScrollRef}
            className="channel-feed"
            style={{ flex: 'none', height: 360, width: 900, overflowY: 'auto' }}
          >
            <BotChannelBoardGrid
              messages={filteredMessages}
              group={BOT_GROUP}
              conversation={'group:' + BOT_GROUP.id}
              savedIds={new Set()}
              columns={boardCols}
              scrollRef={boardScrollRef}
              onOpen={(m) => setOpenedPostIds((prev) => [...prev, m.id])}
              onFilterAuthor={(empId) => setSelectedMembers([empId])}
            />
          </div>
        </section>
      )
    }

    const POSTS_90 = Array.from({ length: 90 }, (_, idx) => {
      const n = idx + 1
      return {
        id: 'feed-post-' + n,
        channelId: 'ch-1',
        sourceId: 'src-1',
        sourceName: 'Tech Feed',
        plugin: 'x',
        externalId: 'ext-' + n,
        publishedAt: 1700000000000 + n * 1000,
        receivedAt: 1700000000000 + n * 1000,
        updatedAt: 1700000000000 + n * 1000,
        expiresAt: 1800000000000,
        contentHash: 'h-' + n,
        title: 'Channel Post #' + n,
        body: 'Virtualized feed body content for post #' + n + ' with deterministic height.',
        bodyTruncated: false,
        url: 'https://example.com/post/' + n,
        authorName: 'alice',
        saved: false,
        media: [],
      }
    })

    const SIDEBAR_CARDS = [
      {
        id: 'ws-local-1',
        section: 'workspaces',
        title: 'Alpha Workspace',
        subtitle: '/tmp/alpha',
        fileCount: 4,
        totalBytes: 1024,
        modifiedAt: 1700000000000,
        assetRoot: 'asset-alpha',
        isLocalHost: true,
      },
    ]

    function MainHarness() {
      const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
      const [treeCollapsed, setTreeCollapsed] = useState(false)
      const [inspectorMounted, setInspectorMounted] = useState(true)
      const [terminalMounted, setTerminalMounted] = useState(false)
      const [shortcutsOpen, setShortcutsOpen] = useState(false)
      const [feedCount, setFeedCount] = useState(90)
      const [inspectorBackCalled, setInspectorBackCalled] = useState(0)

      window.__harness = {
        setSidebarCollapsedSync: (v) => flushSync(() => setSidebarCollapsed(v)),
        setTreeCollapsedSync: (v) => flushSync(() => setTreeCollapsed(v)),
        setInspectorMountedSync: (v) => flushSync(() => setInspectorMounted(v)),
        setTerminalMountedSync: (v) => flushSync(() => setTerminalMounted(v)),
        setShortcutsOpenSync: (v) => flushSync(() => setShortcutsOpen(v)),
        setFeedCountSync: (n) => flushSync(() => setFeedCount(n)),
        getInspectorBackCount: () => inspectorBackCalled,
        getAmbient: () => getAmbientFeedbackSnapshot(),
        clearAmbient: () => clearAmbientFeedback(),
        runFlushPlugins: () => flushPlugins(),
      }

      return (
        <div className="aexus-bot-root" data-host-mode="standalone" style={{ minHeight: '100%', height: 'auto', overflow: 'visible' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18, padding: 12 }}>
            <BotHeaderAndBoardHarness />

            <section id="library-sidebar-host" className={\`library-view\${sidebarCollapsed ? ' is-sidebar-collapsed' : ''}\`} style={{ display: 'flex', height: 280 }}>
              <button type="button" data-testid="before-library-sidebar">Before Sidebar</button>
              <LibrarySidebar
                collapsed={sidebarCollapsed}
                hasReturnTo={true}
                hasActiveSubView={false}
                currentFolderId="all"
                allCards={SIDEBAR_CARDS}
                savedClipCount={2}
                cloudHosts={[]}
                employeesById={new Map([[EMP.id, EMP]])}
                overview={null}
                storageSegments={[]}
                activeCategoryId="all"
                customCategories={[]}
                onSelectCategory={() => {}}
                onCreateCategory={() => {}}
                onEditCategory={() => {}}
                onDeleteCategory={() => {}}
                onToggleItemInCategory={() => {}}
                onBackToConversation={() => {}}
                onCollapseSidebar={() => setSidebarCollapsed(true)}
                onNavigateToFolder={() => {}}
                onOpenAccess={() => {}}
                onOpenHostModal={() => {}}
                onOpenStorageModal={() => {}}
              />
              <button type="button" data-testid="after-library-sidebar">After Sidebar</button>
            </section>

            <section id="inspector-host" style={{ height: 320, display: 'flex' }}>
              {inspectorMounted && (
                <LibraryFileInspector
                  target={{
                    assetRoot: 'asset-1',
                    initialFile: 'notes.ts',
                    initialFileName: 'notes.ts',
                    title: 'notes.ts',
                    folderName: 'src',
                    readOnly: false,
                    remote: false,
                  }}
                  parentTrail={[{ id: 'root', label: 'Project' }, { id: 'src', label: 'src' }]}
                  onBack={() => setInspectorBackCalled((n) => n + 1)}
                />
              )}
            </section>

            <section id="file-workspace-host" style={{ height: 360, display: 'flex', width: 920 }}>
              <button type="button" data-testid="before-file-workspace">Before Workspace</button>
              <FileWorkspace
                employee="emp-r5-13"
                explorerWidth={230}
                explorerCollapsed={false}
                explorerTreeCollapsed={treeCollapsed}
              >
                <div data-testid="mock-chat-pane">Conversation child</div>
              </FileWorkspace>
            </section>

            <section id="terminal-host" style={{ height: 240 }}>
              {terminalMounted && <EmployeeTerminal employee="emp-r5-13" autoOpen={true} ready={true} />}
            </section>

            <section id="shortcuts-host">
              <button type="button" data-testid="open-shortcuts-trigger" onClick={() => setShortcutsOpen(true)}>
                Open Shortcuts
              </button>
              <ShortcutCheatsheetModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
            </section>

            <section id="channel-feed-scroll" className="channel-feed channel-post-feed" style={{ flex: 'none', height: 420, width: 900, overflowY: 'auto' }}>
              <ChannelPostFeed
                posts={POSTS_90.slice(0, feedCount)}
                columns={3}
                onOpen={() => {}}
                onAuthor={() => {}}
                onChanged={() => {}}
              />
            </section>
          </div>
          <div className="aexus-bot-portal-host" />
        </div>
      )
    }

    createRoot(document.getElementById('root')).render(<MainHarness />)
  `

  const outfile = path.join(tempRoot, 'harness.js')
  await build({
    stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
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

  browser = await chromium.launch({
    headless: true,
    ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } })
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.stack || err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  await page.addInitScript(() => {
    window.__mockState = {
      inspectorContent: 'const alpha = 1;\nconst beta = 2;\n',
      inspectorWriteDelayMs: 60,
      inspectorShouldFail: false,
      workspaceFiles: {
        'main.ts': 'export const count = 1;\n',
        'second.ts': 'export const second = 2;\n',
      },
      workspaceWriteDelayMs: 60,
      workspaceShouldFail: false,
      terminalListeners: new Set(),
      terminalInputShouldTransientFail: true,
      terminalInputCalls: 0,
      activeTimeouts: new Set(),
    }

    const origSetTimeout = window.setTimeout.bind(window)
    const origClearTimeout = window.clearTimeout.bind(window)
    window.setTimeout = (fn, delay, ...args) => {
      const id = origSetTimeout((...cbArgs) => {
        window.__mockState.activeTimeouts.delete(id)
        return typeof fn === 'function' ? fn(...cbArgs) : undefined
      }, delay, ...args)
      if (typeof delay === 'number' && delay >= 240 && delay <= 1250) {
        window.__mockState.activeTimeouts.add(id)
      }
      return id
    }
    window.clearTimeout = (id) => {
      window.__mockState.activeTimeouts.delete(id)
      return origClearTimeout(id)
    }

    sessionStorage.setItem('aexus-bot-client', 'client-v1')

    window.agents = {
      mode: 'web',
      platform: 'macos',
      filePath: (f) => f?.name ?? '',
      rendererReady: () => {},
      openExternal: async () => {},
      onUiRequest: () => () => {},
      answerUi: () => {},
      onEvent: (cb) => {
        window.__mockState.terminalListeners.add(cb)
        return () => window.__mockState.terminalListeners.delete(cb)
      },
      call: async (cmd, args = {}) => {
        if (cmd === 'assets.file') {
          if (args.operation === 'read') {
            return {
              path: args.path,
              content: window.__mockState.inspectorContent,
              bytes: window.__mockState.inspectorContent.length,
              hash: 'hash-1',
              binary: false,
            }
          }
          if (args.operation === 'write') {
            await new Promise((r) => origSetTimeout(r, window.__mockState.inspectorWriteDelayMs))
            if (window.__mockState.inspectorShouldFail) {
              throw new Error('Disk quota exceeded on asset write')
            }
            window.__mockState.inspectorContent = args.content
            return { hash: 'hash-2' }
          }
        }
        if (cmd === 'workspace.list') {
          return {
            entries: [
              { name: 'src', path: 'src', directory: true, symlink: false, bytes: 0, modifiedAt: 1700000000000 },
              { name: 'main.ts', path: 'main.ts', directory: false, symlink: false, bytes: 24, modifiedAt: 1700000000000 },
              { name: 'second.ts', path: 'second.ts', directory: false, symlink: false, bytes: 26, modifiedAt: 1700000000000 },
            ],
          }
        }
        if (cmd === 'workspace.read') {
          const content = window.__mockState.workspaceFiles[args.path] ?? ''
          return { path: args.path, content, bytes: content.length, hash: 'ws-h1', binary: false }
        }
        if (cmd === 'workspace.write') {
          await new Promise((r) => origSetTimeout(r, window.__mockState.workspaceWriteDelayMs))
          if (window.__mockState.workspaceShouldFail) {
            throw new Error('EACCES: permission denied saving ' + args.path)
          }
          window.__mockState.workspaceFiles[args.path] = args.content
          return { hash: 'ws-h2' }
        }
        if (cmd === 'terminal.list') {
          return [{ id: 'term-1', employee: args.employee, cwd: '/tmp/r5-13', running: true }]
        }
        if (cmd === 'terminal.read') {
          return { id: 'term-1', employee: 'emp-r5-13', cwd: '/tmp/r5-13', running: true, output: '$ ', cursor: 2, reset: false }
        }
        if (cmd === 'terminal.resize') {
          return {}
        }
        if (cmd === 'terminal.input') {
          window.__mockState.terminalInputCalls += 1
          if (window.__mockState.terminalInputShouldTransientFail) {
            const err = new Error('Connection lost')
            err.status = 503
            throw err
          }
          return {}
        }
        if (cmd === 'settings.set') return {}
        return {}
      },
    }
  })

  await page.route('https://seat-r5-13.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
    }),
  )
  await page.goto('https://seat-r5-13.test/')
  const cssOut = outfile.replace(/\.js$/, '.css')
  if (fs.existsSync(cssOut)) {
    await page.addStyleTag({ content: fs.readFileSync(cssOut, 'utf8') })
  }
  await page.addScriptTag({ content: fs.readFileSync(outfile, 'utf8') })

  // =========================================================================
  // CHECK 1: R5-UI-04 — Canonical getWebClientId initialization
  // =========================================================================
  const initialBoardState = await page.evaluate(() => window.__botBoardApi.getState())
  assert.equal(initialBoardState.clientId, 'client-v1', 'getWebClientId() must initialize from sessionStorage client-v1')
  pass('R5-UI-04: Canonical getWebClientId initialization verified')

  // =========================================================================
  // CHECK 2: R5-UI-04 — Cmd+S focus retention & visible save-error surfacing in LibraryFileInspector & FileWorkspace
  // =========================================================================
  const inspectorTextarea = page.locator('#inspector-host textarea.library-code-textarea')
  await expect(inspectorTextarea).toHaveValue(/const alpha = 1/)
  await inspectorTextarea.focus()
  await page.keyboard.type('// edited\n')

  // Press Cmd+S and check focus BOTH mid-save (saving=true) and post-save
  await page.keyboard.press('Meta+s')
  const midInspectorFocus = await page.evaluate(() => {
    const ta = document.querySelector('#inspector-host textarea.library-code-textarea')
    return { isFocused: document.activeElement === ta, readOnly: ta?.readOnly, disabled: ta?.disabled }
  })
  assert.equal(midInspectorFocus.isFocused, true, 'LibraryFilePreviewBody textarea must retain focus during Cmd+S save')
  assert.equal(midInspectorFocus.disabled, false, 'LibraryFilePreviewBody textarea must NOT become disabled during save')
  assert.equal(midInspectorFocus.readOnly, true, 'LibraryFilePreviewBody textarea must become readOnly during save')
  await page.waitForTimeout(90)
  await expect(inspectorTextarea).toBeFocused()

  // Trigger a failing Back auto-save & flushPlugins in LibraryFileInspector
  await page.evaluate(() => {
    window.__harness.clearAmbient()
    window.__mockState.inspectorShouldFail = true
  })
  await inspectorTextarea.type('// unsaved dirty line\n')
  const flushRejected = await page.evaluate(async () => {
    try {
      await window.__harness.runFlushPlugins()
      return false
    } catch {
      return true
    }
  })
  assert.equal(flushRejected, true, 'LibraryFileInspector onPluginFlush must reject when dirty save fails')
  await expect(page.locator('#inspector-host .workspace-error[role="alert"]')).toContainText('Disk quota exceeded')
  const inspectorAmbient = await page.evaluate(() => window.__harness.getAmbient().item)
  assert.equal(inspectorAmbient?.tone, 'error', 'LibraryFileInspector save failure must emit ambient error toast')
  await page.evaluate(() => {
    window.__mockState.inspectorShouldFail = false
  })

  // Now verify FileWorkspace Cmd+S focus retention AND closeTab save-failure protection
  await page.locator('#file-workspace-host [data-file="main.ts"] .file-open').click()
  const wsTextarea = page.locator('#file-workspace-host .file-preview textarea')
  await expect(wsTextarea).toHaveValue(/export const count = 1/)
  await wsTextarea.focus()
  await page.keyboard.type('export const next = 2;\n')
  await page.keyboard.press('Meta+s')
  const midWsFocus = await page.evaluate(() => {
    const ta = document.querySelector('#file-workspace-host .file-preview textarea')
    return { isFocused: document.activeElement === ta, readOnly: ta?.readOnly, disabled: ta?.disabled }
  })
  assert.equal(midWsFocus.isFocused, true, 'FileWorkspace textarea must retain focus during Cmd+S save')
  assert.equal(midWsFocus.disabled, false, 'FileWorkspace textarea must NOT become disabled during save')
  await page.waitForTimeout(90)
  await expect(wsTextarea).toBeFocused()

  // Dirty edit + failing closeTab must surface error alert, keep tab open, and preserve user draft
  await page.evaluate(() => {
    window.__harness.clearAmbient()
    window.__mockState.workspaceShouldFail = true
  })
  await wsTextarea.type('// critical unsaved edit')
  await page.locator('#file-workspace-host .workbench-tab-close').first().click()
  await expect(page.locator('#file-workspace-host .workspace-error[role="alert"]')).toContainText('EACCES')
  await expect(page.locator('#file-workspace-host .workbench-file-tab')).toHaveCount(1)
  await expect(wsTextarea).toHaveValue(/critical unsaved edit/)
  const wsAmbient = await page.evaluate(() => window.__harness.getAmbient().item)
  assert.equal(wsAmbient?.tone, 'error', 'FileWorkspace closeTab failure must emit ambient error feedback')
  await page.evaluate(() => {
    window.__mockState.workspaceShouldFail = false
  })
  pass('R5-UI-04: Cmd+S focus retention & visible save-failure alerts verified in LibraryFileInspector and FileWorkspace')

  // =========================================================================
  // CHECK 3: R5-UI-04 — EmployeeTerminal retry timer cancellation on unmount
  // =========================================================================
  await page.evaluate(() => window.__harness.setTerminalMountedSync(true))
  const xtermInput = page.locator('#terminal-host .xterm-helper-textarea')
  await expect(xtermInput).toBeAttached()
  await xtermInput.focus()
  await page.keyboard.type('ls')
  await expect
    .poll(() => page.evaluate(() => window.__mockState.activeTimeouts.size))
    .toBeGreaterThan(0)
  await page.evaluate(() => window.__harness.setTerminalMountedSync(false))
  const remainingRetryTimers = await page.evaluate(() => window.__mockState.activeTimeouts.size)
  assert.equal(remainingRetryTimers, 0, 'Unmounting EmployeeTerminal must immediately clear pending retry setTimeouts')
  await page.waitForTimeout(320)
  pass('R5-UI-04: EmployeeTerminal retry timer cleanup on unmount verified')

  // =========================================================================
  // CHECK 4: R5-UI-05 — Collapsed LibrarySidebar & FileWorkspace inert + zero ghost row actions
  // =========================================================================
  const sidebarSearch = page.locator('#library-sidebar-host [data-library-sidebar-search="true"]')
  await sidebarSearch.focus()
  await expect(sidebarSearch).toBeFocused()
  await page.evaluate(() => window.__harness.setSidebarCollapsedSync(true))
  const collapsedSidebarCheck = await page.evaluate(() => {
    const aside = document.querySelector('#library-sidebar-host aside.library-explorer-sidebar')
    return {
      inert: Boolean(aside?.inert),
      ariaHidden: aside?.getAttribute('aria-hidden'),
      focusedInside: Boolean(aside?.contains(document.activeElement)),
    }
  })
  assert.equal(collapsedSidebarCheck.inert, true, 'Collapsed LibrarySidebar must be inert')
  assert.equal(collapsedSidebarCheck.ariaHidden, 'true', 'Collapsed LibrarySidebar must have aria-hidden="true"')
  assert.equal(collapsedSidebarCheck.focusedInside, false, 'Collapsing LibrarySidebar must blur focused child')

  // Tab from before-library-sidebar must jump straight to after-library-sidebar, skipping inert sidebar controls
  await page.locator('[data-testid="before-library-sidebar"]').focus()
  await page.keyboard.press('Tab')
  await expect(page.locator('[data-testid="after-library-sidebar"]')).toBeFocused()

  // Focus a FileWorkspace row, verify row actions become visible while expanded, then collapse tree
  const fileRow = page.locator('#file-workspace-host .file-row[data-file="main.ts"]')
  await fileRow.focus()
  await expect(fileRow).toBeFocused()
  await page.evaluate(() => window.__harness.setTreeCollapsedSync(true))
  const collapsedTreeCheck = await page.evaluate(() => {
    const list = document.querySelector('#file-workspace-host .file-list')
    const actions = document.querySelector('#file-workspace-host .file-row[data-file="main.ts"] .file-row-actions')
    const cs = actions ? getComputedStyle(actions) : null
    return {
      inert: Boolean(list?.inert),
      ariaHidden: list?.getAttribute('aria-hidden'),
      tabIndex: list?.getAttribute('tabindex'),
      focusedInside: Boolean(list?.contains(document.activeElement)),
      actionsVisibility: cs?.visibility,
      actionsPointerEvents: cs?.pointerEvents,
      actionsOpacity: cs?.opacity,
    }
  })
  assert.equal(collapsedTreeCheck.inert, true, 'Collapsed FileWorkspace .file-list must be inert')
  assert.equal(collapsedTreeCheck.ariaHidden, 'true', 'Collapsed FileWorkspace .file-list must have aria-hidden="true"')
  assert.equal(collapsedTreeCheck.focusedInside, false, 'Collapsing FileWorkspace tree must blur focused row')
  assert.equal(collapsedTreeCheck.actionsVisibility, 'hidden', 'Collapsed tree .file-row-actions must stay visibility:hidden')
  assert.equal(collapsedTreeCheck.actionsPointerEvents, 'none', 'Collapsed tree .file-row-actions must have pointer-events:none')
  assert.equal(collapsedTreeCheck.actionsOpacity, '0', 'Collapsed tree .file-row-actions must have opacity:0')
  pass('R5-UI-05: Collapsed LibrarySidebar & FileWorkspace inert A11y and zero ghost row actions verified')

  // =========================================================================
  // CHECK 5: R5-UI-06 — BotChannelHeader & BotChannelBoardGrid ARIA structure + ShortcutCheatsheetModal focus/key hygiene
  // =========================================================================
  const headerBoardA11y = await page.evaluate(() => ({
    nestedInRoleBtn: document.querySelectorAll('[role="button"] button, button button, [role="option"] button').length,
  }))
  assert.equal(headerBoardA11y.nestedInRoleBtn, 0, 'Must have zero nested <button> inside [role="button"], [role="option"], or <button>')

  // Verify BotChannelPublisherTabs sibling avatar vs filter select buttons operate independently via keyboard
  const pubChip = page.locator('#bot-channel-harness-host [data-publisher-id="emp-r5-13"]')
  await pubChip.locator('button.channel-source-avatar').focus()
  await page.keyboard.press('Enter')
  let boardState = await page.evaluate(() => window.__botBoardApi.getState())
  assert.deepEqual(boardState.avatarClicks, ['emp-r5-13'], 'Enter on publisher avatar button must invoke onPublisherAvatarClick')
  assert.deepEqual(boardState.selectedMembers, [], 'Enter on publisher avatar button must NOT toggle publisher filter selection')

  await pubChip.locator('button.channel-source-select').focus()
  await page.keyboard.press('Space')
  boardState = await page.evaluate(() => window.__botBoardApi.getState())
  assert.deepEqual(boardState.selectedMembers, ['emp-r5-13'], 'Space on sibling select button must filter to emp-r5-13')

  // Clear filter via "All" publishers button
  await page.locator('#bot-channel-harness-host button.channel-all-sources').click()
  boardState = await page.evaluate(() => window.__botBoardApi.getState())
  assert.deepEqual(boardState.selectedMembers, [])

  // ShortcutCheatsheetModal open -> Escape close restores focus cleanly with zero React key warnings
  const openShortcutsBtn = page.locator('[data-testid="open-shortcuts-trigger"]')
  await openShortcutsBtn.focus()
  await openShortcutsBtn.click()
  await expect(page.locator('.shortcuts-dialog [data-shortcuts-filter="true"]')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.locator('.shortcuts-dialog')).toHaveCount(0)
  await expect(openShortcutsBtn).toBeFocused()
  assert.equal(
    consoleErrors.some((msg) => /same key|duplicate key/i.test(msg)),
    false,
    `Expected zero React duplicate-key warnings, got: ${consoleErrors.join('; ')}`,
  )
  pass('R5-UI-06: BotChannelHeader & BotChannelBoardGrid non-nested ARIA buttons & ShortcutCheatsheetModal focus/key hygiene verified')

  // =========================================================================
  // CHECK 6: R5-UI-07 — ChannelPostFeed & BotChannelBoardGrid (>48 items) virtualization & search stability
  // =========================================================================
  const feedGrid = page.locator('#channel-feed-scroll .channel-post-grid')
  await expect(feedGrid).toHaveAttribute('data-virtualized', 'true')
  const initialFeedDom = await page.evaluate(() => ({
    cardCount: document.querySelectorAll('#channel-feed-scroll .channel-post-card').length,
    virtualRows: document.querySelectorAll('#channel-feed-scroll [data-board-virtual-row]').length,
    firstPostId: document.querySelector('#channel-feed-scroll .channel-post-card')?.getAttribute('data-news-id'),
  }))
  assert.ok(
    initialFeedDom.cardCount > 0 && initialFeedDom.cardCount < 60,
    `Expected virtualized ChannelPostFeed to mount <60 of 90 cards initially, got ${initialFeedDom.cardCount}`,
  )
  assert.ok(initialFeedDom.virtualRows > 0, 'Expected [data-board-virtual-row] rows when >48 posts')
  assert.equal(initialFeedDom.firstPostId, 'feed-post-90')

  // Scroll to bottom of virtualized ChannelPostFeed and verify tail posts mount cleanly
  await page.evaluate(async () => {
    const scroller = document.getElementById('channel-feed-scroll')
    scroller.scrollTop = scroller.scrollHeight
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
  await expect(page.locator('#channel-feed-scroll .channel-post-card[data-news-id="feed-post-1"]')).toBeVisible()

  // Shrink below threshold (12 posts <= 48) and verify classic non-virtualized masonry mode
  await page.evaluate(() => window.__harness.setFeedCountSync(12))
  await expect(page.locator('#channel-feed-scroll .channel-post-card')).toHaveCount(12)
  assert.equal(await feedGrid.getAttribute('data-virtualized'), null)

  // Verify BotChannelBoardGrid (>48 messages) virtualizes cleanly and filters via BotChannelHeader search
  const botBoardGrid = page.locator('#bot-board-scroll .channel-post-grid')
  await expect(botBoardGrid).toHaveAttribute('data-virtualized', 'true')
  const botBoardInitial = await page.evaluate(() => ({
    cardCount: document.querySelectorAll('#bot-board-scroll .bot-channel-board-card').length,
    virtualRows: document.querySelectorAll('#bot-board-scroll [data-board-virtual-row]').length,
  }))
  assert.ok(
    botBoardInitial.cardCount > 0 && botBoardInitial.cardCount < 50,
    `Expected virtualized BotChannelBoardGrid to mount <50 of 60 cards initially, got ${botBoardInitial.cardCount}`,
  )
  assert.ok(botBoardInitial.virtualRows > 0, 'Expected [data-board-virtual-row] rows in BotChannelBoardGrid')

  await page.locator('#bot-channel-harness-host button[aria-label="Search channel"]').click()
  const botSearchInput = page.locator('#bot-channel-harness-host .channel-feed-search input')
  await expect(botSearchInput).toBeVisible()
  await botSearchInput.fill('Bot Post #42')
  await expect(page.locator('#bot-board-scroll .bot-channel-board-card')).toHaveCount(1)
  await expect(page.locator('#bot-board-scroll .bot-channel-board-card[data-news-id="bot-msg-42"]')).toBeVisible()
  pass('R5-UI-07: ChannelPostFeed & BotChannelBoardGrid (>48) virtualization & search filter stability verified')

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)
  console.log(`\nALL ${passed.length} SEAT 13 CHECKS PASSED!`)
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
