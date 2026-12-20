import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { isBotChannel, type ChatGroupView, type ChatMessage } from '../../../shared/chat-groups'
import type { MessageQuote } from '../../../shared/message-quotes'
import { conversationKey, groupDraftKey } from '../../../shared/messenger'
import type { Session, Store } from '../../../shared/types'
import { useChatTargetJump } from '../chat/Chat'
import { ChatDropOverlay, useChatFileDrop } from '../chat/ChatDropOverlay'
import { FloatingScrollDate } from '../chat/FloatingScrollDate'
import type { MessageViewportHandle } from '../chat/MessageViewport'
import { useMessageChrome } from '../chat/useMessageChrome'
import { useMessageSurfaceState } from '../chat/useMessageSurfaceVisible'
import { readingPosition, useReadingPosition } from '../chat/useReadingPosition'
import { translate as uiText, useI18n } from '../i18n'
import { useAvatarCatalog, useEmployeesMap } from '../state/appStore'
import { useSessionSummaries } from '../state/sessionStore'
import '../styles/group-cards.css'
import '../styles/group-chat.css'
import '../styles/group-hub.css'
import '../styles/group-message-layout.css'
import '../styles/group-settings.css'
import '../styles/group-stickers.css'
import '../styles/group-thread.css'
import '../styles/message-collaboration.css'
import { GroupComposer, type GroupComposerHandle, type GroupDraft } from './group/GroupComposer'
import {
  GroupConversationHeader,
  GroupConversationModals,
  type BotConversationAdapter,
  type GroupMessageFilter,
} from './group/GroupConversationHeader'
import { GroupFloatingRail, GroupTranscriptStage } from './group/GroupTranscriptStage'
import { readStoredTopic, useGroupHistoryStream } from './group/useGroupHistoryStream'
import { useGroupJumpAndActions } from './group/useGroupJumpAndActions'
import { useGroupReadAndPresence } from './group/useGroupReadAndPresence'
import { GroupAvatar } from './GroupAvatar'
import { Icon } from './Icon'
import { useEmployeeTitlesRecord } from './private/usePrivateSessionLifecycle'
import { useMessengerActions, useMessengerMeta, useMessengerSelection, useMessengerUI } from './useMessenger'

export type { BotConversationAdapter, GroupDraft }

export type GroupConversationProps = {
  group: ChatGroupView
  /** @deprecated Consumes granular appStore selectors directly */
  store?: Store
  sessions?: Session[]
  drafts: Record<string, GroupDraft>
  onBack: () => void
  onPrivate: (id: string) => void
}

type GroupConversationBodyProps = Omit<GroupConversationProps, 'store' | 'sessions'> & {
  propStore?: Store
  sessions: Session[]
  topicId: string
  onTopic: (id: string) => Promise<void>
  botAdapter?: BotConversationAdapter
}

export function GroupConversationCore(props: GroupConversationProps & { botAdapter?: BotConversationAdapter }) {
  return <GroupConversationScope {...props} />
}

function GroupConversationScope(props: GroupConversationProps & { botAdapter?: BotConversationAdapter }) {
  const actions = useMessengerActions()!
  const ui = useMessengerUI()!
  const fallbackSessions = useSessionSummaries()
  const resolvedSessions = props.sessions ?? fallbackSessions
  const [scopeTopic, setScopeTopic] = useState(() => ({
    groupId: props.group.id,
    topicId: readStoredTopic(props.group.id),
  }))
  const topicId = scopeTopic.groupId === props.group.id ? scopeTopic.topicId : readStoredTopic(props.group.id)
  useLayoutEffect(() => {
    if (scopeTopic.groupId !== props.group.id) {
      setScopeTopic({ groupId: props.group.id, topicId: readStoredTopic(props.group.id) })
    }
  }, [props.group.id, scopeTopic.groupId])
  const select = useCallback(
    async (id: string) => {
      await actions.flushDrafts()
      setScopeTopic({ groupId: props.group.id, topicId: id })
      try {
        sessionStorage.setItem('aexus-group-topic-' + props.group.id, id)
      } catch {}
    },
    [actions, props.group.id],
  )
  useEffect(() => {
    if (
      (ui.jump?.conversation === 'group:' + props.group.id || ui.replyIntent?.conversation === 'group:' + props.group.id) &&
      topicId !== 'all'
    ) {
      void select('all').catch(() => {})
    }
  }, [ui.jump, ui.replyIntent, props.group.id, topicId, select])
  return (
    <GroupConversationBody
      group={props.group}
      propStore={props.store}
      sessions={resolvedSessions}
      drafts={props.drafts}
      onBack={props.onBack}
      onPrivate={props.onPrivate}
      topicId={topicId}
      onTopic={select}
      botAdapter={props.botAdapter}
    />
  )
}

