import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isBotChannel } from '../../shared/chat-groups'
import { employeeInitializing, type StoredSession } from '../../shared/types'
import { api } from './api'
import {
  AudioDockShellObserver,
  BotChannelConversationHost,
  DeferredHubQuickPeekHost,
  DotGrokConversationHost,
  ForwardDialogHost,
  HomeViewHost,
  MessageLibraryHost,
  MessengerShellState,
  StageUnavailableNotice,
  useResolvedConversationComponents,
  ViewedPrivateConversation,
} from './app/AppHosts'
import { AppPreferencesSync, EmployeeEngineProvider } from './app/AppPreferencesSync'
import { useAppNavigation, useViewController } from './app/useAppNavigation'
import { useAppSync } from './app/useAppSync'
import { dismissAmbientFeedbackByKey, emitAmbientFeedback } from './chat/ambientFeedback'
import { AudioDock } from './chat/AudioDock'
import { AudioPlaybackProvider } from './chat/AudioPlayback'
import { installGlobalNativeImageDrag } from './chat/nativeImageDrag'
import { AmbientFeedbackIsland } from './components/AmbientFeedbackIsland'
import type { GroupDraft } from './components/GroupConversation'
import { MessageView } from './components/MessageView'
import { composerDraftCache, type ComposerDraftCache } from './components/PrivateConversation'
import { GlobalStorageMigrationMonitor } from './components/StorageMigrationModal'
import { useChatCatalog } from './components/useChatCatalog'
import { MessengerProvider, useMessengerActions } from './components/useMessenger'
import { translate as uiText, useI18n } from './i18n'
import { appStore, useEmployeeById } from './state/appStore'
import { sessionStore } from './state/sessionStore'

const EMPTY_DRAFTS: Record<string, string> = {}

/**
 * Root shell composer: avoids root store/session subscriptions.
 * Leaf views consume `appStore` slice hooks and `useSessionSummaries` / `ViewedPrivateConversation` directly.
 */
