import { memo, useCallback, type MutableRefObject } from 'react'
import { SOURCE_VIEW_LABELS } from '../../../shared/message-source'
import { conversationKey } from '../../../shared/messenger'
import type { DirectSendArgs } from '../../../shared/direct-messages'
import { hasBuildApiMention } from '../../../shared/message-inline-format'
import type { Item, Session, Store, StoredSession } from '../../../shared/types'
import type { ViewState } from '../../../shared/view'
import { api } from '../api'
import { ChatDropOverlay } from '../chat/ChatDropOverlay'
import { ConversationSearch } from '../chat/ConversationSearch'
import { FloatingScrollDate } from '../chat/FloatingScrollDate'
import { MessageGalleryContext } from '../chat/MessageImage'
import { QuoteSelection } from '../chat/QuoteSelection'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { useEmployeeById } from '../state/appStore'
import '../styles/creation-forms.css'
import { AgentApproval } from './AgentApproval'
import { AgentWorkbenchHost, AgentWorkbenchToolbar } from './AgentWorkbenchHost'
import { PendingQuestions } from './ChatQuestions'
import { ConversationBody } from './ConversationBody'
import { MessageSelectionBar } from './MessageSelectionBar'
import { MessageHeader } from './MessageView'
import { PinnedMessages, SavedMessages } from './PinnedMessages'
import {
  composerDraftCache,
  PrivateComposer,
  type ComposerDraftCache,
  type PrivateComposerHandle,
} from './PrivateComposer'
import { PrivateTranscriptStage } from './PrivateTranscriptStage'
import {
  PrivateConversationModals,
  PrivateRuntimeSettingsSection,
} from './private/PrivateConversationModals'
import { usePrivateSessionLifecycle } from './private/usePrivateSessionLifecycle'

export { composerDraftCache, type ComposerDraftCache, type PrivateComposerHandle }

const wording = (english: string, chinese: string) => (interfaceLanguage() === 'en' ? english : chinese)

