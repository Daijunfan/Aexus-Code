// Round 3 Seat 15 regression & decomposition suite:
// 1. R3-BLT-02 LOC & Export Preservation Audit across all 6 original + 6 new webai/ modules (<= 600 target, <= 650 ceiling, plus per-file §3 budgets).
// 2. Zero runtime cycles verified via architecture-boundaries-test.mjs (`cycles: []`).
// 3. Headless Chromium Component & Hook Smoke: mounts WebAiModelControlsBar (WebAiCapabilityBar), WebAiToolbar,
//    WebAiGridStageBody, WebAiEffortPopover, WebAiGrokModePopover, WebAiGeminiModeSwitch, WebAiGrokSurfaceSwitch,
//    and hook probe exercising useWebAiCharacterActions (41 properties) & useWebAiDispatch (13 properties) with 0 page errors.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const root = path.resolve(import.meta.dirname, '..')
const renderer = path.join(root, 'src/renderer/src')

const ORIGINAL_WEBAI_FILES = [
  'src/renderer/src/components/chats/webai/useWebAiCharacterActions.ts',
  'src/renderer/src/components/chats/webai/WebAiModelControls.tsx',
  'src/renderer/src/components/chats/webai/useWebAiSubpageLifecycle.ts',
  'src/renderer/src/components/chats/webai/WebAiToolbar.tsx',
  'src/renderer/src/components/chats/webai/useWebAiDispatch.ts',
  'src/renderer/src/components/chats/webai/WebAiCapabilitySelectors.tsx',
]

const NEW_WEBAI_FILES = [
  'src/renderer/src/components/chats/webai/useWebAiReplyAndAuthActions.ts',
  'src/renderer/src/components/chats/webai/useWebAiCapabilityOptions.ts',
  'src/renderer/src/components/chats/webai/useWebAiStatusDerivation.ts',
  'src/renderer/src/components/chats/webai/WebAiGridStageBody.tsx',
  'src/renderer/src/components/chats/webai/useWebAiSlashAndOutbox.ts',
  'src/renderer/src/components/chats/webai/WebAiEffortAndModePopovers.tsx',
]

const EXPECTED_CHARACTER_ACTION_KEYS = [
  'renamingId', 'renameDraft', 'setRenameDraft', 'startRename', 'submitRename', 'cancelRename',
  'actionsMenu', 'setActionsMenu', 'menuCharacter', 'menuGroup',
  'showActionsMenu', 'handleContextCharacterMenu', 'showGroupActionsMenu', 'handleContextGroupMenu',
  'deleteTarget', 'setDeleteTarget', 'deleteGroupTarget', 'setDeleteGroupTarget',
  'readerModal', 'setReaderModal', 'lightbox', 'setLightbox',
  'syncing', 'syncingChromeAuthFor', 'chromeAuthFeedback', 'hasQueuedFor',
  'handleCreateCharacter', 'handleDeleteConfirm', 'handleGroupDeleted', 'handleDeleteGroupConfirm',
  'handleFork', 'handleNewChat', 'handlePinToggle', 'handleOpenAuth', 'copyReply', 'handleCopyAll',
  'syncChrome', 'triggerSyncChrome', 'handleSyncChromeAuth', 'handlePickStarter', 'replyActions',
]

const EXPECTED_DISPATCH_KEYS = [
  'pendingSubmissions', 'pendingFor', 'queuedEdit', 'setQueuedEdit', 'enqueueMessages',
  'handleSend', 'handleStop', 'executeSlashCommand', 'pickNativeSlashChoice',
  'removeQueuedMessage', 'moveQueuedMessage', 'editQueuedMessage', 'saveQueuedEdit',
]

function pass(label) {
  console.log(`PASS [seat-r3-15] ${label}`)
}