function AppContent() {
  useI18n()
  useEffect(() => {
    api.rendererReady()
  }, [])
  useEffect(() => installGlobalNativeImageDrag(), [])

  const messengerActions = useMessengerActions()!
  const chatCatalog = useChatCatalog()
  const chatCatalogGroupsRef = useRef(chatCatalog.groups)
  chatCatalogGroupsRef.current = chatCatalog.groups
  const groupDrafts = useRef<Record<string, GroupDraft>>({})

  const [selectedCardId, setSelectedCardId] = useState<string | null>(null)
  const draftCaches = useRef<{ messages: ComposerDraftCache; work: ComposerDraftCache }>({
    messages: composerDraftCache(),
    work: composerDraftCache(),
  })
  const lastOpenedRef = useRef(new Map<string, { sessionId: string; mode: 'messages' | 'conversation' }>())
  const [error, setError] = useState('')

  const viewController = useViewController()
  const { view } = viewController
  const { refresh, viewedSession } = useAppSync(viewController, setError)
  const {
    act,
    presentation,
    retainedMessageNav,
    embeddedAgentConversation,
    standaloneAgentConversation,
    inMessageView,
  } = useAppNavigation(viewController, refresh, setError)

  const [nativeWebViewAvailable, setNativeWebViewAvailable] = useState(false)
  useEffect(() => {
    if (api.mode === 'web') return
    void api
      .call<{ nativeWebViewAvailable?: boolean }>('bot.webview-status')
      .then((res) => setNativeWebViewAvailable(Boolean(res?.nativeWebViewAvailable)))
      .catch(() => {})
  }, [])

  const activeConversationEmployee = view.kind === 'conversation' ? view.employee : retainedMessageNav.employee
  const activeEmployeeCard = useEmployeeById(activeConversationEmployee)

  useEffect(() => {
    if (activeEmployeeCard && employeeInitializing(activeEmployeeCard)) {
      if (view.kind === 'messages' || view.kind === 'conversation') {
        void act('view.open', { kind: 'initialization', employee: activeEmployeeCard.id })
      }
      return
    }
    if (activeEmployeeCard) {
      setSelectedCardId(activeEmployeeCard.id)
      return
    }
    if ((view.kind === 'library' || view.kind === 'news') && selectedCardId && appStore.getEmployeeById(selectedCardId) && viewedSession.current === null) {
      return
    }
    viewedSession.current = null
    sessionStore.pruneFullSnapshotsExcept(null)
    setSelectedCardId(null)
  }, [view.kind, inMessageView, activeEmployeeCard?.id, activeEmployeeCard?.initialization?.status, selectedCardId, act, viewedSession])

  const closeConversation = useCallback(() => void act('view.close'), [act])
  const clearSelectedCard = useCallback(() => setSelectedCardId(null), [])

  const privateConversationMessageMode = view.kind !== 'conversation'
  const showPrivateConversation =
    (view.kind === 'conversation' || !!retainedMessageNav.employee) &&
    !!activeEmployeeCard &&
    !employeeInitializing(activeEmployeeCard)

  const conversationNode = useMemo(
    () =>
      showPrivateConversation && activeEmployeeCard ? (
        <ViewedPrivateConversation
          employee={activeEmployeeCard}
          view={view}
          messageMode={privateConversationMessageMode}
          embeddedAgentConversation={embeddedAgentConversation}
          inMessageView={inMessageView}
          viewedSessionRef={viewedSession}
          draftCachesRef={draftCaches}
          lastOpenedRef={lastOpenedRef}
          act={act}
          refresh={refresh}
          onClose={closeConversation}
          onError={setError}
          onClearedSelection={clearSelectedCard}
        />
      ) : null,
    [
      showPrivateConversation,
      activeEmployeeCard,
      view,
      privateConversationMessageMode,
      embeddedAgentConversation,
      inMessageView,
      viewedSession,
      act,
      refresh,
      closeConversation,
      clearSelectedCard,
    ],
  )

  const audioTitle = useCallback((ref: string) => {
    const [kind, id] = ref.split(':')
    return kind === 'group'
      ? chatCatalogGroupsRef.current.find((group) => group.id === id)?.name ?? uiText('Former group')
      : appStore.getEmployeeById(id)?.title ?? uiText('Former teammate')
  }, [])
  const audioDockElement = useMemo(() => <AudioDock />, [])

  // Mount on first visit so drafts, reading position and pending sends survive view switches.
  const [messageMounted, setMessageMounted] = useState(inMessageView)
  useEffect(() => { if (inMessageView) setMessageMounted(true) }, [inMessageView])

  const showMessage = inMessageView || messageMounted
  const viewFallback = useMemo(
    () => <div style={{ flex: 1, minWidth: 0, minHeight: 0, background: 'var(--bg)' }} />,
    [],
  )

  const handleRefreshCatalogs = useCallback(() => {
    void chatCatalog.refresh()
  }, [chatCatalog.refresh])
  const handleSelectGroup = useCallback((id: string) => act('view.open', { kind: 'messages', chatId: id }), [act])
  const handleNewEmployee = useCallback(() => void act('view.open', { kind: 'employee' }), [act])
  const handleOpenMessageCard = useCallback(
    (card: StoredSession) => act('view.open', { kind: employeeInitializing(card) ? 'initialization' : 'messages', employee: card.id }),
    [act],
  )
  const handlePrivateFromGroup = useCallback((id: string) => void act('view.open', { kind: 'messages', employee: id }), [act])

  const botsGroups = chatCatalog.groups
  const groupUnread = useMemo(() => botsGroups.filter((group) => group.unread).length, [botsGroups])
  const onAudioReveal = useCallback(
    (track: { conversation: string; messageId: string }) => {
      messengerActions.setLibrary(null)
      void messengerActions.navigate({ conversation: track.conversation, id: track.messageId })
    },
    [messengerActions],
  )

  const appRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!error) {
      dismissAmbientFeedbackByKey('app-error')
      return
    }
    emitAmbientFeedback({
      source: 'error',
      dedupeKey: 'app-error',
      tone: 'error',
      role: 'alert',
      priority: 'high',
      icon: 'warning',
      label: error,
      durationMs: 7500,
      onDismiss: () => setError((prev) => (prev === error ? '' : prev)),
    })
  }, [error])
  useEffect(() => () => { dismissAmbientFeedbackByKey('app-error') }, [])

  const activeGroup = retainedMessageNav.chatId
    ? chatCatalog.groups.find((group) => group.id === retainedMessageNav.chatId)
    : undefined

  const { BotChannelComp, GroupComp, DotGrokComp } = useResolvedConversationComponents({
    activeGroup,
  })

  const messageStageChild = useMemo(() => {
    if (embeddedAgentConversation) return conversationNode || undefined
    if (retainedMessageNav.chatId) {
      return activeGroup ? (
        <Suspense fallback={viewFallback}>
          {isBotChannel(activeGroup) ? (
            <BotChannelConversationHost
              key={retainedMessageNav.chatId}
              Comp={BotChannelComp}
              group={activeGroup}
              onBack={closeConversation}
              onPrivate={handlePrivateFromGroup}
            />
          ) : activeGroup.bot ? (
            <DotGrokConversationHost
              key={retainedMessageNav.chatId}
              Comp={DotGrokComp}
              active={inMessageView}
              nativeWebViewAvailable={nativeWebViewAvailable}
              group={activeGroup}
              drafts={groupDrafts.current}
              onBack={closeConversation}
              onPrivate={handlePrivateFromGroup}
            />
          ) : (
            <GroupComp
              key={retainedMessageNav.chatId}
              group={activeGroup}
              drafts={groupDrafts.current}
              onBack={closeConversation}
              onPrivate={handlePrivateFromGroup}
            />
          )}
        </Suspense>
      ) : (
        <StageUnavailableNotice
          title={chatCatalog.ready ? uiText('Conversation unavailable') : uiText('Loading…')}
          error={chatCatalog.error}
          actionLabel={uiText('Back to conversations')}
          onAction={closeConversation}
        />
      )
    }
    return (!standaloneAgentConversation ? conversationNode : null) || undefined
  }, [
    embeddedAgentConversation,
    standaloneAgentConversation,
    conversationNode,
    retainedMessageNav.chatId,
    activeGroup,
    inMessageView,
    nativeWebViewAvailable,
    chatCatalog.ready,
    chatCatalog.error,
    closeConversation,
    handlePrivateFromGroup,
    viewFallback,
    DotGrokComp,
    GroupComp,
    BotChannelComp,
  ])

  return (
    <EmployeeEngineProvider>
      <AppPreferencesSync presentation={presentation} act={act} />
      <AudioPlaybackProvider titleFor={audioTitle} onReveal={onAudioReveal}>
        <div
          ref={appRef}
          className={`app in-office ${view.pluginId ? 'in-plugin' : ''} ${inMessageView ? 'in-messages' : ''}`}
          data-mounted-views={showMessage ? 'messages' : ''}
        >
          <AudioDockShellObserver appRef={appRef} />
          <MessengerShellState appRef={appRef} />
          <HomeViewHost
            underHeader={audioDockElement}
            groupUnread={groupUnread}
            groups={chatCatalog.groups}
            view={view}
            act={act}
          >
            {showMessage && (
              <MessageView
                active={inMessageView}
                groups={botsGroups}
                groupError={chatCatalog.error}
                onRefresh={handleRefreshCatalogs}
                groupId={activeGroup?.id ?? retainedMessageNav.chatId}
                onGroup={handleSelectGroup}
                selectedId={retainedMessageNav.employee}
                drafts={EMPTY_DRAFTS}
                onNew={handleNewEmployee}
                onOpen={handleOpenMessageCard}
              >
                {messageStageChild}
              </MessageView>
            )}
          </HomeViewHost>
          {standaloneAgentConversation && conversationNode}
          <MessageLibraryHost />
          <ForwardDialogHost groups={botsGroups} />
          <AmbientFeedbackIsland />
          <GlobalStorageMigrationMonitor
            onMigrated={() => {
              void refresh(true, false, true)
              handleRefreshCatalogs()
            }}
          />
          <DeferredHubQuickPeekHost />
        </div>
      </AudioPlaybackProvider>
    </EmployeeEngineProvider>
  )
}

export default function App() {
  return (
    <MessengerProvider enabled>
      <AppContent />
    </MessengerProvider>
  )
}
