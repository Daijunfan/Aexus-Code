// Round 7 Seat 05 — Scoped Portals Batch 1 (Chat, Messenger, Menu, Drawer, Dialogs, Placement & Drag Ghosts)
// Finding: R7-PORTAL-01
// Verifies:
// 1. Static & Boundary Audit: 0 remaining `createPortal(..., document.body)`, `document.body.append(...)`,
//    `document.body.dataset.messageSorting`, or `observe(document.documentElement` across all 21 Seat 05 files;
//    LOC caps preserved; `language-coverage-test.mjs` and `architecture-boundaries-test.mjs` pass cleanly.
// 2. Portal Containment: Embedded `<AexusBotRoot host={{ mode: 'embedded', ... }} />` + scoped embedded bench
//    beside a sibling host pane renders AppSelect, MessageMenu, HubSplitStage (HubQuickPeekDrawer),
//    HubBotPopover, MessageWorkspace, PendingQuestions, EmployeeDeleteDialog, ConversationDownload,
//    ClearPrivateHistoryDialog, ConversationSharedFiles dialogs, GroupConversationModals withdraw dialog,
//    GroupComposerFooter playbook menu, VoiceRecorder dialog, MessageImageViewer, ReplyPreview hover card,
//    and QuoteSelection toolbar strictly inside `.aexus-bot-root > .aexus-bot-portal-host` with 0 overlays
//    appended to `document.body`.
// 3. Sibling Isolation: A `[role="dialog"][aria-modal="true"]` mounted in the sibling host pane (outside
//    `.aexus-bot-root`) does NOT block `QuoteSelection` (`hasBlockingOverlayForQuote`), while an in-scope
//    modal inside `.aexus-bot-portal-host` DOES block it; `useSortableList` dragging sets and cleans
//    `data-message-sorting` on `.aexus-bot-root` rather than `document.body`.
// 4. Imperative Ghost Containment: `DraftFiles` `animateChipExit`, `MessageImageViewer` close transition,
//    and `useMessageExpression` reaction flight mount inside `.aexus-bot-portal-host`, remove themselves
//    on animation completion, and leave `document.body` untouched.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r7-05-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const SEAT_05_FILES = [
  'src/renderer/src/components/AppSelect.tsx',
  'src/renderer/src/components/MessageMenu.tsx',
  'src/renderer/src/components/HubQuickPeekDrawer.tsx',
  'src/renderer/src/components/HubBotDispatcher.tsx',
  'src/renderer/src/components/MessageWorkspace.tsx',
  'src/renderer/src/components/ChatQuestions.tsx',
  'src/renderer/src/components/ConversationSharedFiles.tsx',
  'src/renderer/src/components/ConversationDownload.tsx',
  'src/renderer/src/components/EmployeeDeleteDialog.tsx',
  'src/renderer/src/components/PrivateConversationFiles.tsx',
  'src/renderer/src/components/group/GroupConversationHeader.tsx',
  'src/renderer/src/components/group/GroupComposerFooter.tsx',
  'src/renderer/src/chat/QuoteSelection.tsx',
  'src/renderer/src/chat/quoteSelectionPlacement.ts',
  'src/renderer/src/chat/ReplyPreview.tsx',
  'src/renderer/src/chat/VoiceRecorder.tsx',
  'src/renderer/src/chat/MessageImageViewer.tsx',
  'src/renderer/src/chat/MessageAttachments.tsx',
  'src/renderer/src/chat/messageExpressionMotion.ts',
  'src/renderer/src/chat/sortableListPointer.ts',
  'src/renderer/src/chat/sortableListGeometry.ts',
]

const passed = []
function pass(label) {
  passed.push(label)
  console.log(`PASS [seat-r7-05] ${label}`)
}

// 1x1 transparent PNG data URI for deterministic image tests
const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