export type PrivateConversationProps = {
  employee: StoredSession
  liveSession?: Session
  /** @deprecated Consumes granular appStore selectors directly */
  store?: Store
  view: ViewState
  messageMode: boolean
  embeddedAgentConversation: boolean
  inMessageView: boolean
  viewedSessionRef: MutableRefObject<string | null>
  draftCachesRef: MutableRefObject<{ messages: ComposerDraftCache; work: ComposerDraftCache }>
  lastOpenedRef: MutableRefObject<Map<string, { sessionId: string; mode: 'messages' | 'conversation' }>>
  act: (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
  refresh: (full?: boolean, detail?: boolean, live?: boolean) => Promise<void>
  onClose: () => void
  onError: (message: string) => void
  onClearedSelection?: () => void
}

export const PrivateConversation = memo(function PrivateConversation({
  employee: propEmployee,
  liveSession,
  store: propStore,
  view,
  messageMode,
  embeddedAgentConversation,
  inMessageView,
  viewedSessionRef,
  draftCachesRef,
  lastOpenedRef,
  act,
  refresh,
  onClose,
  onError,
  onClearedSelection,
}: PrivateConversationProps) {
  useI18n()
  const subscribedEmployee = useEmployeeById(propStore ? undefined : propEmployee.id)
  const employee = propStore
    ? (propStore.sessions.find((card) => card.id === propEmployee.id) ?? propEmployee)
    : (subscribedEmployee ?? propEmployee)

  const state = usePrivateSessionLifecycle({
    employee,
    liveSession,
    propStore,
    view,
    messageMode,
    inMessageView,
    viewedSessionRef,
    lastOpenedRef,
    act,
    refresh,
    onClose,
  })

  const {
    messengerActions,
    messengerMeta,
    messengerUI,
    active,
    liveActive,
    setActiveId,
    deletingEmployee,
    setDeletingEmployee,
    opening,
    openError,
    openCard,
    returnToMessage,
    clearReturnToMessage,
    messageSettings,
    setMessageSettings,
    messageProfile,
    setMessageProfile,
    livePeekOpen,
    setLivePeekOpen,
    toggleLivePeek,
    openLivePeek,
    clearingPrivate,
    setClearingPrivate,
    migratingEmployee,
    setMigratingEmployee,
    messageSearch,
    setMessageSearch,
    hostInfo,
    awayFromLatest,
    setAwayFromLatest,
    unseenBelow,
    setUnseenBelow,
    menu,
    setMenu,
    transcript,
    surfaceVisible,
    messageViewport,
    transcriptScroll,
    composerHandleRef,
    readingKey,
    reading,
    privateMessages,
    privateIncoming,
    unreadEntry,
    privatePositioned,
    interruptPrivateEntry,
    editingEmployee,
    setEditingEmployee,
    scrollToLatestSmooth,
    revealMessage,
    openWorkspace,
    chooseReply,
    attachImage,
    authorNames,
    displayItems,
    searchItems,
    galleryValue,
    dateMarkers,
    bubbleGroups,
    quoteSources,
    privateBottomError,
    configure,
    availableModels,
    modelsLoadError,
    setModelsRetryTick,
    permissions,
    model,
    efforts,
    fastAvailable,
    modelLabel,
    work,
    canCompose,
    privateDrop,
    jumpingToReading,
  } = state

  const openSlashMenu = useCallback((next: typeof menu) => {
    if (messageMode && next) setMessageSettings(true)
    setMenu(next)
  }, [messageMode, setMenu, setMessageSettings])

  const retryMessage = useCallback(async (item: Extract<Item, { role: 'user' }>) => {
    // A quoted mention in a forwarded message must not become a new permission grant.
    if (hasBuildApiMention(item.text) && !item.capabilityGrants?.includes('build-api')) {
      throw Error(uiText('Forward the original message again to keep @Build-API as quoted text.'))
    }
    const args: DirectSendArgs = {
      employee: employee.id,
      clientMessageId: crypto.randomUUID(),
      retryMessageId: item.id,
      mode: 'enqueue',
      text: item.text,
      images: item.images,
      files: item.files?.map(file => file.path),
      layout: item.layout,
      capabilityGrants: item.capabilityGrants,
      replyTo: item.reply?.id,
      replyQuote: item.reply?.quote,
      replyConversation: item.reply?.conversation,
      replyTextOnly: !!(item.reply?.omittedImages || item.reply?.omittedFiles),
    }
    onError('')
    try {
      const result = await api.call<{ sent?: boolean }>('direct.send', args)
      if (!result || result.sent === false) throw Error(uiText('The request was not accepted.'))
    } finally {
      privateMessages.refresh()
    }
    await refresh(true, true).catch(error => onError(error.message))
  }, [employee.id, privateMessages.refresh, refresh, onError])

  const requestedBy =
    active.currentTask?.delegation?.requestedBy ??
    (active.currentTask as { requestedBy?: { kind: string; employeeId?: string } } | undefined)?.requestedBy

  return (
    <>
      <div
        className={
          messageMode
            ? `message-conversation ${messageSettings ? 'message-controls-open' : ''}`
            : `conversation-layer${embeddedAgentConversation ? ' message-agent-conversation' : ''}`
        }
      >
        {!messageMode && !embeddedAgentConversation && <div className="conversation-backdrop" onClick={onClose} />}
        <section
          className="conversation-dialog"
          role={messageMode || embeddedAgentConversation ? 'region' : 'dialog'}
          aria-modal={messageMode || embeddedAgentConversation ? undefined : !view.shared && !view.pluginId}
          aria-label={uiText('Conversation with {0}', [active.title])}
          data-dragging={privateDrop.dragging ? 'true' : undefined}
          {...privateDrop.dropProps}
        >
          <ChatDropOverlay active={privateDrop.dragging} targetName={active.title} />
          <main className="main session-main">
            <FloatingScrollDate scrollRef={transcript} active={messageMode} />
            {editingEmployee || view.tools ? null : messageMode ? (
              <MessageHeader
                employee={employee}
                session={liveActive}
                opening={opening}
                settings={messageSettings}
                search={messageSearch}
                peekOpen={livePeekOpen}
                onPeek={toggleLivePeek}
                onSearch={() => setMessageSearch(!messageSearch)}
                onFiles={() =>
                  messengerActions.setLibrary({
                    conversation: conversationKey('employee', employee.id),
                    filter: 'files',
                  })
                }
                onSettings={() => {
                  setMenu(null)
                  setMessageSettings(!messageSettings)
                }}
                onBack={() => void act('view.open', { kind: 'messages' })}
                onWorkspace={() => openWorkspace()}
                onProfile={() => setMessageProfile(!messageProfile)}
              />
            ) : (
              <AgentWorkbenchToolbar
                employee={employee}
                active={active}
                liveActive={liveActive}
                view={view}
                onClose={onClose}
                onEditEmployee={() => setEditingEmployee(true)}
                onOpenTools={() => void act('view.tools', { section: 'skills' })}
                onClone={() => void act('view.open', { kind: 'clone', employee: employee.id })}
                onMigrate={() => setMigratingEmployee(true)}
                onDelete={() => setDeletingEmployee(employee.id)}
              />
            )}
            {messageMode && (
              <MessageSelectionBar conversation={conversationKey('employee', employee.id)} messages={searchItems} />
            )}
            {messageMode && <PinnedMessages conversation={conversationKey('employee', employee.id)} />}
            {messageMode && <SavedMessages conversation={conversationKey('employee', employee.id)} />}
            {!!active.approvals?.length && (
              <div className="agent-requests">
                {active.approvals?.map((p) => (
                  <AgentApproval
                    key={p.id}
                    english={messageMode}
                    compact={messageMode}
                    approval={p}
                    onEnableFullAccess={
                      active.permissionMode !== 'bypassPermissions'
                        ? async () => {
                            await api.call('config.permission', { id: active.id, permissionMode: 'bypassPermissions' })
                          }
                        : undefined
                    }
                    respond={async (decision, answers, form) => {
                      await api.call('approval.respond', { id: active.id, requestId: p.id, decision, answers, form })
                      await refresh()
                    }}
                  />
                ))}
              </div>
            )}
            <AgentWorkbenchHost
              employee={employee}
              active={active}
              liveActive={liveActive}
              store={propStore}
              view={view}
              editingEmployee={editingEmployee}
              deletingEmployee={deletingEmployee}
              onCloseEditingEmployee={() => setEditingEmployee(false)}
              onCancelDelete={() => setDeletingEmployee(null)}
              onConfirmDelete={async (deleteWorkspace) => {
                await api.call('card.remove', { id: employee.id, deleteWorkspace })
                lastOpenedRef.current.delete(employee.id)
                setDeletingEmployee(null)
                setActiveId(null)
                onClearedSelection?.()
                await act('view.close')
              }}
              onToolsSection={(section) => void act('view.tools', { section })}
            >
              <ConversationBody
                messages={messageMode}
                settingsRevision={
                  propStore ? (propStore.revision ?? 0) + (propStore.preferencesRevision ?? 0) : undefined
                }
                explorerWidth={propStore?.preferences?.explorerWidth}
                explorerCollapsed={propStore?.preferences?.explorerCollapsed}
                explorerTreeCollapsed={propStore?.preferences?.explorerTreeCollapsed}
                terminalHeight={propStore?.preferences?.terminalHeight}
                onAttachImage={attachImage}
                key={'body-' + employee.id}
                employee={employee.id}
              >
                {openError && (employee.workspaceError || !liveActive) && (
                  <div className="conversation-repair" role="alert">
                    <span>{openError}</span>
                    {employee.workspaceError ? (
                      <button type="button" onClick={() => setEditingEmployee(true)}>
                        {wording('Workspace settings', '配置工作目录')}
                      </button>
                    ) : (
                      <button type="button" onClick={() => void openCard(employee, true)}>
                        {wording('Reconnect', '重试连接')}
                      </button>
                    )}
                    <button
                      type="button"
                      data-repair-clone="true"
                      onClick={() => void act('view.open', { kind: 'clone', employee: employee.id })}
                    >
                      {uiText('Clone employee')}
                    </button>
                  </div>
                )}

                <PrivateRuntimeSettingsSection
                  employee={employee}
                  active={active}
                  liveActive={liveActive}
                  opening={opening}
                  messageMode={messageMode}
                  messageSettings={messageSettings}
                  menu={menu}
                  hostInfo={hostInfo}
                  work={work}
                  availableModels={availableModels}
                  modelsLoadError={modelsLoadError}
                  modelLabel={modelLabel}
                  model={model}
                  permissions={permissions}
                  efforts={efforts}
                  fastAvailable={fastAvailable}
                  onSetMenu={setMenu}
                  onSetMessageSettings={setMessageSettings}
                  onSetMigratingEmployee={setMigratingEmployee}
                  onSetClearingPrivate={setClearingPrivate}
                  onRetryModels={() => setModelsRetryTick((tick) => tick + 1)}
                  onConfigure={configure}
                  onOpenFilesLibrary={(conv) => messengerActions.setLibrary({ conversation: conv, filter: 'files' })}
                  act={act}
                />

                {!messageMode && active.busy && active.currentTask && (
                  <div
                    className="task-provenance"
                    data-message-id={active.currentTask.messageId}
                    data-source-view={active.currentTask.sourceView}
                  >
                    {wording('Current task · From ', '当前任务 · 来自')}
                    {requestedBy?.kind === 'operator'
                      ? wording('You', '你')
                      : requestedBy?.kind === 'agent' && requestedBy.employeeId
                        ? (authorNames[requestedBy.employeeId] ?? uiText('Agent'))
                        : uiText('Agent')}
                    {active.currentTask.sourceView
                      ? ' · ' + uiText('Sent from {0} view', [uiText(SOURCE_VIEW_LABELS[active.currentTask.sourceView])])
                      : ''}
                    {active.currentTask.runId ? wording(' · Scheduled task', ' · 定时任务') : ''}
                  </div>
                )}
                {messageMode && (privateMessages.error || privateBottomError.error) && (
                  <div className="message-read-error" role="alert">
                    <span>{uiText(privateMessages.error || privateBottomError.error)}</span>
                    <button
                      type="button"
                      onClick={() =>
                        privateBottomError.error ? void privateBottomError.acknowledge() : privateMessages.refresh()
                      }
                    >
                      {uiText('Retry')}
                    </button>
                  </div>
                )}
                {messageMode && <PendingQuestions conversation={'employee:' + employee.id} />}
                {messageMode && (
                  <ConversationSearch
                    conversation={conversationKey('employee', employee.id)}
                    key={employee.id}
                    open={messageSearch}
                    onOpen={setMessageSearch}
                    items={searchItems}
                    transcript={transcript}
                    onReveal={revealMessage}
                    onNavigate={(gap) => {
                      transcriptScroll.current.follow = gap < 4
                      if (gap < 4) transcriptScroll.current.targetTop = transcript.current?.scrollTop
                      setAwayFromLatest(gap > 80)
                    }}
                  />
                )}
                <MessageGalleryContext.Provider value={galleryValue}>
                  <PrivateTranscriptStage
                    transcriptRef={transcript}
                    workReceiptEnabled={view.kind === 'conversation' && !messageProfile && !messengerUI.library && !editingEmployee && !view.tools}
                    viewportRef={messageViewport}
                    messageMode={messageMode}
                    readingKey={readingKey}
                    readingRestoring={reading.restoring}
                    privateMessagesReady={privateMessages.ready}
                    opening={opening}
                    jumpingToReading={jumpingToReading}
                    privatePositionedRef={privatePositioned}
                    transcriptScrollRef={transcriptScroll}
                    onRememberReading={reading.remember}
                    onLoadOlder={privateMessages.loadOlder}
                    onReachLatest={privateMessages.loadLatest}
                    hasNextBefore={!!privateMessages.nextBefore}
                    onInterruptEntry={interruptPrivateEntry}
                    onAwayFromLatest={setAwayFromLatest}
                    displayItems={displayItems}
                    active={active}
                    employee={employee}
                    liveActive={liveActive}
                    store={propStore}
                    dateMarkers={dateMarkers}
                    unreadEntry={unreadEntry}
                    hiddenMessages={messengerMeta.state.messages}
                    bubbleGroups={bubbleGroups}
                    chooseReply={chooseReply}
                    onRetry={retryMessage}
                    authorNames={authorNames}
                    privateIncoming={privateIncoming}
                  />
                </MessageGalleryContext.Provider>
                {messageMode && (
                  <QuoteSelection
                    container={transcript}
                    messages={quoteSources}
                    conversation={conversationKey('employee', employee.id)}
                    sourceTitle={employee.title}
                    identity={employee.id}
                    enabled={
                      messageMode &&
                      inMessageView &&
                      !editingEmployee &&
                      !view.tools &&
                      !messageProfile &&
                      !messageSettings &&
                      !livePeekOpen &&
                      !clearingPrivate &&
                      !deletingEmployee &&
                      !messengerUI.library &&
                      !messengerUI.forward &&
                      !messengerUI.replyTarget
                    }
                    onQuote={(id, quote) => {
                      const item = displayItems.find((entry) => entry.id === id)
                      if (item) chooseReply(item, quote)
                    }}
                  />
                )}
                <PrivateComposer
                  canCompose={canCompose}
                  employee={employee}
                  active={active}
                  liveActive={liveActive}
                  viewKind={view.kind}
                  viewEmployee={view.employee}
                  viewReturnToKind={view.returnTo?.kind}
                  messageMode={messageMode}
                  opening={opening}
                  displayItems={displayItems}
                  authorNames={authorNames}
                  draftCachesRef={draftCachesRef}
                  transcriptRef={transcript}
                  transcriptScrollRef={transcriptScroll}
                  privatePositionedRef={privatePositioned}
                  privateMessagesReady={privateMessages.ready}
                  privateMessagesRefresh={privateMessages.refresh}
                  privateBottomAcknowledge={privateBottomError.acknowledge}
                  awayFromLatest={awayFromLatest}
                  unseenBelow={unseenBelow}
                  returnToMessage={returnToMessage}
                  onClearReturnToMessage={clearReturnToMessage}
                  onAwayFromLatest={setAwayFromLatest}
                  onUnseenBelow={setUnseenBelow}
                  onInterruptEntry={interruptPrivateEntry}
                  onScrollToLatest={scrollToLatestSmooth}
                  onOpenWorkspace={openWorkspace}
                  onPeekEmployee={openLivePeek}
                  onSlashMenu={openSlashMenu}
                  act={act}
                  refresh={refresh}
                  onError={onError}
                  composerHandleRef={composerHandleRef}
                />
              </ConversationBody>
            </AgentWorkbenchHost>
          </main>
        </section>
      </div>
      <PrivateConversationModals
        employee={employee}
        active={active}
        liveActive={liveActive}
        propStore={propStore}
        hostInfo={hostInfo}
        surfaceVisible={surfaceVisible}
        messageMode={messageMode}
        livePeekOpen={livePeekOpen}
        messageProfile={messageProfile}
        clearingPrivate={clearingPrivate}
        migratingEmployee={migratingEmployee}
        onOpenWorkspace={openWorkspace}
        onCloseLivePeek={() => setLivePeekOpen(false)}
        onCloseMessageProfile={() => setMessageProfile(false)}
        onCloseClearingPrivate={() => setClearingPrivate(null)}
        onCloseMigratingEmployee={() => setMigratingEmployee(false)}
        onMigrated={() => {
          void refresh(true, false, true)
        }}
      />
    </>
  )
})