function verifyLocAndZeroCycles() {
  const tightBudgets = new Map([
    ['src/renderer/src/components/chats/webai/useWebAiCharacterActions.ts', 470],
    ['src/renderer/src/components/chats/webai/useWebAiReplyAndAuthActions.ts', 410],
    ['src/renderer/src/components/chats/webai/WebAiModelControls.tsx', 470],
    ['src/renderer/src/components/chats/webai/useWebAiCapabilityOptions.ts', 360],
    ['src/renderer/src/components/chats/webai/useWebAiSubpageLifecycle.ts', 460],
    ['src/renderer/src/components/chats/webai/useWebAiStatusDerivation.ts', 310],
    ['src/renderer/src/components/chats/webai/WebAiToolbar.tsx', 520],
    ['src/renderer/src/components/chats/webai/WebAiGridStageBody.tsx', 240],
    ['src/renderer/src/components/chats/webai/useWebAiDispatch.ts', 490],
    ['src/renderer/src/components/chats/webai/useWebAiSlashAndOutbox.ts', 280],
    ['src/renderer/src/components/chats/webai/WebAiCapabilitySelectors.tsx', 450],
    ['src/renderer/src/components/chats/webai/WebAiEffortAndModePopovers.tsx', 300],
  ])
  const counts = {}
  for (const rel of [...ORIGINAL_WEBAI_FILES, ...NEW_WEBAI_FILES]) {
    const abs = path.join(root, rel)
    assert.ok(fs.existsSync(abs), `Expected WebAI module to exist: ${rel}`)
    const raw = fs.readFileSync(abs, 'utf8')
    const lines = raw.split('\n').length
    const loc = raw.endsWith('\n') ? lines - 1 : lines
    counts[path.basename(rel)] = loc
    assert.ok(loc <= 650, `${rel} exceeds hard ceiling 650 LOC (${loc} LOC)`)
    assert.ok(loc <= 600, `${rel} exceeds target 600 LOC (${loc} LOC)`)
    const tight = tightBudgets.get(rel)
    assert.ok(tight && loc <= tight, `SEAT-15 §3 budget exceeded for ${rel}: ${loc} > ${tight}`)
    assert.equal(
      /\b(useStoreSnapshot|subscribeSnapshot|getStoreSnapshot)\b/.test(raw),
      false,
      `${rel} must not use full-snapshot store subscriptions`,
    )
  }
  pass(`LOC audit: all 6 original + 6 extracted webai/ modules satisfy §3 budgets & <= 600 LOC (${JSON.stringify(counts)})`)

  const archOut = execFileSync(process.execPath, [path.join(root, 'test/architecture-boundaries-test.mjs')], {
    cwd: root,
    encoding: 'utf8',
  })
  const parsed = JSON.parse(archOut)
  assert.deepEqual(parsed.after?.cycles, [], `Expected 0 architecture cycles, got ${JSON.stringify(parsed.after?.cycles)}`)
  pass(`Architecture boundaries: ${parsed.after.files} files, ${parsed.after.edges} edges, cycles: []`)
}