let browser
try {
  // =========================================================================
  // 1. Static Source, LOC, Language Coverage & Architecture Boundary Audit
  // =========================================================================
  for (const rel of SEAT_05_FILES) {
    const abs = path.join(ROOT, rel)
    assert.ok(fs.existsSync(abs), `Expected Seat 05 file to exist: ${rel}`)
    const src = fs.readFileSync(abs, 'utf8')
    assert.doesNotMatch(
      src,
      /createPortal\([\s\S]*?,\s*document\.body\s*,?\s*\)/,
      `${rel} must not call createPortal(..., document.body)`,
    )
    assert.doesNotMatch(src, /document\.body\.append\s*\(/, `${rel} must not call document.body.append(...)`)
    assert.doesNotMatch(
      src,
      /observe\(\s*document\.documentElement\b/,
      `${rel} must not observe document.documentElement directly`,
    )
    if (rel.includes('sortableListPointer')) {
      assert.doesNotMatch(
        src,
        /document\.body\.dataset\.messageSorting\s*=/,
        `${rel} must not write document.body.dataset.messageSorting directly`,
      )
    }
  }

  const locBudgets = [
    ['src/renderer/src/components/HubBotDispatcher.tsx', 430],
    ['src/renderer/src/chat/sortableListGeometry.ts', 180],
    ['src/renderer/src/chat/sortableListPointer.ts', 380],
    ['src/renderer/src/chat/QuoteSelection.tsx', 600],
    ['src/renderer/src/components/HubQuickPeekDrawer.tsx', 750],
  ]
  for (const [rel, maxLoc] of locBudgets) {
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\n$/, '').split(/\r?\n/).length
    assert.ok(lines <= maxLoc, `${rel} must remain <= ${maxLoc} LOC (got ${lines})`)
  }

  const langOut = execFileSync(process.execPath, [path.join(ROOT, 'test/language-coverage-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  assert.match(langOut, /^PASS interface copy:/m, 'language-coverage-test.mjs must pass cleanly')

  const archOut = execFileSync(process.execPath, [path.join(ROOT, 'test/architecture-boundaries-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report 0 cycles')

  pass('Static audit: 21 Seat 05 files free of body portals/appends, LOC budgets met, i18n & zero-cycle checks pass')

  // =========================================================================
  // 2. Build Headless Chromium Embedded Sibling-View Harness
  // =========================================================================
  const styles = [...fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
    .map(([, , file]) => {
      if (file.includes('standalone-reset.css') || file.includes('web/web.css') || file.includes('desktop-quit.css')) {
        return ''
      }
      return 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER, file) : file)
    })
    .filter(Boolean)
    .join('\n')

  const harnessSource = `
    import React, { useLayoutEffect, useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    ${styles}
    import './styles/hub-bridge.css'
    import './styles/channels.css'
    import './styles/shared-files.css'
    import './styles/message-workspace.css'
    import './styles/message-collaboration.css'
    import './styles/message-sorting.css'
    import './styles/bots-command-craft.css'
    import './styles/voice-recorder.css'
    import { setInterfaceLanguage } from './i18n'
    import { syncAppStore } from './state/appStore'
    import { sessionStore } from './state/sessionStore'
    import { AexusBotRoot } from './runtime/AexusBotRoot'
    import { HostRuntimeProvider, registerMountedRootElement } from './runtime/hostContext'
    import { closeHubSplit, openHubEntity } from './navigation/hubRouter'
    import { AppSelect } from './components/AppSelect'
    import { MessageMenu } from './components/MessageMenu'
    import { HubSplitStage } from './components/HubQuickPeekDrawer'
    import { HubBotPopover } from './components/HubBotDispatcher'
    import { MessageWorkspace } from './components/MessageWorkspace'
    import { CollaborationProvider, PendingQuestions } from './components/ChatQuestions'
    import { ConversationSharedFiles } from './components/ConversationSharedFiles'
    import { ConversationDownload } from './components/ConversationDownload'
    import { EmployeeDeleteDialog } from './components/EmployeeDeleteDialog'
    import { ClearPrivateHistoryDialog } from './components/PrivateConversationFiles'
    import { GroupConversationModals } from './components/group/GroupConversationHeader'
    import { GroupComposerFooter } from './components/group/GroupComposerFooter'
    import { QuoteSelection } from './chat/QuoteSelection'
    import { hasBlockingOverlayForQuote } from './chat/quoteSelectionPlacement'
    import { ReplyPreview } from './chat/ReplyPreview'
    import { VoiceRecorder } from './chat/VoiceRecorder'
    import { MessageImageViewer } from './chat/MessageImageViewer'
    import { DraftFiles } from './chat/MessageAttachments'
    import { useMessageExpression } from './chat/messageExpressionMotion'
    import { useSortableList } from './chat/useSortableList'

    setInterfaceLanguage('en')

    const EMP = {
      id: 'emp-r7-05',
      title: 'Atlas Bot',
      role: 'Researcher',
      managementRole: 'secretary',
      engine: 'codex',
      status: 'idle',
      ready: true,
      avatar: 'robot',
      color: 'ocean',
      cwd: '/tmp/emp-r7-05',
      createdAt: 1700000000000,
    }

    syncAppStore({
      revision: 1,
      preferences: { language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
      sessions: [EMP],
      lastEmployeeTemplate: EMP,
    })
    sessionStore.setSummaries([])

    const GROUP_FIXTURE = {
      id: 'grp-r7-05',
      name: 'Portal Group',
      members: [EMP],
      memberIds: [EMP.id],
      unreadCount: 0,
      updatedAt: 1700000000000,
    }

    const LONG_REPLY = {
      id: 'rep-1',
      role: 'assistant',
      text: 'This is an intentionally long scientific reply excerpt exceeding eighty-four characters so hovering triggers ReplyHoverCard inside the embedded portal container.',
    }

    function ExpressionDriver() {
      const rootRef = useRef(null)
      const [ack, setAck] = useState(null)
      useMessageExpression(rootRef, '🔥', ack)
      window.__triggerReactionFlight = () => {
        flushSync(() => {
          setAck({
            emoji: '🔥',
            from: new DOMRect(460, 260, 28, 28),
          })
        })
      }
      return (
        <article data-chat-item="expr-1" style={{ padding: 6 }}>
          <div ref={rootRef}>
            <button type="button" className="message-reaction" data-emoji="🔥">
              🔥 1
            </button>
          </div>
        </article>
      )
    }

    function SortableDriver() {
      const [keys, setKeys] = useState(['s1', 's2', 's3'])
      const sort = useSortableList({
        keys,
        identity: 'r7-05-sort',
        axis: 'y',
        animate: false,
        label: (k) => k,
        save: async (next) => {
          setKeys(next)
          return true
        },
      })
      return (
        <div>
          <div
            id="scoped-sort-list"
            ref={sort.root}
            {...sort.bindings}
            className="message-sortable"
            style={{ margin: 0, padding: 0, width: 220 }}
          >
            {sort.keys.map((k) => (
              <div
                key={k}
                data-sort-key={k}
                style={{ height: 32, display: 'flex', alignItems: 'center', border: '1px solid #cbd5e1', marginBottom: 4, padding: '0 8px', background: '#fff' }}
              >
                <span data-sort-start="true" style={{ cursor: 'grab', width: '100%' }}>
                  Row {k}
                </span>
              </div>
            ))}
          </div>
        </div>
      )
    }

    function ScopedBench({ siblingModalOpen }) {
      const rootRef = useRef(null)
      const portalRef = useRef(null)
      const quoteBoxRef = useRef(null)
      const composerRef = useRef(null)
      const playbookWrapRef = useRef(null)
      const playbookMenuRef = useRef(null)
      const mentionBtnRef = useRef(null)
      const imgOriginRef = useRef(null)

      const [nodes, setNodes] = useState({ rootEl: null, portalEl: null })
      const [overlay, setOverlay] = useState(null)
      const [selectVal, setSelectVal] = useState('alpha')
      const [draftImages, setDraftImages] = useState(['sample.png'])

      useLayoutEffect(() => {
        const rootEl = rootRef.current
        const portalEl = portalRef.current
        setNodes({ rootEl, portalEl })
        if (!rootEl) return
        return registerMountedRootElement(rootEl, portalEl)
      }, [])

      window.__bench = {
        setOverlay: (next) => flushSync(() => setOverlay(next)),
        openPeek: () => openHubEntity({ kind: 'library', section: 'saved-clips', title: 'Saved Clips' }, { mode: 'peek' }),
        closePeek: () => closeHubSplit(),
        checkQuoteBlocked: () => hasBlockingOverlayForQuote(quoteBoxRef.current),
        resetDraftImages: () => flushSync(() => setDraftImages(['sample.png'])),
      }

      return (
        <div style={{ display: 'flex', gap: 16, padding: 20, width: 1220, height: 680, boxSizing: 'border-box' }}>
          <aside
            id="sibling-host-pane"
            style={{ width: 340, height: 620, border: '2px solid #64748b', position: 'relative', padding: 12, background: '#f8fafc' }}
          >
            <h3>Host Sibling View</h3>
            {siblingModalOpen && (
              <div
                id="sibling-host-modal"
                role="dialog"
                aria-modal="true"
                aria-label="Host Sibling Modal"
                style={{ width: 260, height: 140, background: '#fff', border: '1px solid #334155', padding: 12 }}
              >
                Host Sibling Modal Content
              </div>
            )}
          </aside>

          <div
            id="embedded-bot-pane"
            style={{ width: 800, height: 620, position: 'relative', border: '2px solid #2563eb', display: 'flex' }}
          >
            <div
              ref={rootRef}
              className="aexus-bot-root"
              data-host-mode="embedded"
              data-host-visible="true"
              data-presentation="messages"
              data-theme="white"
              data-shell-theme="light"
              style={{
                display: 'flex',
                flexDirection: 'column',
                width: '100%',
                height: '100%',
                minWidth: 0,
                minHeight: 0,
                position: 'relative',
                isolation: 'isolate',
                '--aexus-overlay-pos': 'absolute',
                '--aexus-vw': '800px',
                '--aexus-vh': '620px',
              }}
            >
              <HostRuntimeProvider
                host={{ mode: 'embedded', visible: true }}
                rootElement={nodes.rootEl}
                portalContainer={nodes.portalEl}
              >
                <CollaborationProvider>
                  <div className="message-view" style={{ padding: 16, flex: 1, overflow: 'auto' }}>
                    <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
                      <AppSelect
                        aria-label="Scoped Picker"
                        value={selectVal}
                        onChange={(e) => setSelectVal(e.target.value)}
                      >
                        <option value="alpha">Alpha Option</option>
                        <option value="beta">Beta Option</option>
                      </AppSelect>

                      <ConversationDownload
                        conversation="group:grp-r7-05"
                        entryId="m-1"
                        attachmentId="att-1"
                        name="architecture.md"
                      />

                      <VoiceRecorder
                        conversation="group:grp-r7-05"
                        onRecorded={() => {}}
                      />

                      <button ref={imgOriginRef} id="img-origin-btn" type="button">
                        Image Origin
                      </button>
                    </div>

                    <PendingQuestions conversation="group:grp-r7-05" />

                    <div style={{ margin: '10px 0' }}>
                      <ReplyPreview
                        reply={LONG_REPLY}
                        author="Atlas Bot"
                        onNavigate={() => {}}
                      />
                    </div>

                    <div
                      ref={quoteBoxRef}
                      id="quote-transcript"
                      tabIndex={-1}
                      style={{ padding: 12, border: '1px solid #cbd5e1', borderRadius: 8, marginBottom: 12 }}
                    >
                      <article data-chat-item="q-msg-1">
                        <p data-quote-text="true" id="quote-target-p">
                          Scoped portal quote selection verification inside embedded AexusBotRoot container.
                        </p>
                      </article>
                    </div>
                    <QuoteSelection
                      container={quoteBoxRef}
                      messages={[
                        {
                          id: 'q-msg-1',
                          source: 'Scoped portal quote selection verification inside embedded AexusBotRoot container.',
                          authorName: 'Atlas Bot',
                        },
                      ]}
                      onQuote={() => {}}
                    />

                    <DraftFiles
                      conversation="group:grp-r7-05"
                      images={draftImages}
                      files={[]}
                      onRemove={(p) => setDraftImages((prev) => prev.filter((x) => x !== p))}
                    />

                    <ExpressionDriver />
                    <SortableDriver />

                    <GroupComposerFooter
                      composer={composerRef}
                      text=""
                      botMode={false}
                      sending={false}
                      topicUnavailable={false}
                      playbooksOpen={overlay === 'playbooks'}
                      playbookPos={overlay === 'playbooks' ? { left: 430, bottom: 140 } : null}
                      playbookWrapRef={playbookWrapRef}
                      playbookMenuRef={playbookMenuRef}
                      mentionTriggerRef={mentionBtnRef}
                      onChangeText={() => {}}
                      onTogglePlaybooks={() => setOverlay((cur) => (cur === 'playbooks' ? null : 'playbooks'))}
                      onClosePlaybooks={() => setOverlay(null)}
                      onApplyPlaybook={() => setOverlay(null)}
                      onOpenStickers={() => {}}
                      onOpenCardComposer={() => {}}
                      onToggleMentionPicker={() => {}}
                      onSelectAllMentions={() => {}}
                    />

                    {overlay === 'menu' && (
                      <MessageMenu
                        anchor={{ x: 520, y: 180, originX: 516, originY: 176 }}
                        label="Scoped Message Actions"
                        onClose={() => setOverlay(null)}
                      >
                        <button type="button" role="menuitem">Copy text</button>
                      </MessageMenu>
                    )}

                    {overlay === 'hub-bot' && (
                      <HubBotPopover
                        source={{ kind: 'text', title: 'Test Excerpt', text: 'Analyze this post' }}
                        anchorRect={new DOMRect(620, 140, 90, 30)}
                        sessions={[EMP]}
                        onClose={() => setOverlay(null)}
                      />
                    )}

                    {overlay === 'workspace' && (
                      <MessageWorkspace title="Scoped Workspace" onClose={() => setOverlay(null)}>
                        <div>Workspace body</div>
                      </MessageWorkspace>
                    )}

                    {overlay === 'emp-delete' && (
                      <EmployeeDeleteDialog
                        employee={EMP}
                        onRemove={async () => setOverlay(null)}
                        onCancel={() => setOverlay(null)}
                      />
                    )}

                    {overlay === 'private-clear' && (
                      <ClearPrivateHistoryDialog
                        employeeId={EMP.id}
                        employeeTitle={EMP.title}
                        onClose={() => setOverlay(null)}
                      />
                    )}

                    {overlay === 'shared-files' && (
                      <ConversationSharedFiles
                        conversation="group:grp-r7-05"
                        query=""
                        author="all"
                        onAuthor={() => {}}
                        onMessage={async () => {}}
                      />
                    )}

                    {overlay === 'withdraw' && (
                      <GroupConversationModals
                        surfaceVisible={true}
                        botMode={false}
                        channelMode={false}
                        group={GROUP_FIXTURE}
                        sessions={[]}
                        topicId="all"
                        peekEmployeeId={null}
                        threadId={null}
                        stickersOpen={false}
                        cardComposer={null}
                        groupInfoOpen={null}
                        editing={false}
                        withdrawTarget={{
                          id: 'w-1',
                          text: 'Message to withdraw',
                          createdAt: 1700000000000,
                          author: { kind: 'operator' },
                        }}
                        withdrawBusy={false}
                        appearanceOpen={false}
                        accessOpen={false}
                        onPrivate={() => {}}
                        onSetPeekEmployee={() => {}}
                        onCloseThread={() => {}}
                        onCloseStickers={() => {}}
                        onSelectSticker={() => {}}
                        onCloseCardComposer={() => {}}
                        onCloseGroupInfo={() => {}}
                        onOpenEditing={() => {}}
                        onCloseEditing={() => {}}
                        onSelectTopic={async () => {}}
                        onCancelWithdraw={() => setOverlay(null)}
                        onConfirmWithdraw={() => setOverlay(null)}
                        onCloseAppearance={() => {}}
                        onCloseAccess={() => {}}
                      />
                    )}

                    {overlay === 'image-viewer' && (
                      <MessageImageViewer
                        items={[{ group: 'grp-r7-05', path: 'sample.png', name: 'sample.png' }]}
                        initialIndex={0}
                        initialSrc=${JSON.stringify(TINY_PNG)}
                        origin={() => imgOriginRef.current}
                        onClose={() => setOverlay(null)}
                      />
                    )}

                    <HubSplitStage />
                  </div>
                </CollaborationProvider>
                <div
                  ref={portalRef}
                  className="aexus-bot-portal-host"
                  style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 9000, overflow: 'hidden' }}
                />
              </HostRuntimeProvider>
            </div>
          </div>
        </div>
      )
    }

    function RootHarness() {
      const [stage, setStage] = useState('real-root')
      const [siblingModalOpen, setSiblingModalOpen] = useState(false)

      window.__harness = {
        setStage: (s) => flushSync(() => setStage(s)),
        setSiblingModal: (v) => flushSync(() => setSiblingModalOpen(v)),
        openRealRootPeek: () =>
          openHubEntity({ kind: 'library', section: 'saved-clips', title: 'Saved Clips' }, { mode: 'peek' }),
        closeRealRootPeek: () => closeHubSplit(),
      }

      if (stage === 'real-root') {
        return (
          <div style={{ display: 'flex', gap: 16, padding: 20, width: 1220, height: 680 }}>
            <aside id="real-sibling-pane" style={{ width: 340, height: 620, border: '1px solid #64748b' }}>
              Sibling Host Pane
            </aside>
            <div id="real-embed-pane" style={{ width: 800, height: 620, display: 'flex', position: 'relative' }}>
              <AexusBotRoot
                host={{
                  mode: 'embedded',
                  visible: true,
                  transport: window.agents,
                }}
              />
            </div>
          </div>
        )
      }

      return <ScopedBench siblingModalOpen={siblingModalOpen} />
    }

    createRoot(document.getElementById('root')).render(<RootHarness />)
  `

  const outfile = path.join(tempRoot, 'harness.js')
  const rawQueryPlugin = {
    name: 'vite-queries',
    setup(b) {
      b.onResolve({ filter: /\?raw$/ }, (args) => ({
        path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
        namespace: 'vite-raw',
      }))
      b.onLoad({ filter: /.*/, namespace: 'vite-raw' }, (args) => ({
        contents: fs.readFileSync(args.path, 'utf8'),
        loader: 'text',
      }))
      b.onResolve({ filter: /\?url(&.*)?$/ }, (args) => ({
        path: args.path,
        namespace: 'vite-url',
      }))
      b.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({
        contents: 'export default "data:application/javascript,"',
        loader: 'js',
      }))
    },
  }
  await build({
    stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile,
    jsx: 'automatic',
    plugins: [rawQueryPlugin],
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

  const cssOutfile = path.join(tempRoot, 'harness.css')

  browser = await chromium.launch({
    headless: true,
    ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.stack || err.message))

  await page.addInitScript((tinyPng) => {
    window.__bodyDirectAdditions = []
    window.agents = {
      mode: 'web',
      platform: 'macos',
      filePath: (f) => f?.name ?? '',
      rendererReady: () => {},
      openExternal: async () => {},
      onUiRequest: () => () => {},
      answerUi: () => {},
      onEvent: () => () => {},
      snapshot: async (cmd, args) => ({ value: await window.agents.call(cmd, args), revision: 1 }),
      call: async (cmd, args = {}) => {
        if (cmd === 'view.get') {
          return { presentation: 'messages', current: { kind: 'home' }, stack: [] }
        }
        if (cmd === 'session.list' || cmd === 'store.get') {
          return {
            revision: 1,
            preferences: { language: 'en', theme: 'white', shellTheme: 'light', pageZoom: 1 },
            sessions: [
              {
                id: 'emp-r7-05',
                title: 'Atlas Bot',
                role: 'Researcher',
                managementRole: 'secretary',
                engine: 'codex',
                status: 'idle',
                ready: true,
                avatar: 'robot',
                color: 'ocean',
                cwd: '/tmp/emp-r7-05',
                createdAt: 1700000000000,
              },
            ],
          }
        }
        if (cmd === 'session.summaries') return []
        if (cmd === 'question.list') {
          return {
            pendingCounts: { 'group:grp-r7-05': 1 },
            questions: [
              {
                id: 'q-1',
                conversation: 'group:grp-r7-05',
                status: 'pending',
                question: 'Approve scoped portal migration?',
                options: [
                  { id: 'yes', label: 'Approve' },
                  { id: 'no', label: 'Reject' },
                ],
                deadline: Date.now() + 60000,
                createdAt: Date.now() - 5000,
                revision: 1,
              },
            ],
            hasMore: false,
          }
        }
        if (cmd === 'question.get') {
          return {
            id: args.id || 'q-1',
            conversation: 'group:grp-r7-05',
            status: 'pending',
            question: 'Approve scoped portal migration?',
            options: [
              { id: 'yes', label: 'Approve' },
              { id: 'no', label: 'Reject' },
            ],
            deadline: Date.now() + 60000,
            createdAt: Date.now() - 5000,
            revision: 1,
          }
        }
        if (cmd === 'messenger.search') return { messages: [] }
        if (cmd === 'messenger.conversations' || cmd === 'messenger.bootstrap') {
          return { conversations: [], folders: [], unreadTotal: 0 }
        }
        if (cmd === 'conversation.policy') {
          return { members: [{ id: 'emp-r7-05', name: 'Atlas Bot' }] }
        }
        if (cmd === 'workspace.catalog') {
          return { workspaces: [{ id: 'ws-1', name: 'Main', path: '/tmp/emp-r7-05', view: 'messages' }] }
        }
        if (cmd === 'direct.storage') {
          return { messageCount: 3, fileCount: 1, totalBytes: 1024, uploadStagingBytes: 0 }
        }
        if (cmd === 'conversation.workspace') {
          return { storage: { kind: 'local' } }
        }
        if (cmd === 'conversation.files') {
          return {
            files: [
              {
                id: 'sf-1',
                name: 'notes.bin',
                path: 'notes.bin',
                mimeType: 'application/octet-stream',
                bytes: 512,
                version: 1,
                state: 'available',
                canTrash: true,
                canRestore: false,
                sharedAt: 1700000000000,
                referenceCount: 1,
              },
            ],
            total: 1,
            totalBytes: 512,
            nextOffset: null,
            readOnly: false,
          }
        }
        if (cmd === 'chat.file' || cmd === 'workspace.image') {
          if (args.operation === 'info') return { exists: true, regular: true, bytes: 68 }
          return {
            mimeType: 'image/png',
            data: tinyPng.replace(/^data:image\/png;base64,/, ''),
          }
        }
        if (cmd === 'cloud-host.list') return { hosts: [] }
        if (cmd === 'channel.list') return { channels: [] }
        if (cmd === 'bot.list') return { bots: [] }
        if (cmd === 'plugin.list') return { plugins: [] }
        return {}
      },
    }
  }, TINY_PNG)

  await page.route('http://127.0.0.1:19705/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/harness.js') {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        body: fs.readFileSync(outfile),
      })
      return
    }
    if (url.pathname === '/harness.css' && fs.existsSync(cssOutfile)) {
      await route.fulfill({
        status: 200,
        contentType: 'text/css; charset=utf-8',
        body: fs.readFileSync(cssOutfile),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><head><meta charset="utf-8">${
        fs.existsSync(cssOutfile) ? '<link rel="stylesheet" href="/harness.css">' : ''
      }<style>.aexus-bot-portal-host > * { pointer-events: auto; }</style></head><body style="margin:0"><div id="root"></div><script src="/harness.js"></script></body></html>`,
    })
  })
  await page.goto('http://127.0.0.1:19705/')
  if (pageErrors.length > 0) {
    throw new Error(`Harness startup threw pageerror:\n${pageErrors.join('\n')}`)
  }

  // =========================================================================
  // CHECK A: Real Embedded `<AexusBotRoot host={{ mode: 'embedded' }} />`
  // =========================================================================
  await expect(page.locator('#real-embed-pane .aexus-bot-root[data-host-mode="embedded"]')).toHaveCount(1)
  await expect(
    page.locator('#real-embed-pane .aexus-bot-root[data-host-mode="embedded"] > .aexus-bot-portal-host'),
  ).toHaveCount(1)

  // Install direct-child MutationObserver on document.body after root mount
  await page.evaluate(() => {
    window.__bodyDirectAdditions = []
    window.__bodyObserver = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node instanceof HTMLElement) {
            window.__bodyDirectAdditions.push(node.className || node.tagName)
          }
        }
      }
    })
    window.__bodyObserver.observe(document.body, { childList: true, subtree: false })
  })

  await page.evaluate(() => window.__harness.openRealRootPeek())
  await expect(
    page.locator('#real-embed-pane .aexus-bot-root > .aexus-bot-portal-host .hub-peek-backdrop'),
  ).toHaveCount(1)
  assert.equal(
    await page.locator('body > .hub-peek-backdrop').count(),
    0,
    'HubSplitStage inside embedded <AexusBotRoot> must NOT portal to document.body',
  )
  await page.evaluate(() => window.__harness.closeRealRootPeek())
  await expect(page.locator('.hub-peek-backdrop')).toHaveCount(0)

  pass('Embedded <AexusBotRoot>: mounts .aexus-bot-portal-host and scopes HubSplitStage portal with 0 body children')

  // =========================================================================
  // CHECK B: All Scoped Chat/Menu/Dialog/Popover Portals Inside .aexus-bot-portal-host
  // =========================================================================
  await page.evaluate(() => window.__harness.setStage('bench'))
  const portalHost = page.locator('#embedded-bot-pane .aexus-bot-root > .aexus-bot-portal-host')
  await expect(portalHost).toHaveCount(1)

  // 1. AppSelect
  await page.getByRole('button', { name: 'Scoped Picker' }).click()
  await expect(portalHost.locator('.app-select-menu')).toHaveCount(1)
  const selectBounds = await page.evaluate(() => {
    const pane = document.querySelector('#embedded-bot-pane .aexus-bot-root').getBoundingClientRect()
    const menu = document.querySelector('.app-select-menu').getBoundingClientRect()
    return { pane, menu }
  })
  assert.ok(
    selectBounds.menu.left >= selectBounds.pane.left && selectBounds.menu.right <= selectBounds.pane.right,
    `AppSelect menu must stay inside embedded pane (${JSON.stringify(selectBounds)})`,
  )
  await page.keyboard.press('Escape')
  await expect(portalHost.locator('.app-select-menu')).toHaveCount(0)

  // 2. MessageMenu
  await page.evaluate(() => window.__bench.setOverlay('menu'))
  await expect(portalHost.locator('.messenger-menu')).toHaveCount(1)
  const menuBounds = await page.evaluate(() => {
    const pane = document.querySelector('#embedded-bot-pane .aexus-bot-root').getBoundingClientRect()
    const menu = document.querySelector('.messenger-menu').getBoundingClientRect()
    return { pane, menu }
  })
  assert.ok(
    menuBounds.menu.left >= menuBounds.pane.left && menuBounds.menu.right <= menuBounds.pane.right,
    `MessageMenu must clamp inside embedded pane (${JSON.stringify(menuBounds)})`,
  )
  await page.evaluate(() => window.__bench.setOverlay(null))

  // 3. HubSplitStage (HubQuickPeekDrawer)
  await page.evaluate(() => window.__bench.openPeek())
  await expect(portalHost.locator('.hub-peek-backdrop')).toHaveCount(1)
  await page.evaluate(() => window.__bench.closePeek())
  await expect(portalHost.locator('.hub-peek-backdrop')).toHaveCount(0)

  // 4. HubBotPopover
  await page.evaluate(() => window.__bench.setOverlay('hub-bot'))
  await expect(portalHost.locator('.hub-bot-popover')).toHaveCount(1)
  await page.evaluate(() => window.__bench.setOverlay(null))

  // 5. MessageWorkspace
  await page.evaluate(() => window.__bench.setOverlay('workspace'))
  await expect(portalHost.locator('.message-workspace-overlay')).toHaveCount(1)
  await page.evaluate(() => window.__bench.setOverlay(null))

  // 6. PendingQuestions
  await expect(page.locator('.question-pending-banner')).toHaveCount(1)
  await page.locator('.question-pending-banner').click()
  await expect(portalHost.locator('.question-inbox-overlay')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close pending decisions' }).click()
  await expect(portalHost.locator('.question-inbox-overlay')).toHaveCount(0)

  // 7. EmployeeDeleteDialog
  await page.evaluate(() => window.__bench.setOverlay('emp-delete'))
  await expect(portalHost.locator('.employee-delete-layer')).toHaveCount(1)
  await page.evaluate(() => window.__bench.setOverlay(null))

  // 8. ConversationDownload (WorkspaceCopyDialog)
  await page.locator('.workspace-copy-trigger').click()
  await expect(portalHost.locator('.workspace-copy-overlay')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close workspace copy' }).click()
  await expect(portalHost.locator('.workspace-copy-overlay')).toHaveCount(0)

  // 9. ClearPrivateHistoryDialog
  await page.evaluate(() => window.__bench.setOverlay('private-clear'))
  await expect(portalHost.locator('.private-clear-dialog')).toHaveCount(1)
  await page.evaluate(() => window.__bench.setOverlay(null))

  // 10. ConversationSharedFiles trash confirm & preview dialogs
  await page.evaluate(() => window.__bench.setOverlay('shared-files'))
  await expect(page.locator('.shared-file-row')).toHaveCount(1)
  await page.locator('.shared-file-name').click()
  await expect(portalHost.locator('.shared-file-preview')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close file preview' }).click()
  await expect(portalHost.locator('.shared-file-preview')).toHaveCount(0)
  await page.getByRole('button', { name: 'Select' }).click()
  await page.getByRole('checkbox', { name: 'Select notes.bin' }).check()
  await page.getByRole('button', { name: 'Move to Trash' }).click()
  await expect(portalHost.locator('.shared-file-confirm')).toHaveCount(1)
  await page.evaluate(() => window.__bench.setOverlay(null))

  // 11. GroupConversationModals withdraw confirmation dialog
  await page.evaluate(() => window.__bench.setOverlay('withdraw'))
  await expect(portalHost.locator('.message-withdraw-layer')).toHaveCount(1)
  await page.evaluate(() => window.__bench.setOverlay(null))

  // 12. GroupComposerFooter playbook menu
  await page.evaluate(() => window.__bench.setOverlay('playbooks'))
  await expect(portalHost.locator('.group-playbook-menu')).toHaveCount(1)
  await page.evaluate(() => window.__bench.setOverlay(null))

  // 13. VoiceRecorder RecordingDialog
  await page.locator('.message-record-voice').click()
  await expect(portalHost.locator('.voice-recorder-overlay')).toHaveCount(1)
  await page.getByRole('button', { name: 'Discard recording' }).first().click()
  await expect(portalHost.locator('.voice-recorder-overlay')).toHaveCount(0)

  // 14. ReplyPreview hover card
  const replyBtn = page.locator('.message-reply-link')
  const replyBox = await replyBtn.boundingBox()
  await page.mouse.move(replyBox.x + 20, replyBox.y + replyBox.height / 2)
  await expect(portalHost.locator('.reply-hover-preview-card')).toHaveCount(1, { timeout: 3000 })
  await page.mouse.move(10, 10)
  await expect(portalHost.locator('.reply-hover-preview-card')).toHaveCount(0)

  pass('Portal containment: all 14 menus, drawers, dialogs, popovers, and hover cards mount inside .aexus-bot-portal-host')

  // =========================================================================
  // CHECK C: Sibling Isolation (QuoteSelection vs Sibling Modal & SortableList)
  // =========================================================================
  await page.evaluate(() => window.__harness.setSiblingModal(true))
  await expect(page.locator('#sibling-host-modal[role="dialog"][aria-modal="true"]')).toHaveCount(1)

  const blockedBySibling = await page.evaluate(() => window.__bench.checkQuoteBlocked())
  assert.equal(
    blockedBySibling,
    false,
    'A [role="dialog"][aria-modal="true"] in the sibling host pane must NOT block QuoteSelection inside .aexus-bot-root',
  )

  // Select text inside #quote-target-p and verify QuoteSelectionToolbar renders inside .aexus-bot-portal-host!
  await page.evaluate(() => {
    const p = document.getElementById('quote-target-p')
    const textNode = p.firstChild
    const range = document.createRange()
    range.setStart(textNode, 0)
    range.setEnd(textNode, 27)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await expect(portalHost.locator('.message-quote-selection')).toHaveCount(1)
  const quoteBounds = await page.evaluate(() => {
    const pane = document.querySelector('#embedded-bot-pane .aexus-bot-root').getBoundingClientRect()
    const bar = document.querySelector('.message-quote-selection').getBoundingClientRect()
    return { pane, bar }
  })
  assert.ok(
    quoteBounds.bar.left >= quoteBounds.pane.left && quoteBounds.bar.right <= quoteBounds.pane.right,
    `QuoteSelectionToolbar must position within embedded pane (${JSON.stringify(quoteBounds)})`,
  )

  // Now open an IN-SCOPE modal inside .aexus-bot-portal-host -> QuoteSelection MUST be blocked and dismiss!
  await page.evaluate(() => window.__bench.setOverlay('emp-delete'))
  assert.equal(
    await page.evaluate(() => window.__bench.checkQuoteBlocked()),
    true,
    'An in-scope modal inside .aexus-bot-portal-host MUST block QuoteSelection',
  )
  await expect(portalHost.locator('.message-quote-selection')).toHaveCount(0)
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges()
    window.__bench.setOverlay(null)
  })

  // SortableList dragging sets data-message-sorting on .aexus-bot-root, NEVER on document.body
  const row1 = page.locator('#scoped-sort-list [data-sort-key="s1"] [data-sort-start]')
  const row3 = page.locator('#scoped-sort-list [data-sort-key="s3"]')
  const r1Box = await row1.boundingBox()
  const r3Box = await row3.boundingBox()
  await page.mouse.move(r1Box.x + r1Box.width / 2, r1Box.y + r1Box.height / 2)
  await page.mouse.down()
  await page.mouse.move(r1Box.x + r1Box.width / 2, r3Box.y + r3Box.height - 2, { steps: 6 })

  const activeSortDataset = await page.evaluate(() => ({
    rootSorting: document.querySelector('#embedded-bot-pane .aexus-bot-root')?.dataset.messageSorting ?? null,
    bodySorting: document.body.dataset.messageSorting ?? null,
  }))
  assert.equal(activeSortDataset.rootSorting, 'y', 'Active drag must set data-message-sorting="y" on .aexus-bot-root')
  assert.equal(activeSortDataset.bodySorting, null, 'Active drag must NOT mutate document.body.dataset.messageSorting')

  await page.mouse.up()
  await expect
    .poll(() =>
      page.evaluate(() => ({
        rootSorting: document.querySelector('#embedded-bot-pane .aexus-bot-root')?.dataset.messageSorting ?? null,
        bodySorting: document.body.dataset.messageSorting ?? null,
      })),
    )
    .toEqual({ rootSorting: null, bodySorting: null })

  pass('Sibling isolation: sibling host modal ignored by QuoteSelection, and SortableList scopes data-message-sorting to .aexus-bot-root')

  // =========================================================================
  // CHECK D: Imperative Ghost Containment (animateChipExit, MessageImageViewer, useMessageExpression)
  // =========================================================================
  // Track portal-host imperative additions to prove ghosts mount inside .aexus-bot-portal-host
  await page.evaluate(() => {
    window.__portalImperativeTags = []
    const host = document.querySelector('#embedded-bot-pane .aexus-bot-root > .aexus-bot-portal-host')
    window.__portalObserver = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node instanceof HTMLElement) {
            if (node.dataset.attachmentExit === 'true') window.__portalImperativeTags.push('attachment-exit')
            if (node.dataset.messageImageExit === 'true') window.__portalImperativeTags.push('image-exit')
            if (node.classList.contains('message-expression-flight')) window.__portalImperativeTags.push('expression-flight')
          }
        }
      }
    })
    window.__portalObserver.observe(host, { childList: true, subtree: false })
  })

  // 1. DraftFiles animateChipExit
  await page.getByRole('button', { name: 'Remove attachment sample.png' }).click()
  await expect.poll(() => page.evaluate(() => window.__portalImperativeTags.includes('attachment-exit'))).toBe(true)
  await expect(portalHost.locator('[data-attachment-exit="true"]')).toHaveCount(0)

  // 2. MessageImageViewer open + close exit clone
  await page.evaluate(() => window.__bench.setOverlay('image-viewer'))
  await expect(portalHost.locator('.message-image-overlay')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close image preview' }).click()
  await expect.poll(() => page.evaluate(() => window.__portalImperativeTags.includes('image-exit'))).toBe(true)
  await expect(portalHost.locator('[data-message-image-exit="true"]')).toHaveCount(0)

  // 3. useMessageExpression reaction flight glyph
  await page.evaluate(() => window.__triggerReactionFlight())
  await expect.poll(() => page.evaluate(() => window.__portalImperativeTags.includes('expression-flight'))).toBe(true)
  await expect(portalHost.locator('.message-expression-flight')).toHaveCount(0, { timeout: 3000 })

  const bodyLeaks = await page.evaluate(() => window.__bodyDirectAdditions)
  assert.deepEqual(
    bodyLeaks,
    [],
    `Expected 0 overlay/ghost elements appended directly to document.body, got: ${JSON.stringify(bodyLeaks)}`,
  )
  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('\n')}`)

  pass('Imperative ghost containment: animateChipExit, MessageImageViewer close clone & reaction flight stay in .aexus-bot-portal-host and clean up')

  console.log(`ALL ${passed.length} SEAT-R7-05 CHECKS PASSED`)
} finally {
  await browser?.close()
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
