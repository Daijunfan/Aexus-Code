// Round 4 Seat 09 — Regression verification for R4-UI-04, R4-UI-05, and R4-UI-07:
// 1. R4-UI-04 (useBoardComposerController.ts):
//    - Typing a draft and unmounting within < 50ms (< 180ms debounce) flushes synchronously to localStorage.
//    - Typing a draft and firing window pagehide / beforeunload within < 50ms flushes synchronously to localStorage.
//    - Switching activeBoard.id (draftKey change) within < 50ms flushes the outgoing board draft synchronously.
//    - Clearing prompt ('') and unmounting within < 50ms removes stale localStorage entry.
// 2. R4-UI-05 (LibraryFilePreviewBody.tsx):
//    - Toggling a >100-line Markdown file from 'preview' -> 'source' immediately attaches ResizeObserver
//      to textarea.library-code-textarea, reacts to container resize, and syncs virtualized gutter line numbers on scroll.
// 3. R4-UI-07 (BotChannelBoardGrid.tsx):
//    - 60 variable-height posts (200px–600px across rows) use @tanstack/react-virtual measureElement on
//      [data-index] row containers, maintaining accurate scroll spacers and zero row overlap across top/mid/bottom scroll.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r4-09-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const checks = []
function pass(label) {
  checks.push(label)
  console.log(`PASS [seat-r4-09] ${label}`)
}