async function runComponentAndHookSmoke() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r3-15-'))
  let browser
  try {
    const styles = [...fs.readFileSync(path.join(renderer, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
      .map(([, , file]) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(renderer, file) : file))
      .join('\n')

    const harnessSource = `
      import React, { useEffect, useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import * as CharActionsMod from './components/chats/webai/useWebAiCharacterActions'
      import * as ReplyAuthMod from './components/chats/webai/useWebAiReplyAndAuthActions'
      import * as ModelControlsMod from './components/chats/webai/WebAiModelControls'
      import * as CapOptionsMod from './components/chats/webai/useWebAiCapabilityOptions'
      import * as LifecycleMod from './components/chats/webai/useWebAiSubpageLifecycle'
      import * as StatusDerivMod from './components/chats/webai/useWebAiStatusDerivation'
      import * as ToolbarMod from './components/chats/webai/WebAiToolbar'
      import * as GridBodyMod from './components/chats/webai/WebAiGridStageBody'
      import * as DispatchMod from './components/chats/webai/useWebAiDispatch'
      import * as SlashOutboxMod from './components/chats/webai/useWebAiSlashAndOutbox'
      import * as CapSelectorsMod from './components/chats/webai/WebAiCapabilitySelectors'
      import * as EffortPopoversMod from './components/chats/webai/WebAiEffortAndModePopovers'
      import { WebAiCapabilityBar } from './components/chats/WebAiCapabilityDock'
      import { createLiveReplies } from './components/chats/webAiLiveReplies'
      import { setInterfaceLanguage } from './i18n'
      import './styles/chats-web.css'
      ${styles}

      setInterfaceLanguage('en')

      window.__exportsAudit = {
        charActions: Object.keys(CharActionsMod).sort(),
        replyAuth: Object.keys(ReplyAuthMod).sort(),
        modelControls: Object.keys(ModelControlsMod).sort(),
        capOptions: Object.keys(CapOptionsMod).sort(),
        lifecycle: Object.keys(LifecycleMod).sort(),
        statusDeriv: Object.keys(StatusDerivMod).sort(),
        toolbar: Object.keys(ToolbarMod).sort(),
        gridBody: Object.keys(GridBodyMod).sort(),
        dispatch: Object.keys(DispatchMod).sort(),
        slashOutbox: Object.keys(SlashOutboxMod).sort(),
        capSelectors: Object.keys(CapSelectorsMod).sort(),
        effortPopovers: Object.keys(EffortPopoversMod).sort(),
        sameGridBody: ToolbarMod.WebAiGridStageBody === GridBodyMod.WebAiGridStageBody,
        sameEffortPopover: CapSelectorsMod.WebAiEffortPopover === EffortPopoversMod.WebAiEffortPopover,
        sameGrokPopover: CapSelectorsMod.WebAiGrokModePopover === EffortPopoversMod.WebAiGrokModePopover,
        sameDialogDismissal: LifecycleMod.useWebAiDialogDismissal === StatusDerivMod.useWebAiDialogDismissal,
        sameAccountsDeriv: LifecycleMod.useWebAiAccountsAndStatusDerivation === StatusDerivMod.useWebAiAccountsAndStatusDerivation,
      }

      window.__events = {
        models: [],
        efforts: [],
        modes: [],
        tools: [],
        newChats: [],
        gridCols: [],
        quickPicks: [],
      }

      const sampleSummary = {
        id: 'cc_smoke_1',
        name: 'ChatGPT Smoke',
        providerId: 'chatgpt',
        avatar: 'chatgpt',
        sessionUrl: 'https://chatgpt.com/c/smoke',
        model: 'gpt-5',
        effort: 'medium',
        tools: ['web_search'],
        roundCount: 1,
      }
      const sampleCharacter = {
        ...sampleSummary,
        rounds: [
          {
            id: 'r_1',
            prompt: 'Hello world',
            assistantText: 'Smoke answer',
            status: 'done',
            attachments: [],
            createdAt: '2026-12-18T00:00:00.000Z',
          },
        ],
      }

      function HookContractsProbe() {
        const [drafts, setDrafts] = useState({ cc_smoke_1: { prompt: '/clear', attachments: [] } })
        const [outboxes, setOutboxes] = useState({})
        const outboxesRef = useRef(outboxes)
        outboxesRef.current = outboxes
        const updateOutbox = (key, updater) => {
          setOutboxes((prev) => {
            const cur = prev[key] ?? { messages: [], paused: false }
            const next = { ...prev, [key]: updater(cur) }
            outboxesRef.current = next
            return next
          })
        }
        const composerRef = useRef(null)
        const bridgeRef = useRef(null)
        const [replies] = useState(createLiveReplies)
        const [, setFocusId] = useState('cc_smoke_1')
        const [, setSelectedIds] = useState(['cc_smoke_1'])
        const [, setBatchDrafts] = useState({})
        const [, setGroupEditor] = useState(undefined)
        const [, setSetupOpen] = useState(false)
        const [, setFreshContext] = useState(null)
        const [, setWorkflowEditor] = useState(undefined)
        const [, followLatest] = useState(0)
        const [, setSlashIndex] = useState(0)

        const runState = LifecycleMod.useWebAiRunState(updateOutbox)
        const summaries = new Map([[sampleSummary.id, sampleSummary]])
        const detailsById = { [sampleSummary.id]: sampleCharacter }

        const updateDraft = (updater, key = 'cc_smoke_1') => {
          setDrafts((prev) => ({ ...prev, [key]: updater(prev[key] ?? { prompt: '', attachments: [] }) }))
        }

        const actions = CharActionsMod.useWebAiCharacterActions({
          isZh: false,
          characters: [sampleSummary],
          groups: [],
          catalogReady: true,
          detailsById,
          replies,
          loadCharacters: async () => {},
          loadCharacterDetail: async () => {},
          targetCharacterIds: ['cc_smoke_1'],
          runningCharacterIds: new Set(),
          sidebarDrafts: drafts,
          outboxes,
          outboxesRef,
          updateOutbox,
          viewMode: 'focus',
          focusId: 'cc_smoke_1',
          currentGroup: undefined,
          groupId: undefined,
          nativeEngine: true,
          connected: true,
          chromeConnected: true,
          focusProviderReady: true,
          axSelected: false,
          axReady: false,
          sending: false,
          overlappingRun: false,
          creating: false,
          accountUnavailable: false,
          newProvider: 'chatgpt',
          newName: '',
          createProvider: 'chatgpt',
          claudeAccount: '',
          composerRef,
          bridgeRef,
          onRefreshStatus: async () => {},
          changeCharacter: async (_id, fn) => { await fn() },
          openCharacter: () => {},
          openGroup: () => {},
          chooseMode: () => {},
          startCreate: () => {},
          startImportModal: () => {},
          openSetupPanel: () => {},
          openTransportPanel: () => {},
          setViewMode: () => {},
          setGroupId: () => {},
          setFocusId,
          setSelectedIds,
          setDrafts,
          updateDraft,
          setBatchDrafts,
          setGroupEditor,
          setNewName: () => {},
          setCreateOpen: () => {},
          setCreating: () => {},
          setSetupOpen,
          setFreshContext,
          setActionError: () => {},
          setWorkflowEditor,
          followLatest,
          openSaveTextAsSkill: () => {},
        })

        const dispatch = DispatchMod.useWebAiDispatch({
          isZh: false,
          catalogReady: true,
          draftKey: 'cc_smoke_1',
          viewMode: 'focus',
          onSetViewMode: () => {},
          focusId: 'cc_smoke_1',
          focusSummary: sampleSummary,
          activeFocusChar: sampleCharacter,
          focusProviderProfile: undefined,
          focusUsesNative: true,
          focusDisplayEffort: 'medium',
          currentGroup: undefined,
          targetCharacterIds: ['cc_smoke_1'],
          watchedIds: ['cc_smoke_1'],
          summaries,
          detailsById,
          status: null,
          connected: true,
          chromeConnected: true,
          axSelected: false,
          axReady: false,
          requiresSignIn: false,
          needsRelay: false,
          hasRetiredTarget: false,
          targetBusyControl: false,
          canQueue: true,
          willQueue: true,
          continuedRounds: [],
          changingById: {},
          characterChangeRef: useRef(new Set()),
          activeRunsRef: runState.activeRuns,
          runs: runState.runs,
          onSetRuns: runState.setRuns,
          finishRun: runState.finishRun,
          outboxes,
          outboxesRef,
          updateOutbox,
          draft: drafts.cc_smoke_1 ?? { prompt: '', attachments: [] },
          setDrafts,
          updateDraft,
          saveDrafts: () => {},
          unconfirmedDraftsRef: useRef({}),
          uploadCountsRef: useRef({}),
          composingRef: useRef(false),
          composerRef,
          slashCommands: [{ cmd: '/clear', label: 'Clear', labelZh: '清空', desc: 'Clear', descZh: '清空' }],
          showSlashPalette: false,
          activeUnifiedSlash: undefined,
          slashDismissed: false,
          slashInsertedByButtonRef: useRef(null),
          onSetSlashForced: () => {},
          onSetSlashDismissed: () => {},
          onSetSlashIndex: setSlashIndex,
          showNativePicker: false,
          nativePicker: { selectedWorkflow: null, selectedSkill: null, selected: null, pickWorkflow: () => {}, pickSkill: () => {}, pick: () => {} },
          onSetFreshContext: setFreshContext,
          onSetTransportPanel: () => {},
          onSetSetupOpen: () => {},
          onSetOptionsFor: () => {},
          onSetActionError: () => {},
          onFollowLatest: followLatest,
          onLoadCharacters: async () => {},
          onCopyAll: actions.handleCopyAll,
          onSyncChrome: () => actions.syncChrome(),
          onNewChat: actions.handleNewChat,
          onFork: actions.handleFork,
          onEffortChange: async () => {},
          onToolToggle: async () => {},
          onModeSet: async () => {},
          characterUsesNative: () => true,
        })

        useEffect(() => {
          window.__hookAudit = {
            characterActionKeys: Object.keys(actions),
            dispatchKeys: Object.keys(dispatch),
            bridgePopulated: Boolean(bridgeRef.current),
            currentPrompt: drafts.cc_smoke_1?.prompt ?? '',
            outboxCount: outboxes.cc_smoke_1?.messages?.length ?? 0,
            execClear: () => dispatch.executeSlashCommand('/clear'),
            enqueueTwo: () => {
              updateOutbox('cc_smoke_1', (b) => ({ ...b, paused: true }))
              dispatch.enqueueMessages([
                { prompt: 'First queued', attachments: [] },
                { prompt: 'Second queued', attachments: [] },
              ])
            },
            outboxesRef,
            moveDownFirst: () => {
              const firstId = outboxesRef.current.cc_smoke_1?.messages?.[0]?.id
              if (firstId) dispatch.moveQueuedMessage(firstId, 1)
            },
          }
        })

        return <textarea ref={composerRef} data-hook-probe="true" defaultValue="" />
      }

      function SmokeHarness() {
        const [optionsOpen, setOptionsOpen] = useState(true)
        const triggerRef = useRef(null)
        const [replies] = useState(createLiveReplies)
        const liveOptions = {
          models: [
            { id: 'gpt-5', name: 'GPT-5', selected: true },
            { id: 'gpt-5-pro', name: 'GPT-5 Pro', selected: false },
          ],
          currentModel: 'GPT-5',
          efforts: [
            { id: 'medium', name: 'Medium', selected: true },
            { id: 'high', name: 'High', selected: false },
          ],
          currentEffort: 'Medium',
          tools: [{ id: 'web_search', name: 'Search', active: true }],
          verified: true,
          updatedAt: Date.now(),
        }

        return (
          <div style={{ padding: '260px 24px 120px', height: '100vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 260 }}>
            <HookContractsProbe />

            <section id="toolbar-smoke">
              <ToolbarMod.WebAiToolbar
                isZh={false}
                viewMode="focus"
                characters={[sampleSummary]}
                focusId={sampleSummary.id}
                focusSummary={sampleSummary}
                focusShortLabel="ChatGPT"
                focusHeaderDotState="is-ready"
                focusHeaderStatusText="GPT-5"
                focusActiveToolCount={1}
                focusUsesNative={true}
                focusChanging={false}
                focusRetired={false}
                chromeConnected={true}
                axSelected={false}
                requiresSignIn={false}
                heroShowingSignInCta={false}
                sending={false}
                syncing={false}
                loading={false}
                syncingChromeAuthFor={null}
                targetCharacterIds={[sampleSummary.id]}
                effectiveCols={2}
                headerMenuOpen={false}
                status={null}
                needsRelay={false}
                setupOpen={false}
                copiedPath={false}
                freshContext={null}
                visibleError=""
                actionError=""
                loadError=""
                hasQueuedForFocus={false}
                onOpenMobileDirectory={() => {}}
                onEditGroup={() => {}}
                onSyncChromeAuth={() => {}}
                onChooseMode={() => {}}
                onOpenAuth={() => {}}
                onSyncChrome={() => {}}
                onNewChat={(id) => window.__events.newChats.push(id)}
                onSelectGridCols={(c) => window.__events.gridCols.push(c)}
                onOpenHeaderMenu={() => {}}
                onToggleSetupOpen={() => {}}
                onCopyRelayPath={() => {}}
                onClearActionError={() => {}}
                onReloadAll={() => {}}
                onActionError={() => {}}
              />
            </section>

            <section id="grid-body-smoke">
              <ToolbarMod.WebAiGridStageBody
                isZh={false}
                viewMode="grid"
                catalogReady={true}
                characters={[sampleSummary]}
                detailsById={{ [sampleSummary.id]: sampleCharacter }}
                targetCharacterIds={[]}
                effectiveCols={2}
                userProfile={{ name: 'Operator', avatar: 'default' }}
                replyActions={{
                  replies,
                  isZh: false,
                  connected: true,
                  providerReady: true,
                  onExpand: () => {},
                  onImageClick: () => {},
                  onFork: () => {},
                  onRetry: () => {},
                  onCopy: () => {},
                  onOpenOriginal: () => {},
                }}
                pendingFor={() => undefined}
                onCopyReply={async () => {}}
                onStartCreate={() => {}}
                onStartImportModal={() => {}}
                onToggleGridSelect={(id, checked) => window.__events.quickPicks.push({ id, checked })}
                onSelectTopSix={() => {}}
              />
            </section>

            <section id="cap-bar-smoke" style={{ position: 'relative' }}>
              <WebAiCapabilityBar
                character={sampleCharacter}
                isZh={false}
                connected={true}
                nativeEngine={true}
                axSelected={false}
                busy={false}
                pendingToolId={null}
                switchingModel={false}
                switchingEffort={false}
                optionsOpen={optionsOpen}
                optionsLoading={false}
                liveOptions={liveOptions}
                onToggleOptions={(open) => setOptionsOpen((prev) => (typeof open === 'boolean' ? open : !prev))}
                onRefreshOptions={() => {}}
                onSelectModel={(m) => window.__events.models.push(m)}
                onSelectEffort={(e) => window.__events.efforts.push(e)}
                onSelectMode={(m) => window.__events.modes.push(m)}
                onToggleTool={(t) => window.__events.tools.push(t)}
                onReconnect={() => {}}
                reconnecting={false}
                onOpenSetup={() => {}}
              />
            </section>

            <section id="effort-popover-smoke" style={{ position: 'relative' }}>
              <CapSelectorsMod.WebAiEffortPopover
                isZh={false}
                canConnect={true}
                requiresSignIn={false}
                controlsRequireAuth={false}
                nativeEngine={true}
                optionsLoading={false}
                busy={false}
                switchingModel={false}
                switchingEffort={false}
                pendingToolId={null}
                effortMenuOpen={true}
                effortState="open"
                efforts={liveOptions.efforts}
                currentEffortName="Medium"
                effortTrigger={triggerRef}
                onClose={() => {}}
                onRefreshOptions={() => {}}
                onSelectEffort={(e) => window.__events.efforts.push(e)}
              />
            </section>

            <section id="grok-popover-smoke" style={{ position: 'relative' }}>
              <CapSelectorsMod.WebAiGrokModePopover
                isZh={false}
                canConnect={true}
                controlsRequireAuth={false}
                busy={false}
                switchingModel={false}
                switchingEffort={false}
                grokMode="auto"
                grokDeeperOpen={true}
                grokDeeperState="open"
                grokDeeperTrigger={triggerRef}
                onClose={() => {}}
                onSelectEffort={(e) => window.__events.efforts.push(e)}
              />
            </section>

            <section id="mode-switches-smoke">
              <CapSelectorsMod.WebAiGeminiModeSwitch
                isZh={false}
                isGeminiTaskMode={false}
                disabled={false}
                onSelectMode={(m) => window.__events.modes.push('gemini:' + m)}
              />
              <CapSelectorsMod.WebAiGrokSurfaceSwitch
                isZh={false}
                isGrokBuilderMode={false}
                disabled={false}
                onSelectMode={(m) => window.__events.modes.push('grok:' + m)}
              />
            </section>
          </div>
        )
      }

      createRoot(document.getElementById('root')).render(<SmokeHarness />)
    `

    await build({
      stdin: { contents: harnessSource, resolveDir: renderer, loader: 'tsx' },
      bundle: true,
      outfile: path.join(temp, 'smoke.js'),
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
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await page.route('https://seat-r3-15.test/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html data-theme="white"><body><div id="root"></div></body></html>',
      }),
    )
    await page.goto('https://seat-r3-15.test/')
    await page.evaluate(() => {
      window.agents = {
        mode: 'desktop',
        platform: 'macos',
        filePath: () => '',
        rendererReady: () => {},
        openExternal: async () => {},
        onUiRequest: () => () => {},
        answerUi: () => {},
        onEvent: () => () => {},
        call: async () => ({}),
      }
    })

    if (fs.existsSync(path.join(temp, 'smoke.css'))) {
      await page.addStyleTag({ content: fs.readFileSync(path.join(temp, 'smoke.css'), 'utf8') })
    }
    await page.addScriptTag({ content: fs.readFileSync(path.join(temp, 'smoke.js'), 'utf8') })

    await expect(page.locator('[data-hook-probe="true"]')).toBeVisible()

    const exportsAudit = await page.evaluate(() => window.__exportsAudit)
    assert.deepEqual(exportsAudit.charActions, ['useWebAiCharacterActions'])
    assert.deepEqual(exportsAudit.modelControls, ['WebAiModelControlsBar', 'useWebAiModelControls'])
    assert.deepEqual(exportsAudit.lifecycle, [
      'useWebAiAccountsAndStatusDerivation',
      'useWebAiDialogDismissal',
      'useWebAiNavigationLifecycle',
      'useWebAiRunState',
      'useWebAiTransportAndMutationLifecycle',
    ])
    assert.deepEqual(exportsAudit.toolbar, ['WebAiGridStageBody', 'WebAiToolbar'])
    assert.deepEqual(exportsAudit.dispatch, ['useWebAiDispatch'])
    assert.deepEqual(exportsAudit.capSelectors, [
      'WebAiEffortPopover',
      'WebAiGeminiModeSwitch',
      'WebAiGrokModePopover',
      'WebAiGrokSurfaceSwitch',
      'WebAiModelPopover',
    ])
    assert.equal(exportsAudit.sameGridBody, true)
    assert.equal(exportsAudit.sameEffortPopover, true)
    assert.equal(exportsAudit.sameGrokPopover, true)
    assert.equal(exportsAudit.sameDialogDismissal, true)
    assert.equal(exportsAudit.sameAccountsDeriv, true)
    pass('Named exports & re-export identity verified across all 6 original and 6 extracted modules')

    // Verify 41-key characterActions & 13-key dispatch hook return contracts + slash/outbox mutations
    const hookCheck = await page.evaluate(async () => {
      const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const initialPrompt = window.__hookAudit.currentPrompt
      await window.__hookAudit.execClear()
      await nextFrame()
      const afterClearPrompt = window.__hookAudit.currentPrompt
      window.__hookAudit.enqueueTwo()
      await nextFrame()
      const beforeMove = window.__hookAudit.outboxesRef.current.cc_smoke_1.messages.map((m) => m.prompt)
      window.__hookAudit.moveDownFirst()
      await nextFrame()
      const afterMove = window.__hookAudit.outboxesRef.current.cc_smoke_1.messages.map((m) => m.prompt)
      return {
        characterActionKeys: window.__hookAudit.characterActionKeys,
        dispatchKeys: window.__hookAudit.dispatchKeys,
        bridgePopulated: window.__hookAudit.bridgePopulated,
        initialPrompt,
        afterClearPrompt,
        beforeMove,
        afterMove,
      }
    })
    assert.equal(
      hookCheck.characterActionKeys.length,
      EXPECTED_CHARACTER_ACTION_KEYS.length,
      `useWebAiCharacterActions must return all ${EXPECTED_CHARACTER_ACTION_KEYS.length} keys`,
    )
    assert.deepEqual([...hookCheck.characterActionKeys].sort(), [...EXPECTED_CHARACTER_ACTION_KEYS].sort())
    assert.equal(hookCheck.dispatchKeys.length, 13, 'useWebAiDispatch must return exactly 13 keys')
    assert.deepEqual([...hookCheck.dispatchKeys].sort(), [...EXPECTED_DISPATCH_KEYS].sort())
    assert.equal(hookCheck.bridgePopulated, true)
    assert.equal(hookCheck.initialPrompt, '/clear')
    assert.equal(hookCheck.afterClearPrompt, '')
    assert.deepEqual(hookCheck.beforeMove, ['First queued', 'Second queued'])
    assert.deepEqual(hookCheck.afterMove, ['Second queued', 'First queued'])
    pass('Hook contracts: useWebAiCharacterActions (41 keys) & useWebAiDispatch (13 keys, /clear, outbox reorder) verified')

    // Click model radio, effort radio, Grok mode radio, Gemini/Grok mode switches, Toolbar New Chat, and Grid quick pick
    await page.locator('#cap-bar-smoke [data-model-id="gpt-5-pro"]').click()
    await page.locator('#effort-popover-smoke [data-effort-id="high"]').click()
    await page.locator('#grok-popover-smoke [data-effort-id="deep_search"]').click()
    await page.locator('#mode-switches-smoke [data-chats-mode-toggle="task"]').click()
    await page.locator('#mode-switches-smoke [data-chats-mode-toggle="builder"]').click()
    await page.locator('#toolbar-smoke .chats-new-chat-pill').click()
    await page.locator('#grid-body-smoke [data-grid-quick-pick="cc_smoke_1"]').click()

    const events = await page.evaluate(() => window.__events)
    assert.deepEqual(events.models, ['gpt-5-pro'])
    assert.deepEqual(events.efforts, ['High', 'DeepSearch'])
    assert.deepEqual(events.modes, ['gemini:task', 'grok:builder'])
    assert.deepEqual(events.newChats, ['cc_smoke_1'])
    assert.deepEqual(events.quickPicks, [{ id: 'cc_smoke_1', checked: true }])
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${JSON.stringify(pageErrors)}`)
    pass('Headless Chromium smoke: model/effort/Grok-mode radios, mode switches, toolbar, and grid stage body callbacks verified with 0 page errors')
  } finally {
    await browser?.close()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

verifyLocAndZeroCycles()
await runComponentAndHookSmoke()
console.log('ALL SEAT-R3-15 CHECKS PASSED')
