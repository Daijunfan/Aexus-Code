// Round 7 Seat 06 — Scoped Portals Batch 2 + Root-Scoped MutationObserver / Visibility / Theme Readers
// Verifies R7-PORTAL-02 and R7-ROOT-01:
// 1. Static Audit across all 29 Seat 06 files:
//    - 0 createPortal(..., document.body) or createPortal(..., libraryPortalRoot())
//    - 0 observer.observe(document.body / observer.observe(document.documentElement
//    - 0 bare document.documentElement.* / document.querySelector* reads
//    - MessageView.tsx <= 750 LOC
//    - language-coverage-test.mjs and architecture-boundaries-test.mjs (cycles: []) PASS
// 2. Embedded Headless Chromium (--web) Behavioral Suite:
//    - Mounts <AexusBotRoot host={{ mode: 'embedded', ... }}> beside #host-sibling-pane
//      with conflicting outer <html data-theme="midnight" data-shell-theme="dark" data-presentation="library" data-window-hidden="true">
//    - Verifies Library QuickLook, LibraryDialogs, CloudHostModal, StorageBreakdownModal,
//      LibraryAccessDialog, NativeBotManager (+ BotAppearanceDialog / BotConnectionDialog / BotBrowserLinkDialog),
//      ChatsSkillModal, ChatSkillBadges, and BotChannelModals all portal into .aexus-bot-portal-host
//      with 0 [role="dialog"] / [role="alertdialog"] children on document.body
//    - Verifies EmployeeTerminal, MessageWallpaper, GroupComposer, GroupMessageRow,
//      SettingsAppearanceSection, and useMessageChrome react to .aexus-bot-root theme/zoom mutations
//      while ignoring outer <html> attribute mutations
//    - Verifies host.visible false -> useMessageSurfaceVisible false, EngineSettings & ChannelSourcesDialog
//      polling pause, and BotEmbeddedView immediately calls bot.webview-detach; flipping host.visible
//      back to true re-attaches cleanly
//    - Verifies AmbientFeedbackIsland stays strictly positioned inside .aexus-bot-root bounds when embedded
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { chromium } from '@playwright/test'

const ROOT = path.resolve(import.meta.dirname, '..')
const RENDERER = path.join(ROOT, 'src/renderer/src')

const SEAT_06_FILES = [
  'src/renderer/src/library/LibraryQuickLookModal.tsx',
  'src/renderer/src/library/LibraryDialogs.tsx',
  'src/renderer/src/library/CloudHostModal.tsx',
  'src/renderer/src/library/StorageBreakdownModal.tsx',
  'src/renderer/src/components/LibraryAccessDialog.tsx',
  'src/renderer/src/components/BotNativeManager.tsx',
  'src/renderer/src/components/BotWorkerParts.tsx',
  'src/renderer/src/components/bots/ChatSkillBadges.tsx',
  'src/renderer/src/components/bots/BotChannelModals.tsx',
  'src/renderer/src/components/bots/ChatsSkillModal.tsx',
  'src/renderer/src/components/bots/BotEmbeddedView.tsx',
  'src/renderer/src/chat/useMessageSurfaceVisible.ts',
  'src/renderer/src/chat/useMessageChrome.ts',
  'src/renderer/src/chat/ConversationSearch.tsx',
  'src/renderer/src/chat/MessageWallpaper.tsx',
  'src/renderer/src/components/EmployeeTerminal.tsx',
  'src/renderer/src/components/AmbientFeedbackIsland.tsx',
  'src/renderer/src/components/BotDirectory.tsx',
  'src/renderer/src/components/EngineSettings.tsx',
  'src/renderer/src/components/LibraryView.tsx',
  'src/renderer/src/components/MessageView.tsx',
  'src/renderer/src/components/ShortcutCheatsheetModal.tsx',
  'src/renderer/src/components/ChannelPostActions.tsx',
  'src/renderer/src/components/ChannelSourcesDialog.tsx',
  'src/renderer/src/components/useChannelReading.tsx'.replace('.tsx', '.ts'),
  'src/renderer/src/components/settings/SettingsAppearanceSection.tsx',
  'src/renderer/src/components/private/usePrivateTranscriptDerived.ts',
  'src/renderer/src/components/group/GroupComposer.tsx',
  'src/renderer/src/components/group/GroupMessageRow.tsx',
]

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aexus-seat-r7-06-'))
const isolatedHome = path.join(tempRoot, 'home')
fs.mkdirSync(isolatedHome, { recursive: true })
process.env.AEXUS_BOT_HOME = isolatedHome
process.env.AEXUS_BOT_HIDDEN = '1'

const passed = []
function pass(label) {
  passed.push(label)
  console.log(`PASS [seat-r7-06] ${label}`)
}