let browser
try {
  // Static LOC & contract guardrails
  const gridPath = path.join(ROOT, 'src/renderer/src/components/bots/BotChannelBoardGrid.tsx')
  const gridSrc = fs.readFileSync(gridPath, 'utf8')
  const gridLines = gridSrc.split('\n').length
  assert.ok(gridLines <= 370, `BotChannelBoardGrid.tsx must remain <= 370 LOC (got ${gridLines})`)
  assert.match(gridSrc, /measureElement/, 'BotChannelBoardGrid.tsx must bind rowVirtualizer.measureElement')

  const previewPath = path.join(ROOT, 'src/renderer/src/library/LibraryFilePreviewBody.tsx')
  const previewSrc = fs.readFileSync(previewPath, 'utf8')
  const previewLoc = previewSrc.endsWith('\n') ? previewSrc.split(/\r?\n/).length - 1 : previewSrc.split(/\r?\n/).length
  assert.ok(previewLoc <= 320, `LibraryFilePreviewBody.tsx must remain <= 320 LOC (got ${previewLoc})`)
  assert.match(
    previewSrc,
    /\[\s*lines\s*,\s*syncGutterWindow\s*,\s*markdownMode\s*,\s*isMarkdown\s*,\s*loading\s*\]/,
    'LibraryFilePreviewBody.tsx ResizeObserver useEffect must depend on markdownMode, isMarkdown, and loading',
  )

  const composerPath = path.join(ROOT, 'src/renderer/src/components/chats/board/useBoardComposerController.ts')
  const composerSrc = fs.readFileSync(composerPath, 'utf8')
  assert.match(composerSrc, /pendingDraftRef/, 'useBoardComposerController.ts must track pendingDraftRef')
  assert.match(composerSrc, /flushPendingDraft/, 'useBoardComposerController.ts must define flushPendingDraft')
  assert.match(composerSrc, /pagehide/, 'useBoardComposerController.ts must flush on pagehide')
  assert.match(composerSrc, /beforeunload/, 'useBoardComposerController.ts must flush on beforeunload')
  pass('Static contract & LOC bounds verified across all 3 Seat 09 files')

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
    import { useBoardComposerController } from './components/chats/board/useBoardComposerController'
    import { countTextLines, LibraryFilePreviewBody } from './library/LibraryFilePreviewBody'
    import { BotChannelBoardGrid } from './components/bots/BotChannelBoardGrid'
    import './styles/library-native.css'
    import './styles/library-modals.css'
    import './styles/channel-posts.css'
    ${styles}

    setInterfaceLanguage('en')

    const SEED_BOT = {
      id: 'emp-r4-09',
      title: 'Board Metrics Bot',
      role: 'Channel Publisher',
      managementRole: 'secretary',
      engine: 'codex',
      avatar: 'robot',
      color: 'ocean',
      cwd: '/tmp/r4-09',
      createdAt: 1700000001000,
    }

    syncAppStore({
      revision: 1,
      preferences: { language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
      sessions: [SEED_BOT],
      lastEmployeeTemplate: SEED_BOT,
    })
    sessionStore.setSummaries([])

    const BOARD_A = {
      id: 'board-alpha',
      name: 'Board Alpha',
      targetKeys: ['web:char-1'],
      mutedKeys: [],
      turns: [],
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    }
    const BOARD_B = {
      id: 'board-beta',
      name: 'Board Beta',
      targetKeys: ['web:char-1'],
      mutedKeys: [],
      turns: [],
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    }
    const TARGET_1 = {
      key: 'web:char-1',
      kind: 'web',
      id: 'char-1',
      name: 'Claude',
      vendorLabel: 'Anthropic',
      transport: 'extension',
      connected: true,
      providerReady: true,
    }

    function ComposerProbe({ board }) {
      const composerRef = useRef(null)
      const [quickLaunchSlots, setQuickLaunchSlots] = useState([])
      const [quickLaunching, setQuickLaunching] = useState(false)
      const [forceFreshNextSend, setForceFreshNextSend] = useState(false)
      const targets = [TARGET_1]
      const mutedSet = new Set()
      const byKey = new Map([[TARGET_1.key, TARGET_1]])
      const ctrl = useBoardComposerController({
        active: true,
        isZh: false,
        activeBoard: board,
        selectedTargets: targets,
        enabledTargets: targets,
        mutedKeySet: mutedSet,
        targetsByKey: byKey,
        historyLoaded: true,
        localSkills: [],
        effectiveSlots: [],
        configuredSlotTotal: 0,
        shouldSpawnOnSend: false,
        quickLaunchSlots,
        setQuickLaunchSlots,
        quickLaunching,
        setQuickLaunching,
        forceFreshNextSend,
        setForceFreshNextSend,
        composerRef,
        updateBoard: () => {},
        toggleMuteTarget: () => {},
        sendPrompt: async () => {},
        quickLaunchSend: async () => undefined,
        showToast: () => {},
        onResetFocusedTurn: () => {},
      })
      window.__composerCtrl = ctrl
      return (
        <textarea
          ref={composerRef}
          data-testid="board-composer-probe"
          value={ctrl.prompt}
          onChange={(e) => ctrl.setPrompt(e.target.value)}
        />
      )
    }

    const LONG_MD = [
      '# R4-UI-05 Gutter Sync Specification',
      '',
      'Preview-first markdown document with over 240 lines.',
      '',
      ...Array.from({ length: 240 }, (_, i) => 'Line ' + (i + 5) + ': deterministic markdown source line for gutter windowing.'),
    ].join('\\n')

    const GROUP = {
      id: 'grp-r4-09',
      name: 'R4-09 Variable Grid Channel',
      kind: 'channel',
      ownerId: 'emp-r4-09',
      memberIds: ['emp-r4-09'],
      members: [{ id: 'emp-r4-09', title: 'Board Metrics Bot', conversationRole: 'owner' }],
      unread: false,
      readSequence: 60,
      revision: 1,
      createdAt: 1700000000000,
      updatedAt: 1700000200000,
    }

    // 60 posts (sorted newest-first by BotChannelBoardGrid: sequence 60 down to 1 -> 20 rows of 3 columns).
    // Vary the maximum card height per row so rows span ~210px (short), ~405px (medium), and ~575px (tall).
    const POSTS_60 = Array.from({ length: 60 }, (_, idx) => {
      const seq = idx + 1
      const rowFromNewest = Math.floor((60 - seq) / 3)
      const colInRow = (60 - seq) % 3
      const rowTier = rowFromNewest % 3 // 0 -> tall row, 1 -> medium row, 2 -> short row
      const bucket =
        rowTier === 0
          ? colInRow === 0
            ? 'tall'
            : colInRow === 1
              ? 'medium'
              : 'short'
          : rowTier === 1
            ? colInRow <= 1
              ? 'medium'
              : 'short'
            : 'short'
      return {
        id: 'r4-post-' + seq,
        bucket,
        sequence: seq,
        createdAt: 1700000100000 + seq * 1000,
        author: { kind: 'agent', employeeId: 'emp-r4-09' },
        authorName: 'Board Metrics Bot',
        text:
          bucket === 'tall'
            ? '# Tall Post #' + seq + '\\n\\n' + Array.from({ length: 9 }, (_, p) => 'Extended analytical paragraph ' + (p + 1) + ' for post #' + seq + '.').join(' ')
            : bucket === 'medium'
              ? '# Medium Post #' + seq + '\\n\\n' + Array.from({ length: 4 }, (_, p) => 'Medium summary sentence ' + (p + 1) + ' for post #' + seq + '.').join(' ')
              : 'Short note #' + seq,
        attachments: [],
      }
    })

    function Harness() {
      const [composerMounted, setComposerMounted] = useState(true)
      const [activeBoard, setActiveBoard] = useState(BOARD_A)
      const [mdMode, setMdMode] = useState('preview')
      const [editorHeight, setEditorHeight] = useState(230)
      const [mdDraft, setMdDraft] = useState(LONG_MD)
      const progressTrackRef = useRef(null)
      const progressFillRef = useRef(null)
      const gridScrollRef = useRef(null)

      window.__harness = {
        setComposerMounted: (v) => flushSync(() => setComposerMounted(v)),
        setActiveBoard: (b) => flushSync(() => setActiveBoard(b === 'B' ? BOARD_B : BOARD_A)),
        setPromptSync: (val) => flushSync(() => window.__composerCtrl.setPrompt(val)),
        setMdModeSync: (m) => flushSync(() => setMdMode(m)),
        setEditorHeightSync: (h) => flushSync(() => setEditorHeight(h)),
      }

      const mdLines = countTextLines(mdDraft)
      const tallSelector = POSTS_60.filter((p) => p.bucket === 'tall').map((p) => \`.channel-post-card[data-news-id="\${p.id}"] .channel-post-content\`).join(',')
      const medSelector = POSTS_60.filter((p) => p.bucket === 'medium').map((p) => \`.channel-post-card[data-news-id="\${p.id}"] .channel-post-content\`).join(',')
      const shortSelector = POSTS_60.filter((p) => p.bucket === 'short').map((p) => \`.channel-post-card[data-news-id="\${p.id}"] .channel-post-content\`).join(',')
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, padding: 16 }}>
          <style>{\`
            \${tallSelector} { min-height: 560px !important; }
            \${medSelector} { min-height: 390px !important; }
            \${shortSelector} { min-height: 195px !important; }
          \`}</style>

          <section data-testid="composer-section">
            {composerMounted && <ComposerProbe board={activeBoard} />}
          </section>

          <section
            className="library-view"
            data-testid="library-editor-box"
            style={{ height: editorHeight + 'px', flex: 'none', display: 'flex', overflow: 'hidden', border: '1px solid #ccc' }}
          >
            <LibraryFilePreviewBody
              target={{ assetRoot: 'shared', initialFile: 'spec.md', title: 'spec.md', folderName: 'Shared' }}
              doc={{ path: 'spec.md', content: LONG_MD, bytes: LONG_MD.length, binary: false }}
              draft={mdDraft}
              lines={mdLines}
              loading={false}
              saving={false}
              readOnly={false}
              softWrap={false}
              isMarkdown={true}
              markdownMode={mdMode}
              progressTrackRef={progressTrackRef}
              progressFillRef={progressFillRef}
              onDraftEdit={setMdDraft}
              onSaveShortcut={() => {}}
            />
          </section>

          <section
            ref={gridScrollRef}
            data-testid="bot-grid-scroll"
            style={{ width: '900px', height: '480px', overflowY: 'auto', border: '1px solid #ccc' }}
          >
            <BotChannelBoardGrid
              messages={POSTS_60}
              group={GROUP}
              conversation={'chat:' + GROUP.id}
              savedIds={new Set(['r4-post-60'])}
              columns={3}
              scrollRef={gridScrollRef}
              onOpen={() => {}}
              onFilterAuthor={() => {}}
            />
          </section>
        </div>
      )
    }

    createRoot(document.getElementById('root')).render(<Harness />)
  `

  const viteQueryPlugin = {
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

  const outfile = path.join(tempRoot, 'harness.js')
  await build({
    stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile,
    jsx: 'automatic',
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
    ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.stack || err.message))

  await page.addInitScript(() => {
    const NativeRO = window.ResizeObserver
    const observedHistory = []
    const activeObserved = new Set()
    window.__roStats = {
      observedHistory,
      isActivelyObserved: (el) => activeObserved.has(el),
      wasEverObserved: (el) => observedHistory.includes(el),
    }
    window.ResizeObserver = class TrackedResizeObserver extends NativeRO {
      constructor(cb) {
        super(cb)
        this._local = new Set()
      }
      observe(target, options) {
        observedHistory.push(target)
        activeObserved.add(target)
        this._local.add(target)
        return super.observe(target, options)
      }
      unobserve(target) {
        activeObserved.delete(target)
        this._local.delete(target)
        return super.unobserve(target)
      }
      disconnect() {
        for (const t of this._local) activeObserved.delete(t)
        this._local.clear()
        return super.disconnect()
      }
    }

    window.agents = {
      mode: 'desktop',
      platform: 'macos',
      filePath: (f) => f?.name ?? '',
      rendererReady: () => {},
      openExternal: async () => {},
      onUiRequest: () => () => {},
      answerUi: () => {},
      onEvent: () => () => {},
      call: async () => ({}),
    }
  })

  await page.route('https://seat-r4-09.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
    }),
  )
  await page.goto('https://seat-r4-09.test/')
  const cssOut = outfile.replace(/\.js$/, '.css')
  if (fs.existsSync(cssOut)) {
    await page.addStyleTag({ content: fs.readFileSync(cssOut, 'utf8') })
  }
  await page.addScriptTag({ content: fs.readFileSync(outfile, 'utf8') })

  // =========================================================================
  // TEST 1: R4-UI-04 — Board draft flush on <50ms unmount, pagehide, board switch & clear
  // =========================================================================
  const draftResult = await page.evaluate(() => {
    const keyA = 'aexus.board-draft:desktop:board-alpha'
    const keyB = 'aexus.board-draft:desktop:board-beta'
    localStorage.clear()

    // 1a. Type into Board Alpha and immediately unmount (< 5ms, well below 180ms debounce)
    const t0 = performance.now()
    window.__harness.setPromptSync('Draft saved on sub-50ms unmount!')
    const beforeUnmountInStorage = localStorage.getItem(keyA) // still debounced before unmount
    window.__harness.setComposerMounted(false)
    const elapsedUnmountMs = performance.now() - t0
    const afterUnmountInStorage = localStorage.getItem(keyA)

    // Remount and verify prompt restores from flushed localStorage
    window.__harness.setComposerMounted(true)
    const restoredPrompt = window.__composerCtrl.prompt

    // 1b. Type new draft and immediately fire pagehide (< 50ms)
    const t1 = performance.now()
    window.__harness.setPromptSync('Draft saved on pagehide event!')
    const beforePagehideInStorage = localStorage.getItem(keyA)
    window.dispatchEvent(new Event('pagehide'))
    const elapsedPagehideMs = performance.now() - t1
    const afterPagehideInStorage = localStorage.getItem(keyA)

    // 1c. Type new draft and immediately fire beforeunload (< 50ms)
    window.__harness.setPromptSync('Draft saved on beforeunload event!')
    window.dispatchEvent(new Event('beforeunload'))
    const afterBeforeUnloadInStorage = localStorage.getItem(keyA)

    // 1d. Type new draft on Board Alpha and immediately switch to Board Beta (< 50ms)
    window.__harness.setPromptSync('Draft saved before board switch!')
    window.__harness.setActiveBoard('B')
    const afterSwitchKeyA = localStorage.getItem(keyA)
    const afterSwitchKeyB = localStorage.getItem(keyB)

    // 1e. Switch back to Board Alpha, clear draft (''), and immediately unmount (< 50ms)
    window.__harness.setActiveBoard('A')
    window.__harness.setPromptSync('')
    window.__harness.setComposerMounted(false)
    const afterClearUnmountKeyA = localStorage.getItem(keyA)
    window.__harness.setComposerMounted(true)

    return {
      beforeUnmountInStorage,
      elapsedUnmountMs,
      afterUnmountInStorage,
      restoredPrompt,
      beforePagehideInStorage,
      elapsedPagehideMs,
      afterPagehideInStorage,
      afterBeforeUnloadInStorage,
      afterSwitchKeyA,
      afterSwitchKeyB,
      afterClearUnmountKeyA,
    }
  })

  assert.equal(draftResult.beforeUnmountInStorage, null, '180ms debounce should not have fired synchronously before unmount')
  assert.ok(draftResult.elapsedUnmountMs < 50, `Unmount test took ${draftResult.elapsedUnmountMs}ms (expected < 50ms)`)
  assert.equal(draftResult.afterUnmountInStorage, 'Draft saved on sub-50ms unmount!')
  assert.equal(draftResult.restoredPrompt, 'Draft saved on sub-50ms unmount!')
  assert.equal(draftResult.beforePagehideInStorage, 'Draft saved on sub-50ms unmount!')
  assert.ok(draftResult.elapsedPagehideMs < 50, `pagehide test took ${draftResult.elapsedPagehideMs}ms (expected < 50ms)`)
  assert.equal(draftResult.afterPagehideInStorage, 'Draft saved on pagehide event!')
  assert.equal(draftResult.afterBeforeUnloadInStorage, 'Draft saved on beforeunload event!')
  assert.equal(draftResult.afterSwitchKeyA, 'Draft saved before board switch!')
  assert.equal(draftResult.afterSwitchKeyB, null)
  assert.equal(draftResult.afterClearUnmountKeyA, null, 'Empty draft flushed on unmount must remove localStorage key')
  pass(`R4-UI-04: Draft flushed synchronously on <50ms unmount (${draftResult.elapsedUnmountMs.toFixed(1)}ms), pagehide, beforeunload, board switch & clear`)

  // =========================================================================
  // TEST 2: R4-UI-05 — Library Markdown Preview -> Source ResizeObserver & Gutter Sync
  // =========================================================================
  await expect(page.locator('[data-inspector-md-preview="true"]')).toBeVisible()
  await expect(page.locator('textarea.library-code-textarea')).toHaveCount(0)

  // Toggle Preview -> Source on the 244-line Markdown document
  await page.evaluate(() => window.__harness.setMdModeSync('source'))
  await expect(page.locator('textarea.library-code-textarea')).toBeVisible()

  const initialGutterCheck = await page.evaluate(() => {
    const ta = document.querySelector('textarea.library-code-textarea')
    const pre = document.querySelector('.library-code-gutter-pre')
    const nums = pre.textContent.trim().split('\n').map(Number)
    return {
      isObserved: window.__roStats.isActivelyObserved(ta),
      clientHeight: ta.clientHeight,
      firstLine: nums[0],
      lastLine: nums[nums.length - 1],
      count: nums.length,
    }
  })

  assert.equal(
    initialGutterCheck.isObserved,
    true,
    'Toggling Markdown Preview -> Source must immediately attach ResizeObserver to textarea.library-code-textarea',
  )
  assert.equal(initialGutterCheck.firstLine, 1)
  assert.ok(
    initialGutterCheck.count >= 35 && initialGutterCheck.count < 80,
    `Expected compact initial gutter window (~40 lines) at 230px height, got ${initialGutterCheck.count}`,
  )

  // Resize container from 230px -> 760px to prove live ResizeObserver expands viewportLinesRef & gutter window
  const resizedCheck = await page.evaluate(async () => {
    window.__harness.setEditorHeightSync(760)
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const ta = document.querySelector('textarea.library-code-textarea')
    const pre = document.querySelector('.library-code-gutter-pre')
    return {
      taClientHeight: ta.clientHeight,
      count: pre.textContent.trim().split('\n').length,
    }
  })
  const resizedGutterCount = resizedCheck.count
  assert.ok(
    resizedGutterCount > initialGutterCheck.count,
    `Expected ResizeObserver to expand gutter window on resize (${initialGutterCheck.count} -> ${resizedGutterCount}, taClientHeight=${resizedCheck.taClientHeight})`,
  )

  // Scroll textarea deep into the >240-line document and assert gutter scrollTop & line numbers sync
  const scrolledGutterCheck = await page.evaluate(async () => {
    const ta = document.querySelector('textarea.library-code-textarea')
    const gutter = document.querySelector('.library-code-gutter')
    ta.scrollTop = 140 * 23 // ~line 141
    ta.dispatchEvent(new Event('scroll', { bubbles: true }))
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const pre = document.querySelector('.library-code-gutter-pre')
    const nums = pre.textContent.trim().split('\n').map(Number)
    return {
      taScrollTop: ta.scrollTop,
      gutterScrollTop: gutter.scrollTop,
      firstLine: nums[0],
      lastLine: nums[nums.length - 1],
    }
  })

  assert.equal(scrolledGutterCheck.gutterScrollTop, scrolledGutterCheck.taScrollTop)
  assert.ok(
    scrolledGutterCheck.firstLine > 80 && scrolledGutterCheck.firstLine <= 141 && scrolledGutterCheck.lastLine >= 165,
    `Expected scrolled gutter window to bracket line 141..165, got ${scrolledGutterCheck.firstLine}..${scrolledGutterCheck.lastLine}`,
  )
  pass(
    `R4-UI-05: Preview -> Source immediately attached ResizeObserver, resized window (${initialGutterCheck.count} -> ${resizedGutterCount} lines), and synced scroll lines (${scrolledGutterCheck.firstLine}..${scrolledGutterCheck.lastLine})`,
  )

  // =========================================================================
  // TEST 3: R4-UI-07 — BotChannelBoardGrid 60 variable-height posts (200px–600px) measureElement & zero overlap
  // =========================================================================
  const gridLoc = page.locator('.channel-post-grid')
  await expect(gridLoc).toHaveAttribute('data-virtualized', 'true')
  await expect(gridLoc).toHaveAttribute('role', 'list')

  const gridAudit = await page.evaluate(async () => {
    const scroller = document.querySelector('[data-testid="bot-grid-scroll"]')
    const grid = scroller.querySelector('.channel-post-grid')
    const waitFrames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    await waitFrames()

    function auditVisibleState(stepLabel) {
      const rowEls = [...grid.querySelectorAll('[data-board-virtual-row][data-index]')]
      const cardEls = [...grid.querySelectorAll('.channel-post-card')]
      const contentEls = [...grid.querySelectorAll('.channel-post-content')]
      const rowEntries = rowEls.map((el) => {
        const rect = el.getBoundingClientRect()
        return {
          index: Number(el.getAttribute('data-index')),
          observedByVirtualizer: window.__roStats.wasEverObserved(el),
          top: rect.top,
          bottom: rect.bottom,
          height: rect.height,
        }
      }).sort((a, b) => a.index - b.index)

      let overlapError = null
      for (let i = 1; i < rowEntries.length; i += 1) {
        const prev = rowEntries[i - 1]
        const curr = rowEntries[i]
        if (curr.top < prev.bottom - 1) {
          overlapError = `${stepLabel}: Row ${curr.index} top (${curr.top.toFixed(1)}) overlaps Row ${prev.index} bottom (${prev.bottom.toFixed(1)})`
          break
        }
      }

      // Also verify cards within the same row do not overlap horizontally
      for (const rowEl of rowEls) {
        const rowCards = [...rowEl.querySelectorAll('.channel-post-card')].map((c) => c.getBoundingClientRect())
        for (let j = 1; j < rowCards.length; j += 1) {
          if (rowCards[j].left < rowCards[j - 1].right - 1) {
            overlapError = `${stepLabel}: Horizontal card overlap in row ${rowEl.getAttribute('data-index')}`
            break
          }
        }
      }

      return {
        stepLabel,
        scrollHeight: scroller.scrollHeight,
        scrollTop: scroller.scrollTop,
        rowCountMounted: rowEntries.length,
        cardCountMounted: cardEls.length,
        contentCountMounted: contentEls.length,
        allRowsMeasured: rowEntries.length > 0 && rowEntries.every((r) => r.observedByVirtualizer),
        rowHeights: rowEntries.map((r) => Math.round(r.height)),
        indices: rowEntries.map((r) => r.index),
        overlapError,
      }
    }

    const snapshots = []
    snapshots.push(auditVisibleState('top-initial'))

    // Scroll progressively down through all 20 rows so every variable-height row is measured
    for (const ratio of [0.25, 0.5, 0.75, 1.0]) {
      scroller.scrollTop = Math.floor((scroller.scrollHeight - scroller.clientHeight) * ratio)
      scroller.dispatchEvent(new Event('scroll'))
      await waitFrames()
      snapshots.push(auditVisibleState(`scroll-${ratio}`))
    }
    // Ensure final bottom reaches row 19 (last row of 60 posts / 3 cols)
    scroller.scrollTop = scroller.scrollHeight
    scroller.dispatchEvent(new Event('scroll'))
    await waitFrames()
    snapshots.push(auditVisibleState('bottom-settled'))

    const oldestCardVisible = Boolean(grid.querySelector('[data-news-id="r4-post-1"]'))

    // Scroll back to top and verify row 0 aligns cleanly with zero spacer drift
    scroller.scrollTop = 0
    scroller.dispatchEvent(new Event('scroll'))
    await waitFrames()
    snapshots.push(auditVisibleState('top-returned'))
    const newestCardVisible = Boolean(grid.querySelector('[data-news-id="r4-post-60"]'))

    return { snapshots, oldestCardVisible, newestCardVisible }
  })

  for (const snap of gridAudit.snapshots) {
    assert.equal(snap.overlapError, null, snap.overlapError ?? 'Unexpected overlap')
    assert.equal(snap.allRowsMeasured, true, `Expected measureElement ResizeObserver on all mounted rows at ${snap.stepLabel}`)
    assert.equal(snap.cardCountMounted, snap.contentCountMounted, '.channel-post-content selector must match .channel-post-card 1:1')
    assert.ok(
      snap.cardCountMounted > 0 && snap.cardCountMounted < 60,
      `Expected virtualized subset (<60 cards) at ${snap.stepLabel}, got ${snap.cardCountMounted}`,
    )
  }

  const allMeasuredRowHeights = gridAudit.snapshots.flatMap((s) => s.rowHeights)
  const minRowH = Math.min(...allMeasuredRowHeights)
  const maxRowH = Math.max(...allMeasuredRowHeights)
  assert.ok(
    maxRowH >= 550 && minRowH <= 260,
    `Expected genuinely distinct dynamic row heights (~210px..~576px), got min=${minRowH}px max=${maxRowH}px`,
  )

  // Unmeasured fixed 280px * 20 rows = 5600px; true measured height (7*~576 + 7*~406 + 6*~211 ≈ 8140px) must exceed 7500px.
  const settledScrollHeight = gridAudit.snapshots.find((s) => s.stepLabel === 'bottom-settled').scrollHeight
  assert.ok(
    settledScrollHeight > 7500,
    `Expected measured total scrollHeight > 7500px (vs unmeasured 5600px), got ${settledScrollHeight}px`,
  )
  assert.equal(gridAudit.oldestCardVisible, true, 'Oldest post (#1, row 19) must render cleanly at bottom of scroll')
  assert.equal(gridAudit.newestCardVisible, true, 'Newest post (#60, row 0) must render cleanly on return to top')

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)
  pass(
    `R4-UI-07: BotChannelBoardGrid measured 60 variable-height posts (row heights ${minRowH}px..${maxRowH}px, settled scrollHeight=${settledScrollHeight}px vs stale 5600px) with 0 row overlaps`,
  )

  console.log(`ALL ${checks.length} SEAT-R4-09 CHECKS PASSED`)
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