function GroupConversationBody({
  group,
  propStore,
  sessions,
  drafts,
  onBack,
  onPrivate,
  topicId,
  onTopic,
  botAdapter,
}: GroupConversationBodyProps) {
  useI18n()
  useAvatarCatalog()
  const employeesMap = useEmployeesMap()
  const names = useEmployeeTitlesRecord(propStore)
  const findActiveEmployee = useCallback(
    (id: string) => {
      if (propStore) return propStore.sessions.find((card) => card.id === id && !card.deleting)
      const card = employeesMap.get(id)
      return card && !card.deleting ? card : undefined
    },
    [propStore, employeesMap],
  )

  const bot = botAdapter?.bot
  const botMode = !!botAdapter
  const channelMode = isBotChannel(group)
  const [accessOpen, setAccessOpen] = useState(false)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [stickersOpen, setStickersOpen] = useState(false)
  const [threadId, setThreadId] = useState<string | null>(null)
  const [groupInfoOpen, setGroupInfoOpen] = useState<'overview' | 'topics' | null>(null)
  const [cardComposer, setCardComposer] = useState<'poll' | 'checklist' | null>(null)
  const [peekEmployeeId, setPeekEmployeeId] = useState<string | null>(null)
  const [filterOpen, setFilterOpen] = useState(false)
  const [messageFilter, setMessageFilter] = useState<GroupMessageFilter>('all')
  const [memberFilter, setMemberFilter] = useState<string | null>(null)
  const [returnToMessage, setReturnToMessage] = useState<string | undefined>(undefined)
  const [search, setSearch] = useState(false)
  const [messageToEdit, setMessageToEdit] = useState<ChatMessage | null>(null)
  const [withdrawTarget, setWithdrawTarget] = useState<ChatMessage | null>(null)
  const [sendingBusy, setSendingBusy] = useState(false)
  const [editing, setEditing] = useState(false)

  const actions = useMessengerActions()!
  const meta = useMessengerMeta()!
  const ui = useMessengerUI()!
  const selectionSlice = useMessengerSelection()
  const conversation = conversationKey('group', group.id)
  const draftKey = groupDraftKey(conversation, topicId)
  const draftSlot = draftKey === conversation ? group.id : draftKey
  const topicQuery = topicId === 'all' ? {} : { topicId }
  const scopeKey = group.id + ':' + topicId
  const savedReading = useMemo(() => readingPosition(draftKey), [draftKey])

  const viewport = useRef<MessageViewportHandle | null>(null)
  const transcript = useRef<HTMLDivElement>(null)
  const composerHandle = useRef<GroupComposerHandle | null>(null)
  const composerProxy = useRef<HTMLTextAreaElement | null>(null)

  const s = useGroupHistoryStream({
    group,
    topicId,
    scopeKey,
    conversation,
    botMode,
    savedReading,
    transcript,
    viewport,
    actions,
    onScopeResetUi: (kind) => {
      if (kind === 'group') {
        setPeekEmployeeId(null)
        setFilterOpen(false)
        setMessageFilter('all')
        setMemberFilter(null)
        return
      }
      setSearch(false)
      setFilterOpen(false)
      setThreadId(null)
      setGroupInfoOpen(null)
      setCardComposer(null)
      setMessageToEdit(null)
      setWithdrawTarget(null)
      setReturnToMessage(undefined)
      setSendingBusy(false)
    },
  })

  const topicUnavailable = !!s.topics.find((topic) => topic.id === topicId)?.archived
  const { visible: surfaceVisible, activationEpoch: surfaceActivationEpoch } = useMessageSurfaceState(transcript)

  useChatTargetJump(conversation, transcript)
  useMessageChrome(
    transcript,
    draftKey,
    true,
    () => s.follow.current,
    () => {
      s.follow.current = false
    },
    (top) => {
      s.scrollTarget.current = top
    },
  )

  const reading = useReadingPosition({
    identity: draftKey,
    initial: savedReading,
    ready: surfaceVisible && !s.loading,
    items: s.history,
    root: transcript,
    viewport,
    skip: ui.jump?.conversation === conversation,
    onRestore: (following) => {
      s.positioned.current = true
      s.follow.current = following
      const el = transcript.current
      s.setAwayFromLatest(!following && !!el && el.scrollHeight - el.clientHeight - el.scrollTop > 80)
    },
  })

  useEffect(() => {
    const el = transcript.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      if (s.follow.current) viewport.current?.scrollToEnd()
      s.setAwayFromLatest(el.scrollHeight - el.clientHeight - el.scrollTop > 80)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [group.id, topicId])

  const ja = useGroupJumpAndActions({
    group,
    topicId,
    topicQuery,
    scopeKey,
    conversation,
    botMode,
    bot,
    botAdapter,
    sessions,
    names,
    findActiveEmployee,
    history: s.history,
    optimisticMessages: s.optimisticMessages,
    before: s.before,
    setBefore: s.setBefore,
    unreadAfter: s.unreadAfter,
    scopeReadSequence: s.scopeReadSequence,
    loading: s.loading,
    setLoadError: s.setLoadError,
    liveBotStream: s.liveBotStream,
    setLiveBotStream: s.setLiveBotStream,
    settledBotOutgoingId: s.settledBotOutgoingId,
    botGraceTick: s.botGraceTick,
    setBotGraceTick: s.setBotGraceTick,
    latestBotOutgoingIdRef: s.latestBotOutgoingIdRef,
    beforeRef: s.beforeRef,
    unreadAfterRef: s.unreadAfterRef,
    loadedHistory: s.loadedHistory,
    readOrder: s.readOrder,
    positioned: s.positioned,
    follow: s.follow,
    scrollTarget: s.scrollTarget,
    setAwayFromLatest: s.setAwayFromLatest,
    mergeHistory: s.mergeHistory,
    transcript,
    viewport,
    surfaceVisible,
    surfaceActivationEpoch,
    reading,
    messageFilter,
    setMessageFilter,
    memberFilter,
    setMemberFilter,
    setReturnToMessage,
    setMessageToEdit,
    withdrawTarget,
    setWithdrawTarget,
    actions,
    meta,
    ui,
  })

  const selecting = selectionSlice?.selection?.conversation === conversation
  const rp = useGroupReadAndPresence({
    group,
    topicId,
    topicQuery,
    conversation,
    bot,
    botMode,
    botAdapter,
    botWaiting: ja.botWaiting,
    hasGeneratingBotReply: ja.hasGeneratingBotReply,
    liveBotStream: s.liveBotStream,
    sessions,
    findActiveEmployee,
    history: s.history,
    loading: s.loading,
    reading,
    threadId,
    groupInfoOpen,
    editing,
    search,
    selecting: !!selecting,
    filterOpen,
    filterActive: ja.filterActive,
    setFilterOpen,
    conversationJump: ja.conversationJump,
    scopeUnread: s.scopeUnread,
    hasLatestTailRef: s.hasLatestTailRef,
    follow: s.follow,
    transcript,
    composerProxy,
    markLatestRead: s.markLatestRead,
    meta,
    ui,
  })

  useEffect(() => {
    if (!surfaceVisible) {
      ja.clearLandedJumpHighlight()
      setPeekEmployeeId(null)
      setThreadId(null)
      setStickersOpen(false)
      setCardComposer(null)
      setGroupInfoOpen(null)
      setEditing(false)
      setAppearanceOpen(false)
      setAccessOpen(false)
      setFilterOpen(false)
      setWithdrawTarget(null)
    }
  }, [surfaceVisible, ja.clearLandedJumpHighlight])

  const historyById = useMemo(() => new Map(s.history.map((message) => [message.id, message])), [s.history])
  const historyByIdRef = useRef(historyById)
  historyByIdRef.current = historyById
  const historyRef = useRef(s.history)
  historyRef.current = s.history

  const selectTopic = async (id: string) => {
    if (composerHandle.current?.hasPendingUploads()) {
      throw Error('Wait for attachments to finish uploading before switching topics.')
    }
    if (id !== topicId && ja.activeJumpHighlightRef.current) ja.interruptGroupJump()
    await onTopic(id)
  }

  const groupDrop = useChatFileDrop({
    enabled: !channelMode && !messageToEdit && !topicUnavailable,
    onDropFiles: (selected) => composerHandle.current?.attachFiles(selected),
  })
  const handleLoadOlder = useCallback(() => void s.loadOlder(), [s.loadOlder])
  const handleUnhide = useCallback((id: string) => void actions.message(conversation, id, { hidden: false }), [actions, conversation])
  const handleToggleSelection = useCallback(
    (id: string) => selectionSlice?.toggleSelection?.(conversation, id),
    [selectionSlice, conversation],
  )
  const handleNavigateReply = useCallback(
    (reply: NonNullable<ChatMessage['reply']>, messageId: string) =>
      void actions.navigate({ conversation: reply.conversation!, id: reply.id, quote: reply.quote }, { conversation, id: messageId }),
    [actions, conversation],
  )
  const handleJumpReply = useCallback(
    (message: ChatMessage) =>
      actions.setJump({ conversation, id: message.replyTo!, returnTo: message.id, quote: message.replyQuote }),
    [actions, conversation],
  )
  const handleChooseReply = useCallback((message: ChatMessage) => composerHandle.current?.setReply(message), [])
  const handleHandoff = useCallback((message: ChatMessage) => composerHandle.current?.handoff(message), [])
  const handlePeekRowEmployee = useCallback((id: string) => setPeekEmployeeId(id), [])
  const handleQuote = useCallback(
    (id: string, quote: MessageQuote) => {
      const message = historyByIdRef.current.get(id)
      if (!message) return
      if (channelMode) {
        actions.setReplyTarget({
          conversation,
          id,
          quote,
          text: quote.text || message.text,
          images: message.attachments?.length ?? 0,
        })
        return
      }
      composerHandle.current?.setReply(message, quote)
    },
    [actions, channelMode, conversation],
  )
  const handleSendStart = useCallback(() => {
    s.follow.current = true
    viewport.current?.scrollToEnd()
  }, [])
  const handleSavedEdit = useCallback(
    (updated: ChatMessage) => {
      s.handleSavedEdit(updated)
      setMessageToEdit(null)
    },
    [s.handleSavedEdit],
  )

  const selectedIds = useMemo(
    () => (selecting ? new Set(selectionSlice?.selection?.ids ?? []) : new Set<string>()),
    [selecting, selectionSlice?.selection?.ids],
  )
  const showFloatingRail =
    ja.botWaiting || ui.navigationReturn?.viewing === conversation || !!returnToMessage || s.history.length > 0 || s.awayFromLatest
  const floatingRailNode = showFloatingRail ? (
    <GroupFloatingRail
      group={group}
      conversation={conversation}
      botWaiting={ja.botWaiting}
      bot={bot}
      botAdapter={botAdapter}
      hasLiveBotReply={rp.hasLiveBotReply}
      liveBotStream={s.liveBotStream}
      returnToMessage={returnToMessage}
      awayFromLatest={s.awayFromLatest}
      unseenBelow={s.unseenBelow}
      ui={ui}
      actions={actions}
      onStopBotGenerating={() => {
        s.setLiveBotStream(null)
        if (s.latestBotOutgoingIdRef.current) s.setSettledBotOutgoingId(s.latestBotOutgoingIdRef.current)
      }}
      onClearReturnToMessage={() => setReturnToMessage(undefined)}
      onJumpToLatest={() =>
        void s.jumpToLatestMessages(rp.bottomReadError.acknowledge).catch((cause) => s.setLoadError((cause as Error).message))
      }
    />
  ) : null

  const renderGroupOrBotAvatar = useCallback(
    (large = false) =>
      botAdapter ? (
        botAdapter.renderGroupAvatar(group, propStore, large, {
          state: rp.activeBotAvatarState,
          activeMemberId: rp.activeBotSpeakerId,
        })
      ) : (
        <GroupAvatar group={group} store={propStore} large={large} />
      ),
    [botAdapter, group, propStore, rp.activeBotAvatarState, rp.activeBotSpeakerId],
  )
  const ownerTitle = group.ownerId ? names[group.ownerId] : undefined
  const overlayBlocked =
    editing ||
    !!groupInfoOpen ||
    stickersOpen ||
    !!cardComposer ||
    accessOpen ||
    appearanceOpen ||
    !!threadId ||
    search ||
    !!peekEmployeeId ||
    !!withdrawTarget

  return (
    <div
      className={`group-conversation${channelMode ? ' is-bot-channel' : ''}`}
      data-group-id={group.id}
      data-chat-kind={botMode ? 'bot' : channelMode ? 'channel' : 'group'}
      data-dragging={groupDrop.dragging ? 'true' : undefined}
      style={!botMode ? ({ '--group-accent': 'var(--accent)' } as CSSProperties) : undefined}
      {...groupDrop.dropProps}
    >
      <ChatDropOverlay active={groupDrop.dragging} targetName={group.name} />
      <FloatingScrollDate scrollRef={transcript} active={!s.loading && s.history.length > 0} />
      <GroupConversationHeader
        {...{ group, propStore, ownerTitle, conversation, channelMode, botMode, bot, botAdapter, peekEmployeeId, filterOpen, messageFilter, memberFilter, search, accessOpen, editing, topicId, topicUnavailable, renderGroupOrBotAvatar, onBack }}
        botWaiting={ja.botWaiting}
        activeBotAvatarState={rp.activeBotAvatarState}
        activeBotSpeakerId={rp.activeBotSpeakerId}
        thinkingMembers={rp.thinkingMembers}
        presenceEntries={rp.presenceEntries}
        filterActive={ja.filterActive}
        displayedCount={ja.displayedHistory.length}
        historyCount={s.history.length}
        searchItems={ja.searchItems}
        topics={s.topics}
        onOpenAppearance={() => setAppearanceOpen(true)}
        onSetGroupInfoOpen={setGroupInfoOpen}
        onSetAccessOpen={setAccessOpen}
        onToggleFilter={() => setFilterOpen((v) => !v)}
        onToggleSearch={() => setSearch(!search)}
        onOpenSharedFiles={() => actions.setLibrary({ conversation, filter: 'files' })}
        onOpenEditing={() => setEditing(true)}
        onPeekEmployee={(id) => setPeekEmployeeId((current) => (current === id ? null : id))}
        onInterruptAll={() => void ja.handleInterruptAll(rp.thinkingMembers)}
        onSetMessageFilter={setMessageFilter}
        onSetMemberFilter={setMemberFilter}
        onSelectTopic={(id) => void selectTopic(id).catch((cause) => s.setLoadError(cause.message))}
      />

      {botAdapter?.webviewOpen && botAdapter.renderWebview
        ? botAdapter.renderWebview(overlayBlocked || !!ui.library || !!ui.forward || !!ui.replyTarget)
        : null}
      <div style={{ display: botAdapter?.webviewOpen && botAdapter.renderWebview ? 'none' : 'contents' }}>
        <GroupTranscriptStage
          {...{ group, propStore, scopeKey, topicId, conversation, draftKey, channelMode, botMode, bot, botAdapter, search, transcript, viewport, reading, historyById, selectedIds, names, sendingBusy, messageToEdit, meta, renderGroupOrBotAvatar, onPrivate }}
          onSetSearch={setSearch}
          searchItems={ja.searchItems}
          follow={s.follow}
          scrollTarget={s.scrollTarget}
          positioned={s.positioned}
          conversationJump={ja.conversationJump}
          loading={s.loading}
          older={s.older}
          before={s.before}
          unreadAfter={s.unreadAfter}
          firstUnread={ja.firstUnread}
          history={s.history}
          combinedHistory={ja.combinedHistory}
          displayedHistory={ja.displayedHistory}
          filterActive={ja.filterActive}
          liveBotStream={s.liveBotStream}
          galleryValue={ja.galleryValue}
          bubbleGroups={ja.bubbleGroups}
          selecting={!!selecting}
          newestId={rp.newest?.id}
          profile={meta.state.profile}
          quoteMessages={ja.quoteMessages}
          quoteEnabled={surfaceVisible && !group.details?.protectedContent && !overlayBlocked && !ui.library && !ui.forward && !ui.replyTarget}
          deliveryMembers={ja.deliveryMembers}
          memberName={ja.memberName}
          renderBotAuthorAvatar={rp.renderBotAuthorAvatar}
          isBotReply={ja.isBotReply}
          onInterruptGroupJump={ja.interruptGroupJump}
          onSetAwayFromLatest={s.setAwayFromLatest}
          onLoadOlder={handleLoadOlder}
          onClearFilters={() => { setMessageFilter('all'); setMemberFilter(null) }}
          onUnhide={handleUnhide}
          onToggleSelection={handleToggleSelection}
          onNavigateReply={handleNavigateReply}
          onJumpReply={handleJumpReply}
          onOpenThread={setThreadId}
          onWithdraw={setWithdrawTarget}
          onChooseReply={handleChooseReply}
          onStartEdit={setMessageToEdit}
          onPeekEmployee={handlePeekRowEmployee}
          onRetryDeliveries={ja.handleRetryDeliveries}
          onReassignDelivery={ja.handleReassignDelivery}
          onSteerDeliveries={!botMode ? ja.handleSteerDeliveries : undefined}
          onHandoff={botMode || channelMode ? undefined : handleHandoff}
          onQuote={handleQuote}
        />
        {channelMode ? (
          <div className="group-composer is-channel-readonly" data-channel-readonly="true">
            {floatingRailNode}
            {(s.loadError || rp.bottomReadError.error) && (
              <p className="group-error" role="alert">
                {uiText(s.loadError || rp.bottomReadError.error)}
                {rp.bottomReadError.error && (
                  <button type="button" onClick={() => void rp.bottomReadError.acknowledge()}>{uiText('Retry')}</button>
                )}
              </p>
            )}
            <div className="channel-readonly-bar" role="status">
              <Icon name="megaphone" />
              <span>{uiText('Channel · Only publishers post here. Use a group or private chat to message them.')}</span>
            </div>
          </div>
        ) : (
          <GroupComposer
            ref={composerHandle}
            {...{ group, propStore, sessions, conversation, draftKey, draftSlot, topicId, topicUnavailable, botMode, drafts, names, messageToEdit, surfaceVisible, historyRef, historyByIdRef }}
            botProviderLabel={botAdapter?.providerLabel}
            botGroupMembers={botAdapter?.groupMembers}
            loadError={s.loadError}
            bottomReadErrorText={rp.bottomReadError.error}
            blockedFocus={overlayBlocked}
            composerElRef={composerProxy}
            sendingRef={s.sendingRef}
            prepareMessageSend={rp.prepareMessageSend}
            onAcknowledgeBottom={rp.bottomReadError.acknowledge}
            onOpenStickers={() => setStickersOpen(true)}
            onOpenCardComposer={setCardComposer}
            onStartEdit={setMessageToEdit}
            onClearEdit={() => setMessageToEdit(null)}
            onCancelEdit={() => setMessageToEdit(null)}
            onSavedEdit={handleSavedEdit}
            onSendStart={handleSendStart}
            onSendingChange={setSendingBusy}
            onOptimisticSend={s.handleOptimisticSend}
            onOptimisticResult={s.handleOptimisticResult}
            floatingRail={floatingRailNode}
          />
        )}
      </div>

      <GroupConversationModals
        {...{ surfaceVisible, botMode, channelMode, group, propStore, sessions, topicId, peekEmployeeId, threadId, stickersOpen, cardComposer, groupInfoOpen, editing, withdrawTarget, appearanceOpen, accessOpen, botAdapter, onPrivate }}
        withdrawBusy={ja.withdrawBusy}
        onSetPeekEmployee={setPeekEmployeeId}
        onCloseThread={() => setThreadId(null)}
        onCloseStickers={() => setStickersOpen(false)}
        onSelectSticker={(file) => composerHandle.current?.attachFiles([file])}
        onCloseCardComposer={() => setCardComposer(null)}
        onCloseGroupInfo={() => setGroupInfoOpen(null)}
        onOpenEditing={() => setEditing(true)}
        onCloseEditing={() => setEditing(false)}
        onSelectTopic={selectTopic}
        onCancelWithdraw={() => setWithdrawTarget(null)}
        onConfirmWithdraw={() => void ja.confirmWithdraw()}
        onCloseAppearance={() => setAppearanceOpen(false)}
        onCloseAccess={() => setAccessOpen(false)}
      />
    </div>
  )
}