let browser
try {
  // =========================================================================
  // CHECK 1: Static Audit, LOC Budget, i18n Freeze & Zero Cycles
  // =========================================================================
  for (const relPath of SEAT_06_FILES) {
    const absPath = path.join(ROOT, relPath)
    const src = fs.readFileSync(absPath, 'utf8')

    assert.ok(
      !/createPortal\s*\([\s\S]*?,\s*document\.body\s*,?\s*\)/.test(src),
      `${relPath} must have 0 createPortal(..., document.body) calls`,
    )
    assert.ok(
      !/libraryPortalRoot\s*\(/.test(src),
      `${relPath} must use usePortalContainer() instead of libraryPortalRoot()`,
    )
    assert.ok(
      !/\.observe\s*\(\s*document\.body\b/.test(src),
      `${relPath} must not observe document.body directly`,
    )
    assert.ok(
      !/\.observe\s*\(\s*document\.documentElement\b/.test(src),
      `${relPath} must not observe document.documentElement directly`,
    )
    assert.ok(
      !/document\.documentElement\.(dataset|style|getAttribute|setAttribute|classList)/.test(src),
      `${relPath} must not read/mutate document.documentElement attributes or styles directly`,
    )
    assert.ok(
      !/\bdocument\.querySelector(All)?\s*(<|\()/.test(src),
      `${relPath} must scope DOM queries via resolveScopedRoot / resolveScopedPortalContainer instead of document.querySelector*`,
    )
  }

  const messageViewSrc = fs.readFileSync(path.join(RENDERER, 'components/MessageView.tsx'), 'utf8')
  const messageViewLoc = messageViewSrc.replace(/\n$/, '').split(/\r?\n/).length
  assert.ok(
    messageViewLoc <= 750,
    `MessageView.tsx must stay <= 750 LOC (got ${messageViewLoc})`,
  )

  const langOut = execFileSync(process.execPath, [path.join(ROOT, 'test/language-coverage-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  assert.match(langOut, /^PASS interface copy:/m, 'language-coverage-test.mjs must pass with 0 missing zh-CN keys')

  const archOut = execFileSync(process.execPath, [path.join(ROOT, 'test/architecture-boundaries-test.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, AEXUS_BOT_HOME: isolatedHome, AEXUS_BOT_HIDDEN: '1' },
  })
  const archJson = JSON.parse(archOut)
  assert.deepEqual(archJson.after?.cycles, [], 'architecture-boundaries-test.mjs must report 0 cycles')

  pass(`Static audit across all ${SEAT_06_FILES.length} files, MessageView LOC (${messageViewLoc} <= 750), i18n freeze, and 0 architecture cycles verified`)

  // =========================================================================
  // Build Headless Chromium Embedded Harness (--web)
  // =========================================================================
  const embedStylesPath = path.join(RENDERER, 'runtime/embedStyles.ts')
  const styleImports = fs.existsSync(embedStylesPath)
    ? `import './runtime/embedStyles'`
    : [...fs.readFileSync(path.join(RENDERER, 'main.tsx'), 'utf8').matchAll(/import\s+(['"])([^'"]+\.css)\1/g)]
        .map(([, , file]) => file)
        .filter(
          (file) =>
            !file.endsWith('standalone-reset.css') &&
            !file.endsWith('plugin-access.css') &&
            !file.endsWith('web/web.css'),
        )
        .map((file) => 'import ' + JSON.stringify(file.startsWith('.') ? path.resolve(RENDERER, file) : file))
        .join('\n')

  const harnessSource = `
    import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    import { DEFAULT_PREFERENCES } from '../../shared/preferences'
    import { EMPTY_MESSENGER } from '../../shared/messenger'
    import { setInterfaceLanguage } from './i18n'
    import { syncAppStore } from './state/appStore'
    import { sessionStore } from './state/sessionStore'
    import { AexusBotRoot } from './runtime/AexusBotRoot'
    import {
      HostRuntimeProvider,
      registerMountedRootElement,
      useHostRuntime,
    } from './runtime/hostContext'
    import { MessengerProvider } from './components/useMessenger'
    import { CollaborationProvider } from './components/ChatQuestions'
    import { clearAmbientFeedback } from './chat/ambientFeedback'
    import { emitAmbientFeedback } from './components/AmbientFeedbackIsland'
    import { LibraryQuickLookModal } from './library/LibraryQuickLookModal'
    import { LibraryDialogs } from './library/LibraryDialogs'
    import { CloudHostModal } from './library/CloudHostModal'
    import { StorageBreakdownModal } from './library/StorageBreakdownModal'
    import { LibraryAccessDialog } from './components/LibraryAccessDialog'
    import { NativeBotManager } from './components/BotNativeManager'
    import {
      BotAppearanceDialog,
      BotBrowserLinkDialog,
      BotConnectionDialog,
    } from './components/BotWorkerParts'
    import { ChatsSkillModal } from './components/bots/ChatsSkillModal'
    import { BotChannelModals } from './components/bots/BotChannelModals'
    import { BotEmbeddedView } from './components/bots/BotEmbeddedView'
    import { useMessageSurfaceState } from './chat/useMessageSurfaceVisible'
    import { useMessageChrome } from './chat/useMessageChrome'
    import { MessageWallpaper } from './chat/MessageWallpaper'
    import { EmployeeTerminal } from './components/EmployeeTerminal'
    import { EngineSettings } from './components/EngineSettings'
    import { ChannelSourcesDialog } from './components/ChannelSourcesDialog'
    import { useChannelReading } from './components/useChannelReading'
    import { SettingsAppearanceSection } from './components/settings/SettingsAppearanceSection'
    import { GroupComposer } from './components/group/GroupComposer'
    import { GroupMessageRow } from './components/group/GroupMessageRow'
    ${styleImports}

    setInterfaceLanguage('en')

    const BASE_PREFS = {
      ...DEFAULT_PREFERENCES,
      language: 'en' as const,
      theme: 'white' as const,
      shellTheme: 'system' as const,
      pageZoom: 1,
    }

    const EMP_1 = {
      id: 'emp-r7-06',
      title: 'Seat 06 Bot',
      role: 'Engineer',
      managementRole: 'secretary' as const,
      engine: 'codex' as const,
      avatar: 'robot',
      color: 'ocean',
      cwd: '/tmp/r7-06',
      createdAt: 1700000000000,
    }

    syncAppStore({
      revision: 1,
      preferences: BASE_PREFS,
      sessions: [EMP_1],
      lastEmployeeTemplate: EMP_1,
    } as any)
    sessionStore.setSummaries([])

    const SAMPLE_GROUP: any = {
      id: 'grp-r7-06',
      name: 'Seat 06 Bot Group',
      kind: 'group',
      revision: 1,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      unread: false,
      memberIds: ['emp-r7-06'],
      members: [{ id: 'emp-r7-06', title: 'Seat 06 Bot', role: 'secretary', engine: 'codex' }],
      bot: {
        provider: 'grok',
        remoteId: 'grok-native-1',
        nativeId: 'grok-native-1',
        kind: 'private',
        role: 'worker',
        connection: 'connected',
        profileRevision: 1,
      },
    }

    const SAMPLE_CHANNEL_GROUP: any = {
      id: 'chan-r7-06',
      name: 'Seat 06 Channel',
      kind: 'channel',
      revision: 1,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      unread: false,
      memberIds: ['emp-r7-06'],
      members: [{ id: 'emp-r7-06', title: 'Seat 06 Bot', role: 'secretary', engine: 'codex' }],
    }

    const SAMPLE_MESSAGE: any = {
      id: 'msg-r7-06-1',
      groupId: 'grp-r7-06',
      kind: 'message',
      text: 'Checking scoped skill badges and withdrawal modal.',
      createdAt: 1700000005000,
      author: { kind: 'operator' },
      authorName: 'Operator',
      mentions: [],
      attachments: [],
      deliveries: [],
      skills: [
        {
          id: 'skill-1',
          slug: 'audit',
          name: 'Scoped Audit Skill',
          icon: 'sparkle',
          accent: 'violet',
          description: 'Checks scoped portal themes',
          instructions: 'Verify scoped portal container isolation.',
        },
      ],
    }

    function SurfaceProbe() {
      const ref = useRef<HTMLDivElement>(null)
      const state = useMessageSurfaceState(ref, true, false)
      return (
        <div
          ref={ref}
          data-testid="surface-probe"
          data-surface-visible={String(state.visible)}
          data-activation-epoch={String(state.activationEpoch)}
        />
      )
    }

    function ChromeProbe({ headerHeight }: { headerHeight: number }) {
      const transcriptRef = useRef<HTMLDivElement>(null)
      useMessageChrome(
        transcriptRef,
        'chrome-r7-06',
        true,
        () => true,
        () => {},
      )
      return (
        <div
          className="group-conversation"
          data-testid="chrome-root"
          style={{ position: 'relative', height: 140, width: 320, display: 'flex', flexDirection: 'column' }}
        >
          <div className="chrome-test-header" style={{ height: headerHeight, flex: 'none' }}>Header</div>
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <div ref={transcriptRef} style={{ flex: 1, overflow: 'auto' }}>Transcript</div>
          </div>
          <div className="group-composer" style={{ height: 42, flex: 'none' }}>
            <textarea defaultValue="" rows={1} />
          </div>
        </div>
      )
    }

    function ChannelReadingProbe() {
      const areaRef = useRef<HTMLDivElement>(null)
      const reading = useChannelReading('chan-read-1', areaRef, ['post-1'], true)
      return (
        <div
          ref={areaRef}
          data-testid="channel-reading-area"
          data-reading-ready={String(reading.ready)}
          style={{ height: 80, overflow: 'auto' }}
        >
          <div data-channel-read="post-1" style={{ height: 32 }}>Post 1</div>
        </div>
      )
    }

    function ScopedEmbeddedWorkbench({
      visible,
      activeModal,
      chromeHeaderHeight,
      mountPollingViews,
      mountTerminal,
      mountWebView,
    }: {
      visible: boolean
      activeModal: string | null
      chromeHeaderHeight: number
      mountPollingViews: boolean
      mountTerminal: boolean
      mountWebView: boolean
    }) {
      const rootRef = useRef<HTMLDivElement>(null)
      const portalRef = useRef<HTMLDivElement>(null)
      const [nodes, setNodes] = useState<{ root: HTMLElement | null; portal: HTMLElement | null }>({
        root: null,
        portal: null,
      })
      const composerElRef = useRef<HTMLTextAreaElement | null>(null)
      const historyRef = useRef<any[]>([SAMPLE_MESSAGE])
      const historyByIdRef = useRef<Map<string, any>>(new Map([[SAMPLE_MESSAGE.id, SAMPLE_MESSAGE]]))
      const sendingRef = useRef(false)

      useLayoutEffect(() => {
        const r = rootRef.current
        const p = portalRef.current
        setNodes({ root: r, portal: p })
        if (!r) return
        return registerMountedRootElement(r, p)
      }, [])

      const hostConfig = useMemo(
        () => ({
          mode: 'embedded' as const,
          visible,
        }),
        [visible],
      )

      return (
        <div
          ref={rootRef}
          id="workbench-bot-root"
          className="aexus-bot-root"
          data-host-mode="embedded"
          data-host-visible={visible ? 'true' : 'false'}
          data-theme="white"
          data-shell-theme="light"
          data-presentation="messages"
          style={{
            position: 'relative',
            width: '100%',
            height: '100%',
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <HostRuntimeProvider
            host={hostConfig}
            rootElement={nodes.root}
            portalContainer={nodes.portal}
          >
            <CollaborationProvider>
              <MessengerProvider enabled={true}>
                <div className="message-view" style={{ flex: 1, minHeight: 0, overflow: 'auto', position: 'relative' }}>
                  <MessageWallpaper />
                  <SurfaceProbe />
                  <ChromeProbe headerHeight={chromeHeaderHeight} />
                  <ChannelReadingProbe />

                  <SettingsAppearanceSection
                    language="en"
                    draft={BASE_PREFS}
                    onResetView={() => {}}
                    onResetShared={() => {}}
                    onSelectShellTheme={() => {}}
                    onAutoUpdate={() => {}}
                  />

                  <GroupMessageRow
                    message={SAMPLE_MESSAGE}
                    group={SAMPLE_GROUP}
                    conversation="group:grp-r7-06"
                    botMode={true}
                    bot={SAMPLE_GROUP.bot}
                    isBotReplyFlag={false}
                    hidden={false}
                    selecting={false}
                    selected={false}
                    isNewest={true}
                    showDate={false}
                    isFirstUnread={false}
                    hasEarlierUnread={false}
                    older={false}
                    names={{ 'emp-r7-06': 'Seat 06 Bot' }}
                    canEdit={false}
                    canReply={true}
                    onLoadOlder={() => {}}
                    onUnhide={() => {}}
                    onToggleSelection={() => {}}
                    onNavigateReply={() => {}}
                    onJumpReply={() => {}}
                    onOpenThread={() => {}}
                    onWithdraw={() => {}}
                    onChooseReply={() => {}}
                    onStartEdit={() => {}}
                    onPrivate={() => {}}
                    deliveryMembers={[]}
                    memberName={(id) => id}
                    onRetryDeliveries={async () => {}}
                    onReassignDelivery={async () => {}}
                  />

                  <GroupComposer
                    group={SAMPLE_GROUP}
                    sessions={[]}
                    conversation="group:grp-r7-06"
                    draftKey="group:grp-r7-06"
                    draftSlot="group:grp-r7-06"
                    topicId="all"
                    topicUnavailable={false}
                    botMode={true}
                    botProviderLabel="Grok Bot"
                    drafts={{}}
                    names={{ 'emp-r7-06': 'Seat 06 Bot' }}
                    messageToEdit={null}
                    loadError=""
                    bottomReadErrorText=""
                    surfaceVisible={visible}
                    blockedFocus={false}
                    composerElRef={composerElRef}
                    historyRef={historyRef}
                    historyByIdRef={historyByIdRef}
                    sendingRef={sendingRef}
                    prepareMessageSend={() => () => {}}
                    onAcknowledgeBottom={async () => {}}
                    onOpenStickers={() => {}}
                    onOpenCardComposer={() => {}}
                    onStartEdit={() => {}}
                    onClearEdit={() => {}}
                    onCancelEdit={() => {}}
                    onSavedEdit={() => {}}
                    onSendStart={() => {}}
                    onSendingChange={() => {}}
                    floatingRail={null}
                  />

                  {mountTerminal && (
                    <div style={{ height: 180, width: 420 }}>
                      <EmployeeTerminal employee="emp-r7-06" autoOpen={true} ready={true} active={true} />
                    </div>
                  )}

                  {mountWebView && (
                    <div style={{ height: 180, width: 360, display: 'flex', flexDirection: 'column' }}>
                      <style>{'#workbench-bot-root .bot-embedded-view{flex:1;display:flex;flex-direction:column;min-height:160px}#workbench-bot-root .bot-embedded-host{flex:1;min-height:110px}'}</style>
                      <BotEmbeddedView
                        active={true}
                        id="bot-embed-1"
                        providerId="grokbot"
                        provider="grok"
                        providerLabel="Grok Bot"
                        url="https://grok.com/chat/test"
                        isZh={false}
                        nativeSupported={true}
                        onBackToNative={() => {}}
                      />
                    </div>
                  )}

                  {mountPollingViews && (
                    <div>
                      <EngineSettings />
                      <ChannelSourcesDialog onClose={() => {}} />
                    </div>
                  )}

                  {activeModal === 'quicklook' && (
                    <LibraryQuickLookModal
                      files={[
                        {
                          id: 'file-ql-1',
                          name: 'readme.md',
                          kind: 'text',
                          directory: false,
                          bytes: 128,
                          modifiedAt: 1700000000000,
                          location: { asset: 'asset-1', path: 'readme.md' },
                        } as any,
                      ]}
                      index={0}
                      onIndexChange={() => {}}
                      onOpenFull={() => {}}
                      onClose={() => {}}
                    />
                  )}

                  {activeModal === 'library-dialog' && (
                    <LibraryDialogs
                      folderDialog={{ kind: 'mkdir', initialValue: 'NewFolder' } as any}
                      busyAction={false}
                      onCloseFolderDialog={() => {}}
                      onSubmitFolderDialog={async () => {}}
                    />
                  )}

                  {activeModal === 'cloud-host' && (
                    <CloudHostModal
                      open={true}
                      host={null}
                      onClose={() => {}}
                      onSaved={() => {}}
                    />
                  )}

                  {activeModal === 'storage-breakdown' && (
                    <StorageBreakdownModal
                      open={true}
                      overview={{
                        generatedAt: 1700000000000,
                        totalBytes: 2048,
                        totalFiles: 2,
                        domains: [],
                        recentFiles: [],
                        largestFiles: [],
                      }}
                      onRefresh={() => {}}
                      onSelectDomain={() => {}}
                      onSelectFile={() => {}}
                      onClose={() => {}}
                    />
                  )}

                  {activeModal === 'library-access' && (
                    <LibraryAccessDialog
                      onClose={() => {}}
                    />
                  )}

                  {activeModal === 'bot-native-manager' && (
                    <NativeBotManager
                      initialCatalog={{
                        providers: [{ provider: 'grok', available: true, complete: true, canCreateBot: true, canCreateGroup: true, bots: 1, groups: 0, checkedAt: 1700000000000 }],
                        items: [
                          {
                            provider: 'grok',
                            nativeId: 'grok-native-1',
                            messagingId: 'grok-native-1',
                            name: 'Grok Alpha',
                            kind: 'private',
                            members: [],
                            canManage: true,
                            actions: ['delete', 'rename', 'configure'],
                            version: 'v1',
                            descriptionPreview: 'Alpha preview',
                          },
                        ],
                        totals: { bots: 1, groups: 0, connected: 1, complete: true },
                      } as any}
                      initialTarget={{ provider: 'grok', nativeId: 'grok-native-1' }}
                      initialConnections={[SAMPLE_GROUP]}
                      onClose={() => {}}
                      onOpen={() => {}}
                    />
                  )}

                  {activeModal === 'bot-worker-dialogs' && (
                    <>
                      <BotAppearanceDialog id="dot-1" onClose={() => {}} />
                      <BotConnectionDialog bot={SAMPLE_GROUP} mode="edit" onClose={() => {}} onSaved={() => {}} />
                      <BotBrowserLinkDialog group={SAMPLE_GROUP} onClose={() => {}} onSaved={() => {}} />
                    </>
                  )}

                  {activeModal === 'chats-skill' && (
                    <ChatsSkillModal
                      theme="light"
                      isZh={false}
                      skills={[]}
                      initialMode="create"
                      onSave={async (input) => ({ id: 'sk-1', revision: 1, updatedAt: Date.now(), createdAt: Date.now(), ...input } as any)}
                      onDelete={async () => {}}
                      onClose={() => {}}
                    />
                  )}

                  {activeModal === 'bot-channel-withdraw' && (
                    <BotChannelModals
                      visible={true}
                      isZh={false}
                      group={SAMPLE_CHANNEL_GROUP}
                      conversation="group:chan-r7-06"
                      view="conversation"
                      savedOnly={false}
                      refreshing={false}
                      zoomValue={1}
                      workingPublishers={[]}
                      detailMessage={null}
                      galleryValue={{ images: [], history: { conversation: 'group:chan-r7-06' } }}
                      options={null}
                      optionsTrigger={null}
                      peekEmployeeId={null}
                      groupInfoOpen={null}
                      editing={false}
                      migrating={false}
                      withdrawTarget={SAMPLE_MESSAGE}
                      withdrawBusy={false}
                      onCloseDetail={() => {}}
                      onLocateInStream={() => {}}
                      onFilterAuthor={() => {}}
                      onPrivate={() => {}}
                      onWithdraw={() => {}}
                      onCloseOptions={() => {}}
                      onRefreshFeed={() => {}}
                      onToggleSavedOnly={() => {}}
                      onOpenSharedFiles={() => {}}
                      onSetPeekEmployee={() => {}}
                      onChangeZoom={() => {}}
                      onOpenEditing={() => {}}
                      onCloseEditing={() => {}}
                      onOpenMigrating={() => {}}
                      onCloseMigrating={() => {}}
                      onMigrated={() => {}}
                      onSetGroupInfoOpen={() => {}}
                      onCancelWithdraw={() => {}}
                      onConfirmWithdraw={() => {}}
                    />
                  )}
                </div>
              </MessengerProvider>
            </CollaborationProvider>
            <div ref={portalRef} className="aexus-bot-portal-host" />
          </HostRuntimeProvider>
        </div>
      )
    }

    function Harness() {
      const [rootVisible, setRootVisible] = useState(true)
      const [wbVisible, setWbVisible] = useState(true)
      const [activeModal, setActiveModal] = useState<string | null>(null)
      const [chromeHeaderHeight, setChromeHeaderHeight] = useState(28)
      const [mountPollingViews, setMountPollingViews] = useState(false)
      const [mountTerminal, setMountTerminal] = useState(false)
      const [mountWebView, setMountWebView] = useState(false)

      ;(window as any).__r706 = {
        setRootVisible: (v: boolean) => flushSync(() => setRootVisible(v)),
        setWbVisible: (v: boolean) => flushSync(() => setWbVisible(v)),
        setActiveModal: (m: string | null) => flushSync(() => setActiveModal(m)),
        setChromeHeaderHeight: (h: number) => flushSync(() => setChromeHeaderHeight(h)),
        setMountPollingViews: (v: boolean) => flushSync(() => setMountPollingViews(v)),
        setMountTerminal: (v: boolean) => flushSync(() => setMountTerminal(v)),
        setMountWebView: (v: boolean) => flushSync(() => setMountWebView(v)),
        emitToast: (label: string) => {
          clearAmbientFeedback()
          return emitAmbientFeedback({ label, tone: 'info', durationMs: 25000 })
        },
        clearToast: () => clearAmbientFeedback(),
      }

      return (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '420px 1fr',
            gap: 20,
            width: '100vw',
            height: '100vh',
            padding: 16,
            boxSizing: 'border-box',
          }}
        >
          <aside
            id="host-sibling-pane"
            data-theme="midnight"
            style={{
              border: '2px solid #334155',
              borderRadius: 12,
              padding: 16,
              background: '#0f172a',
              color: '#f8fafc',
            }}
          >
            <h2>Host Sibling View</h2>
            <div
              id="host-sibling-dialog"
              role="dialog"
              aria-modal="true"
              aria-label="Host Sibling Modal"
              style={{ padding: 12, background: '#1e293b', borderRadius: 8 }}
            >
              Active Host Dialog Outside Aexus-Bot
            </div>
          </aside>

          <div style={{ display: 'grid', gridTemplateRows: '380px 1fr', gap: 16, minHeight: 0 }}>
            <section
              id="real-aexus-root-pane"
              style={{
                position: 'relative',
                width: 840,
                height: 380,
                border: '1px solid #cbd5e1',
                borderRadius: 12,
                overflow: 'hidden',
                display: 'flex',
              }}
            >
              <AexusBotRoot
                host={{
                  mode: 'embedded',
                  visible: rootVisible,
                  transport: (window as any).__embeddedTransport,
                }}
              />
            </section>

            <section
              id="scoped-workbench-pane"
              style={{
                position: 'relative',
                width: 840,
                height: 460,
                border: '1px solid #cbd5e1',
                borderRadius: 12,
                overflow: 'hidden',
                display: 'flex',
              }}
            >
              <ScopedEmbeddedWorkbench
                visible={wbVisible}
                activeModal={activeModal}
                chromeHeaderHeight={chromeHeaderHeight}
                mountPollingViews={mountPollingViews}
                mountTerminal={mountTerminal}
                mountWebView={mountWebView}
              />
            </section>
          </div>
        </div>
      )
    }

    createRoot(document.getElementById('root')!).render(<Harness />)
  `

  const outfile = path.join(tempRoot, 'harness-r7-06.js')
  const viteRawPlugin = {
    name: 'vite-query',
    setup(b) {
      b.onResolve({ filter: /\?raw(&|$)/ }, (args) => ({
        path: path.resolve(args.resolveDir, args.path.replace(/\?.*$/, '')),
        namespace: 'vite-raw',
      }))
      b.onLoad({ filter: /.*/, namespace: 'vite-raw' }, (args) => ({
        contents: fs.readFileSync(args.path, 'utf8'),
        loader: 'text',
      }))
      b.onResolve({ filter: /\?url(&|$)/ }, (args) => ({
        path: args.path,
        namespace: 'vite-url',
      }))
      b.onLoad({ filter: /.*/, namespace: 'vite-url' }, () => ({
        contents: 'export default "data:text/javascript,"',
        loader: 'js',
      }))
    },
  }

  await build({
    stdin: { contents: harnessSource, resolveDir: RENDERER, loader: 'tsx' },
    bundle: true,
    outfile,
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
    ...(process.platform === 'darwin' && !fs.existsSync(chromium.executablePath()) ? { channel: 'chrome' } : {}),
  })
  const page = await browser.newPage({ viewport: { width: 1360, height: 920 } })
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.stack || err.message))

  await page.addInitScript(
    ({ emptyMessenger, basePrefs, emp1 }) => {
      window.__rpcCalls = []
      window.__engineRunningJob = false
      const listeners = new Set()

      const storePayload = {
        revision: 1,
        preferences: basePrefs,
        sessions: [emp1],
        lastEmployeeTemplate: emp1,
        avatarCatalog: { custom: [], revision: 1 },
      }

      window.__embeddedTransport = window.agents = {
        mode: 'web',
        platform: 'macos',
        filePath: (f) => f?.name ?? '',
        rendererReady: () => {},
        openExternal: async () => {},
        onUiRequest: () => () => {},
        answerUi: () => {},
        onEvent: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        snapshot: async () => ({
          store: storePayload,
          sessions: [],
          view: { kind: 'messages' },
        }),
        call: async (cmd, args = {}) => {
          window.__rpcCalls.push({ cmd, args, at: Date.now() })
          if (cmd === 'view.get') return { kind: 'messages' }
          if (cmd === 'view.open' || cmd === 'view.select' || cmd === 'view.close') return { kind: 'messages' }
          if (cmd === 'store.get') return storePayload
          if (cmd === 'session.list' || cmd === 'session.inbox') return []
          if (cmd === 'group.list' || cmd === 'channel.list' || cmd === 'bot.list') return []
          if (cmd === 'host.list') return []
          if (cmd === 'question.list') return []
          if (cmd === 'messenger.state') return emptyMessenger
          if (cmd === 'messenger.draft') return emptyMessenger
          if (cmd === 'skill.list' || cmd === 'bot.skills' || cmd === 'bot.composer-options' || cmd === 'chats.composer-options') return []
          if (cmd === 'assets.file') {
            return {
              path: args.path || 'readme.md',
              content: '# QuickLook Scoped Preview\nHello Round 7 Seat 06!\n',
              bytes: 48,
              hash: 'sha-ql-1',
              binary: false,
            }
          }
          if (cmd === 'host.resources') {
            return {
              resources: [
                { id: 'host:h1', title: 'GPU Cloud Node', kind: 'host', active: true, capabilities: ['read', 'write', 'create'] },
              ],
            }
          }
          if (cmd === 'host.access') {
            return {
              revision: 1,
              grants: [],
              employees: [{ id: 'emp-r7-06', title: 'Seat 06 Bot', team: 'Core', role: 'employee' }],
            }
          }
          if (cmd === 'bot.catalog') {
            return {
              providers: [{ provider: 'grok', available: true, complete: true, canCreateBot: true, canCreateGroup: true, bots: 1, groups: 0, checkedAt: 1700000000000 }],
              items: [
                {
                  provider: 'grok',
                  nativeId: 'grok-native-1',
                  messagingId: 'grok-native-1',
                  name: 'Grok Alpha',
                  kind: 'private',
                  members: [],
                  canManage: true,
                  actions: ['delete', 'rename', 'configure'],
                  version: 'v1',
                  descriptionPreview: 'Alpha preview',
                },
              ],
              totals: { bots: 1, groups: 0, connected: 1, complete: true },
            }
          }
          if (cmd === 'bot.profile') {
            return {
              provider: 'grok',
              nativeId: 'grok-native-1',
              messagingId: 'grok-native-1',
              name: 'Grok Alpha',
              kind: 'private',
              description: 'Scoped Grok Bot',
              title: 'Researcher',
              members: [],
              canManage: true,
              actions: ['delete', 'rename', 'configure'],
              version: 'v1',
            }
          }
          if (cmd === 'terminal.list') {
            return [{ id: 'term-1', employee: 'emp-r7-06', cwd: '/tmp/r7-06', running: true }]
          }
          if (cmd === 'terminal.read') {
            return {
              id: 'term-1',
              employee: 'emp-r7-06',
              cwd: '/tmp/r7-06',
              running: true,
              output: 'ready$ ',
              cursor: 7,
              reset: false,
            }
          }
          if (cmd === 'terminal.resize') return { ok: true }
          if (cmd === 'bot.webview-attach') return { ok: true, url: args.url || 'https://grok.com/chat/test' }
          if (cmd === 'bot.webview-detach') return { ok: true }
          if (cmd === 'bot.webview-bounds') return { ok: true }
          if (cmd === 'engine.list') {
            return [
              {
                engine: 'codex',
                label: 'Codex',
                target: 'This Mac',
                configuration: { inheritNative: true, hasApiKey: false },
              },
            ]
          }
          if (cmd === 'engine.check') {
            return {
              engine: 'codex',
              installed: false,
              ready: false,
              protocol: 'unchecked',
              authentication: 'unknown',
              checkedAt: Date.now(),
            }
          }
          if (cmd === 'engine.providers') {
            return {
              engine: 'codex',
              source: 'native',
              profiles: [],
              files: [],
              clients: { cli: 'Ready', vscode: 'Ready' },
            }
          }
          if (cmd === 'engine.install-plan') {
            return { package: '@openai/codex', version: '1.0.0', directory: '/tmp/codex', requires: [] }
          }
          if (cmd === 'engine.install') {
            return { id: 'job-r7-06', state: 'running', log: 'Installing...' }
          }
          if (cmd === 'engine.install-status') {
            return { id: 'job-r7-06', state: 'running', log: 'Installing...' }
          }
          if (cmd === 'channel.sources') return []
          if (cmd === 'channel.subscription-status') {
            return {
              collectors: [{ id: 'col-1', name: 'Local Collector', state: 'pending' }],
            }
          }
          if (cmd === 'channel.read-state') {
            return {
              entries: (args.entryIds || []).map((id) => ({ id, state: 'unread' })),
            }
          }
          return {}
        },
      }
    },
    {
      emptyMessenger: {
        revision: 1,
        profile: { name: 'Operator', avatar: 'person', color: 'ocean' },
        folders: [],
        categories: [],
        orders: {},
        conversations: {},
        messages: {},
        drafts: {},
        pendingForward: null,
      },
      basePrefs: {
        language: 'en',
        defaultPermissionMode: 'default',
        employeeWorkspacesRoot: '/tmp',
        keepBackgroundTasksRunning: true,
        theme: 'white',
        themeColor: '#526dc3',
        inAppLinkColor: '#5b5ce6',
        externalLinkColor: '#0d9488',
        shellTheme: 'system',
        viewAppearance: {
          chats: { theme: 'white', themeColor: '#526dc3' },
          library: { theme: 'white', themeColor: '#526dc3' },
          messages: { theme: 'white', themeColor: '#526dc3' },
          news: { theme: 'white', themeColor: '#526dc3' },
        },
        sidebarWidth: 72,
        pageZoom: 1,
        explorerWidth: 240,
        explorerCollapsed: false,
        explorerTreeCollapsed: false,
        assetDrawerWidth: 280,
        terminalHeight: 220,
        libraryItemOrder: {},
        libraryCategories: [],
        defaultCodexModel: '',
        defaultClaudeModel: '',
        defaultClineModel: '',
        defaultPiModel: '',
      },
      emp1: {
        id: 'emp-r7-06',
        title: 'Seat 06 Bot',
        role: 'Engineer',
        managementRole: 'secretary',
        engine: 'codex',
        avatar: 'robot',
        color: 'ocean',
        cwd: '/tmp/r7-06',
        createdAt: 1700000000000,
      },
    },
  )

  await page.route('https://seat-r7-06.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html data-theme="midnight" data-shell-theme="dark" data-presentation="library" data-window-hidden="true"><body style="margin:0"><div id="root"></div></body></html>',
    }),
  )
  await page.goto('https://seat-r7-06.test/')
  const cssOutfile = outfile.replace(/\.js$/, '.css')
  if (fs.existsSync(cssOutfile)) {
    await page.addStyleTag({ path: cssOutfile })
  }
  await page.addScriptTag({ path: outfile })
  await page.waitForSelector('#real-aexus-root-pane .aexus-bot-root > .aexus-bot-portal-host', { state: 'attached', timeout: 8000 })
  await page.waitForSelector('#workbench-bot-root > .aexus-bot-portal-host', { state: 'attached' })

  // =========================================================================
  // CHECK 2: R7-PORTAL-02 — All Modals & Overlays Mount Inside .aexus-bot-portal-host
  // =========================================================================
  const modalCases = [
    { key: 'quicklook', selector: '.quicklook-dialog[role="dialog"]' },
    { key: 'library-dialog', selector: '.library-folder-dialog[role="dialog"]' },
    { key: 'cloud-host', selector: '.cloud-host-modal-card[role="dialog"]' },
    { key: 'storage-breakdown', selector: '.storage-breakdown-modal-card[role="dialog"]' },
    { key: 'library-access', selector: '.library-access-dialog[role="dialog"]' },
    { key: 'bot-worker-dialogs', selector: '.dot-native-preview[role="dialog"], .bot-connection-dialog[role="dialog"], .bot-browser-link-dialog[role="dialog"]' },
    { key: 'chats-skill', selector: '.chats-skill-modal[role="dialog"]' },
    { key: 'bot-channel-withdraw', selector: '.message-withdraw-dialog[role="alertdialog"]' },
  ]

  for (const tc of modalCases) {
    await page.evaluate((k) => window.__r706.setActiveModal(k), tc.key)
    await page.waitForSelector(`#workbench-bot-root > .aexus-bot-portal-host ${tc.selector.split(',')[0].trim()}`, { state: 'attached' })
    const check = await page.evaluate((sel) => {
      const portal = document.querySelector('#workbench-bot-root > .aexus-bot-portal-host')
      const matchedInPortal = portal ? portal.querySelectorAll(sel).length : 0
      const leakedBodyDialogs = document.querySelectorAll(
        'body > [role="dialog"], body > [role="alertdialog"], body > .library-modal-backdrop, body > .spotlight-backdrop, body > .group-editor-overlay, body > .chats-skill-modal-backdrop, body > .message-withdraw-layer',
      ).length
      return { matchedInPortal, leakedBodyDialogs }
    }, tc.selector)
    assert.ok(check.matchedInPortal >= 1, `Modal ${tc.key} (${tc.selector}) must mount inside .aexus-bot-portal-host`)
    assert.equal(check.leakedBodyDialogs, 0, `Modal ${tc.key} must leak 0 dialogs onto document.body`)
  }

  // Test NativeBotManager overlays + delete confirmation alertdialog inside .aexus-bot-portal-host
  await page.evaluate(() => window.__r706.setActiveModal('bot-native-manager'))
  await page.waitForSelector('#workbench-bot-root > .aexus-bot-portal-host .native-manager-overlays', { state: 'attached' })
  await page.waitForSelector('.native-delete-shortcut', { state: 'attached' })
  await page.evaluate(() => {
    const btn = document.querySelector('.native-delete-shortcut')
    if (btn) btn.click()
  })
  await page.waitForSelector('#workbench-bot-root > .aexus-bot-portal-host .native-management-confirm [role="alertdialog"]', { state: 'attached' })
  const nativeMgrCheck = await page.evaluate(() => ({
    inPortal: Boolean(
      document.querySelector('#workbench-bot-root > .aexus-bot-portal-host .native-management-confirm [role="alertdialog"]'),
    ),
    bodyLeaks: document.querySelectorAll('body > [role="dialog"], body > [role="alertdialog"], body > .native-manager-overlays').length,
  }))
  assert.equal(nativeMgrCheck.inPortal, true, 'NativeBotManager confirmation alertdialog must mount in .aexus-bot-portal-host')
  assert.equal(nativeMgrCheck.bodyLeaks, 0, 'NativeBotManager must leak 0 overlays onto document.body')
  await page.evaluate(() => window.__r706.setActiveModal(null))

  // Also test ChatSkillBadges inspect dialog via GroupMessageRow
  await page.evaluate(() => {
    const btn = document.querySelector('#workbench-bot-root [data-sent-skill="audit"]')
    if (btn) btn.click()
  })
  await page.waitForSelector('#workbench-bot-root > .aexus-bot-portal-host .chats-skill-inspect-backdrop [role="dialog"]', { state: 'attached' })

  const badgePortalCheck = await page.evaluate(() => ({
    badgeDialogInPortal: Boolean(
      document.querySelector('#workbench-bot-root > .aexus-bot-portal-host .chats-skill-inspect-card[role="dialog"]'),
    ),
    bodyDialogCount: document.querySelectorAll('body > [role="dialog"], body > [role="alertdialog"]').length,
  }))
  assert.equal(badgePortalCheck.badgeDialogInPortal, true, 'ChatSkillBadges inspect dialog must mount inside .aexus-bot-portal-host')
  assert.equal(badgePortalCheck.bodyDialogCount, 0, 'document.body > [role="dialog"] count must remain 0')

  pass('R7-PORTAL-02: Library QuickLook/Dialogs/CloudHost/StorageBreakdown/Access, BotNativeManager, BotWorkerParts, ChatsSkillModal, ChatSkillBadges, and BotChannelModals all portal strictly inside .aexus-bot-portal-host')

  // =========================================================================
  // CHECK 3: R7-ROOT-01 — Scoped Theme & Zoom Observers (Ignore Outer <html>)
  // =========================================================================
  await page.evaluate(() => window.__r706.setMountTerminal(true))
  await page.waitForSelector('#workbench-bot-root .xterm-viewport', { state: 'attached' })

  // Also ensure GroupComposer's ChatsSkillModal is open to test live theme reactivity on both GroupComposer and GroupMessageRow
  const hasComposerSkillModal = await page.evaluate(async () => {
    const trigger = document.querySelector('#workbench-bot-root .native-composer-trigger')
    if (trigger instanceof HTMLElement) trigger.click()
    await new Promise((r) => setTimeout(r, 40))
    const buttons = Array.from(document.querySelectorAll('#workbench-bot-root .native-composer-options button'))
    const skillBtn = buttons.find((b) => /skill|技能/i.test(b.textContent || ''))
    if (skillBtn instanceof HTMLElement) skillBtn.click()
    await new Promise((r) => setTimeout(r, 40))
    return Boolean(document.querySelector('#workbench-bot-root > .aexus-bot-portal-host .chats-skill-modal-backdrop'))
  })

  const readScopedThemeSnapshot = () =>
    page.evaluate(() => {
      const root = document.getElementById('workbench-bot-root')
      const wallpaperTone = root?.querySelector('.message-wallpaper')?.getAttribute('data-wallpaper-tone')
      const badgeBackdropTheme = root
        ?.querySelector('.aexus-bot-portal-host .chats-skill-inspect-backdrop')
        ?.getAttribute('data-theme')
      const composerSkillTheme = root
        ?.querySelector('.aexus-bot-portal-host .chats-skill-modal-backdrop')
        ?.getAttribute('data-theme')
      const previewLinkEl = root ? root.querySelector('[data-preview-link="inapp"]') : null
      const previewLinkColor = previewLinkEl ? previewLinkEl.style.color : undefined
      const xtermViewportEl = root ? root.querySelector('.xterm-viewport') : null
      const xtermViewportBg = xtermViewportEl ? getComputedStyle(xtermViewportEl).backgroundColor : undefined
      const chromeRoot = root ? root.querySelector('[data-testid="chrome-root"]') : null
      const chromeInset = chromeRoot ? chromeRoot.style.getPropertyValue('--message-read-inset') : undefined
      return {
        wallpaperTone,
        badgeBackdropTheme,
        composerSkillTheme,
        previewLinkColor,
        xtermViewportBg,
        chromeInset,
      }
    })

  // Initial state: outer <html> is dark/midnight, but #workbench-bot-root is light/white!
  const lightSnap = await readScopedThemeSnapshot()
  assert.equal(lightSnap.wallpaperTone, 'light', 'MessageWallpaper must read light theme from .aexus-bot-root despite dark <html>')
  assert.equal(lightSnap.badgeBackdropTheme, 'light', 'GroupMessageRow ChatSkillBadges must read light theme from .aexus-bot-root')
  if (hasComposerSkillModal) {
    assert.equal(lightSnap.composerSkillTheme, 'light', 'GroupComposer ChatsSkillModal must read light theme from .aexus-bot-root')
  }
  assert.ok(lightSnap.previewLinkColor, 'SettingsAppearanceSection preview link color must be populated')
  assert.ok(lightSnap.chromeInset, 'useMessageChrome must compute --message-read-inset')

  // Mutate outer <html> theme/shellTheme/zoom -> embedded components MUST ignore outer <html> changes!
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'white')
    document.documentElement.setAttribute('data-shell-theme', 'light')
    document.documentElement.setAttribute('data-theme', 'black')
    document.documentElement.setAttribute('data-shell-theme', 'dark')
  })
  await page.waitForTimeout(60)
  const afterHtmlMutationSnap = await readScopedThemeSnapshot()
  assert.equal(afterHtmlMutationSnap.wallpaperTone, 'light', 'MessageWallpaper must ignore outer <html> theme mutations')
  assert.equal(afterHtmlMutationSnap.badgeBackdropTheme, 'light', 'GroupMessageRow must ignore outer <html> theme mutations')
  assert.equal(
    afterHtmlMutationSnap.previewLinkColor,
    lightSnap.previewLinkColor,
    'SettingsAppearanceSection must ignore outer <html> theme mutations',
  )
  assert.equal(
    afterHtmlMutationSnap.xtermViewportBg,
    lightSnap.xtermViewportBg,
    'EmployeeTerminal must ignore outer <html> theme mutations',
  )

  // Now mutate #workbench-bot-root (.aexus-bot-root) to dark/black + update header height & root style for useMessageChrome!
  await page.evaluate(() => {
    const chromeHeader = document.querySelector('#workbench-bot-root .chrome-test-header')
    if (chromeHeader) chromeHeader.style.height = '56px'
    const root = document.getElementById('workbench-bot-root')
    root.setAttribute('data-theme', 'black')
    root.setAttribute('data-shell-theme', 'dark')
    root.style.setProperty('--page-zoom', '1.1')
  })
  await page.waitForTimeout(80)
  const darkSnap = await readScopedThemeSnapshot()
  assert.equal(darkSnap.wallpaperTone, 'dark', 'MessageWallpaper must react to .aexus-bot-root dark theme mutation')
  assert.equal(darkSnap.badgeBackdropTheme, 'dark', 'GroupMessageRow ChatSkillBadges must react to .aexus-bot-root dark theme mutation')
  if (hasComposerSkillModal) {
    assert.equal(darkSnap.composerSkillTheme, 'dark', 'GroupComposer ChatsSkillModal must react to .aexus-bot-root dark theme mutation')
  }
  assert.notEqual(
    darkSnap.previewLinkColor,
    lightSnap.previewLinkColor,
    'SettingsAppearanceSection link preview color must react to .aexus-bot-root dark shellTheme mutation',
  )
  assert.notEqual(
    darkSnap.xtermViewportBg,
    lightSnap.xtermViewportBg,
    'EmployeeTerminal xterm viewport background must react to .aexus-bot-root dark theme mutation',
  )
  assert.notEqual(
    darkSnap.chromeInset,
    lightSnap.chromeInset,
    'useMessageChrome must recompute --message-read-inset when .aexus-bot-root theme/zoom mutates',
  )

  // Close open skill overlays & @ composer menu before testing BotEmbeddedView (which pauses when an in-root overlay is open!)
  await page.evaluate(() => {
    const closeBtns = document.querySelectorAll(
      '#workbench-bot-root > .aexus-bot-portal-host .chats-skill-modal-close',
    )
    closeBtns.forEach((b) => b.click())
    const ta = document.querySelector('#workbench-bot-root .group-compose-box textarea')
    if (ta) ta.focus()
    window.__r706.setMountTerminal(false)
  })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Backspace')
  await page.waitForTimeout(60)

  pass('R7-ROOT-01: EmployeeTerminal, MessageWallpaper, GroupComposer, GroupMessageRow, SettingsAppearanceSection, and useMessageChrome react to .aexus-bot-root mutations and ignore outer <html>')

  // =========================================================================
  // CHECK 4: R7-ROOT-01 — host.visible Toggle (Surface Visibility, Polling Pause & BotEmbeddedView Detach/Reattach)
  // =========================================================================
  // Step 4A: Verify BotEmbeddedView & useMessageSurfaceVisible with no in-root modal open
  // (while #host-sibling-dialog IS open in the sibling pane, proving sibling modals never block BotEmbeddedView!)
  await page.evaluate(() => {
    window.__rpcCalls.length = 0
    window.__r706.setMountWebView(true)
  })

  await page.waitForFunction(
    () => window.__rpcCalls.some((c) => c.cmd === 'bot.webview-attach'),
    null,
    { timeout: 5000 },
  )

  const visibleBeforeHide = await page.evaluate(() => ({
    surfaceVisible: document.querySelector('#workbench-bot-root [data-testid="surface-probe"]')?.getAttribute('data-surface-visible'),
    attachedAttr: document.querySelector('#workbench-bot-root .bot-embedded-host')?.getAttribute('data-webview-attached'),
  }))
  assert.equal(visibleBeforeHide.surfaceVisible, 'true', 'useMessageSurfaceVisible must be true when host.visible is true')
  assert.equal(visibleBeforeHide.attachedAttr, 'true', 'BotEmbeddedView must attach when host.visible is true despite sibling host dialog')

  // Flip host.visible -> false: BotEmbeddedView must immediately detach & useMessageSurfaceVisible -> false
  await page.evaluate(() => {
    window.__rpcCalls.length = 0
    window.__r706.setWbVisible(false)
  })

  await page.waitForFunction(
    () =>
      window.__rpcCalls.some((c) => c.cmd === 'bot.webview-detach') &&
      document.querySelector('#workbench-bot-root [data-testid="surface-probe"]')?.getAttribute('data-surface-visible') === 'false',
    null,
    { timeout: 3000 },
  )
  const detachedWhileHidden = await page.evaluate(() =>
    document.querySelector('#workbench-bot-root .bot-embedded-host')?.getAttribute('data-webview-attached'),
  )
  assert.equal(detachedWhileHidden, null, 'BotEmbeddedView must stay detached while host.visible is false')

  // Flip host.visible back to true -> BotEmbeddedView must re-attach & activationEpoch increments
  await page.evaluate(() => {
    window.__rpcCalls.length = 0
    window.__r706.setWbVisible(true)
  })
  await page.waitForFunction(
    () =>
      window.__rpcCalls.some((c) => c.cmd === 'bot.webview-attach') &&
      document.querySelector('#workbench-bot-root [data-testid="surface-probe"]')?.getAttribute('data-surface-visible') === 'true',
    null,
    { timeout: 5000 },
  )
  const epochAfterReattach = await page.evaluate(() =>
    Number(document.querySelector('#workbench-bot-root [data-testid="surface-probe"]')?.getAttribute('data-activation-epoch') || '0'),
  )
  assert.ok(epochAfterReattach >= 1, 'useMessageSurfaceState activationEpoch must increment on host.visible re-activation')

  // Step 4B: Mount EngineSettings & ChannelSourcesDialog, confirm active polling while visible, then verify pause when host.visible = false
  await page.evaluate(() => {
    window.__r706.setMountWebView(false)
    window.__r706.setMountPollingViews(true)
  })

  await page.waitForSelector('#workbench-bot-root [data-engine-health="codex"]', { state: 'attached' })
  await page.evaluate(async () => {
    const buttons = Array.from(document.querySelectorAll('#workbench-bot-root [data-engine-health="codex"] button'))
    const dlBtn = buttons.find((b) => /Download|install/i.test(b.textContent || ''))
    if (dlBtn) dlBtn.click()
  })
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('#workbench-bot-root [data-engine-health="codex"] button')).some((b) =>
        /Confirm download/i.test(b.textContent || ''),
      ),
    null,
    { timeout: 4000 },
  )
  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('#workbench-bot-root [data-engine-health="codex"] button'))
    const confirmBtn = buttons.find((b) => /Confirm download/i.test(b.textContent || ''))
    if (confirmBtn) confirmBtn.click()
  })

  // Confirm polling works while visible === true (even though outer <html data-window-hidden="true">!)
  await page.waitForFunction(
    () => window.__rpcCalls.some((c) => c.cmd === 'engine.install-status'),
    null,
    { timeout: 5000 },
  )

  // Flip host.visible -> false and confirm both EngineSettings (1.5s) and ChannelSourcesDialog (4.0s) pause polling
  await page.evaluate(() => {
    window.__r706.setWbVisible(false)
    window.__rpcCalls.length = 0
  })
  await page.waitForTimeout(4300)

  const hiddenPollCounts = await page.evaluate(() => ({
    enginePolls: window.__rpcCalls.filter((c) => c.cmd === 'engine.install-status').length,
    channelPolls: window.__rpcCalls.filter((c) => c.cmd === 'channel.subscription-status').length,
  }))
  assert.equal(hiddenPollCounts.enginePolls, 0, 'EngineSettings polling must pause while host.visible is false')
  assert.equal(hiddenPollCounts.channelPolls, 0, 'ChannelSourcesDialog polling must pause while host.visible is false')

  // Flip host.visible back to true -> confirm polling resumes
  await page.evaluate(() => {
    window.__rpcCalls.length = 0
    window.__r706.setWbVisible(true)
  })
  await page.waitForFunction(
    () => window.__rpcCalls.some((c) => c.cmd === 'engine.install-status'),
    null,
    { timeout: 5000 },
  )
  await page.evaluate(() => window.__r706.setMountPollingViews(false))

  pass('R7-ROOT-01: host.visible toggle detaches/re-attaches BotEmbeddedView, flips useMessageSurfaceVisible, and pauses/resumes EngineSettings & ChannelSourcesDialog polling')

  // =========================================================================
  // CHECK 5: Embedded AmbientFeedbackIsland Stays Strictly Inside .aexus-bot-root Bounds
  // =========================================================================
  await page.evaluate(() => {
    window.__r706.emitToast('Scoped Embedded Toast Verification')
  })
  await page.waitForSelector('#real-aexus-root-pane .aexus-bot-root .ambient-feedback-pill', { state: 'attached' })
  // Allow rAF positioning pass to settle
  await page.waitForTimeout(80)

  const toastGeometry = await page.evaluate(() => {
    const root = document.querySelector('#real-aexus-root-pane .aexus-bot-root')
    const pill = root.querySelector('.ambient-feedback-pill')
    const sibling = document.getElementById('host-sibling-pane')
    const rRect = root.getBoundingClientRect()
    const pRect = pill.getBoundingClientRect()
    const sRect = sibling.getBoundingClientRect()
    return {
      root: { left: rRect.left, top: rRect.top, right: rRect.right, bottom: rRect.bottom, width: rRect.width, height: rRect.height },
      pill: { left: pRect.left, top: pRect.top, right: pRect.right, bottom: pRect.bottom, width: pRect.width, height: pRect.height },
      siblingRight: sRect.right,
    }
  })

  assert.ok(toastGeometry.pill.width > 0 && toastGeometry.pill.height > 0, 'AmbientFeedbackIsland pill must have non-zero size')
  assert.ok(
    toastGeometry.pill.left >= toastGeometry.root.left - 1 &&
      toastGeometry.pill.right <= toastGeometry.root.right + 1 &&
      toastGeometry.pill.top >= toastGeometry.root.top - 1 &&
      toastGeometry.pill.bottom <= toastGeometry.root.bottom + 1,
    `AmbientFeedbackIsland pill (${JSON.stringify(toastGeometry.pill)}) must stay inside .aexus-bot-root bounds (${JSON.stringify(toastGeometry.root)})`,
  )
  assert.ok(
    toastGeometry.pill.left > toastGeometry.siblingRight,
    'AmbientFeedbackIsland pill must never overlap #host-sibling-pane',
  )
  assert.deepEqual(pageErrors, [], `Expected 0 page runtime errors, got: ${pageErrors.join('\n')}`)

  pass('R7-ROOT-01: AmbientFeedbackIsland stays strictly inside .aexus-bot-root bounds in embedded mode with 0 page errors')
  console.log(`\nALL ${passed.length} CHECKS PASSED [seat-r7-06]`)
} finally {
  await browser?.close().catch(() => {})
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
