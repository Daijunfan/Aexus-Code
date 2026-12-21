import { useMemo, type MutableRefObject, type ReactNode } from 'react'
import type { ChatGroupView, ChatMessage } from '../../../../shared/chat-groups'
import type { MessageQuote } from '../../../../shared/message-quotes'
import { messageKey } from '../../../../shared/messenger'
import type { Store } from '../../../../shared/types'
import { api } from '../../api'
import { ConversationSearch } from '../../chat/ConversationSearch'
import { MessageBubbleTail } from '../../chat/MessageBubbleTail'
import { MessageGalleryContext } from '../../chat/MessageImage'
import type { messageGroups } from '../../chat/messagePresentation'
import type { DeliveryMemberInfo } from '../../chat/MessageReceipt'
import { MessageRichBody } from '../../chat/MessageRichBody'
import { MessageViewport, type MessageViewportHandle } from '../../chat/MessageViewport'
import { QuoteSelection, type QuoteSelectionMessage } from '../../chat/QuoteSelection'
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../../chat/telegramRipple'
import type { useReadingPosition } from '../../chat/useReadingPosition'
import { interfaceLanguage, translate as uiText } from '../../i18n'
import { Icon } from '../Icon'
import type { MessengerActions, MessengerMeta, MessengerUI } from '../useMessenger'
import type { BotConversationAdapter } from './GroupConversationHeader'
import type { LiveBotStreamState } from './groupHistoryCache'
import { GroupMessageRow } from './GroupMessageRow'

// Prefer remote turn IDs. Older providers only expose conversation order.
export function botReplyTargets(history: ChatMessage[], isReply: (m: ChatMessage) => boolean, streaming: boolean) {
  const turns = new Map<string, string>()
  const received = new Set<string>()
  let latest: ChatMessage | undefined
  for (const message of history) {
    const turn = message.bot?.turnId
    if (message.bot?.delivery) {
      latest = message
      if (turn) turns.set(turn, message.id)
    } else if (isReply(message)) {
      const target = (turn && turns.get(turn)) || (!turn || !latest?.bot?.turnId ? latest?.id : undefined)
      if (target) received.add(target)
    }
  }
  if (streaming && latest && !latest.bot?.stoppedAt) received.add(latest.id)
  return received
}

export function GroupFloatingRail({
  group,
  conversation,
  botWaiting,
  bot,
  botAdapter,
  hasLiveBotReply,
  liveBotStream,
  returnToMessage,
  awayFromLatest,
  unseenBelow,
  ui,
  actions,
  onStopBotGenerating,
  onClearReturnToMessage,
  onJumpToLatest,
}: {
  group: ChatGroupView
  conversation: string
  botWaiting: boolean
  bot: ChatGroupView['bot']
  botAdapter?: BotConversationAdapter
  hasLiveBotReply: boolean
  liveBotStream: LiveBotStreamState | null
  returnToMessage?: string
  awayFromLatest: boolean
  unseenBelow: number
  ui: MessengerUI
  actions: MessengerActions
  onStopBotGenerating: () => void
  onClearReturnToMessage: () => void
  onJumpToLatest: () => void
}) {
  return (
    <div
      className="composer-floating-rail"
      onPointerDownCapture={(event) => handleTelegramRipplePointerDown(event, '.message-jump-latest, .live-presence-pill')}
      onClickCapture={(event) => handleTelegramRippleClick(event, '.message-jump-latest, .live-presence-pill')}
    >
      {botWaiting && bot && botAdapter ? (
        <>
          {!hasLiveBotReply &&
            botAdapter.renderPresence(bot, {
              activeAgentId: liveBotStream?.activeAgentId || bot.activeGroupMemberId,
              authorName: liveBotStream?.authorName,
              activity: liveBotStream?.activity ?? bot.liveActivity,
              liveState: liveBotStream?.liveState ?? bot.liveState,
            })}
          <button
            type="button"
            className="message-jump-latest bot-stop-btn"
            data-bot-stop-generating="true"
            onClick={() => {
              onStopBotGenerating()
              void api.call('bot.stop', { id: group.id }).catch(() => {})
            }}
          >
            <Icon name="debug-stop" />
            <span>{interfaceLanguage() === 'zh-CN' ? '停止生成' : 'Stop'}</span>
          </button>
        </>
      ) : null}
      {ui.navigationReturn?.viewing === conversation ? (
        <button
          className="message-jump-latest message-return-reply"
          onClick={() => void actions.navigate(ui.navigationReturn!.from, undefined, conversation)}
        >
          <Icon name="arrow-left" /> {uiText('Back to reply')}
        </button>
      ) : returnToMessage ? (
        <button
          className="message-jump-latest message-return-reply"
          onClick={() => {
            actions.setJump({ conversation, id: returnToMessage })
            onClearReturnToMessage()
          }}
        >
          <Icon name="arrow-left" /> {uiText('Back to reply')}
        </button>
      ) : (
        <button
          className="message-jump-latest"
          data-visible={awayFromLatest ? 'true' : 'false'}
          aria-hidden={!awayFromLatest || undefined}
          tabIndex={awayFromLatest ? 0 : -1}
          disabled={!awayFromLatest}
          data-has-unread={unseenBelow > 0 ? 'true' : undefined}
          onClick={onJumpToLatest}
        >
          <Icon name="arrow-down" />
          <span>{uiText('Latest messages')}</span>
          {unseenBelow > 0 && (
            <span className="message-jump-badge" aria-hidden="true">
              {unseenBelow > 99 ? '99+' : unseenBelow}
            </span>
          )}
        </button>
      )}
    </div>
  )
}

export function GroupTranscriptStage({
  group,
  propStore,
  scopeKey,
  topicId,
  conversation,
  draftKey,
  channelMode,
  botMode,
  bot,
  botAdapter,
  search,
  onSetSearch,
  searchItems,
  transcript,
  viewport,
  follow,
  scrollTarget,
  positioned,
  conversationJump,
  reading,
  loading,
  older,
  before,
  unreadAfter,
  firstUnread,
  history,
  combinedHistory,
  displayedHistory,
  historyById,
  filterActive,
  liveBotStream,
  galleryValue,
  bubbleGroups,
  selecting,
  selectedIds,
  newestId,
  names,
  profile,
  sendingBusy,
  messageToEdit,
  quoteMessages,
  quoteEnabled,
  deliveryMembers,
  memberName,
  meta,
  renderGroupOrBotAvatar,
  renderBotAuthorAvatar,
  isBotReply,
  onInterruptGroupJump,
  onSetAwayFromLatest,
  onLoadOlder,
  onClearFilters,
  onUnhide,
  onToggleSelection,
  onNavigateReply,
  onJumpReply,
  onOpenThread,
  onWithdraw,
  onChooseReply,
  onStartEdit,
  onPrivate,
  onPeekEmployee,
  onRetryDeliveries,
  onReassignDelivery,
  onSteerDeliveries,
  onHandoff,
  onQuote,
}: {
  group: ChatGroupView
  propStore?: Store
  scopeKey: string
  topicId: string
  conversation: string
  draftKey: string
  channelMode: boolean
  botMode: boolean
  bot: ChatGroupView['bot']
  botAdapter?: BotConversationAdapter
  search: boolean
  onSetSearch: (open: boolean) => void
  searchItems: Array<{ id: string; text: string; images?: string[] }>
  transcript: MutableRefObject<HTMLDivElement | null>
  viewport: MutableRefObject<MessageViewportHandle | null>
  follow: MutableRefObject<boolean>
  scrollTarget: MutableRefObject<number | null>
  positioned: MutableRefObject<boolean>
  conversationJump: unknown
  reading: ReturnType<typeof useReadingPosition>
  loading: boolean
  older: boolean
  before: number | null
  unreadAfter: number | null
  firstUnread?: string
  history: ChatMessage[]
  combinedHistory: ChatMessage[]
  displayedHistory: ChatMessage[]
  historyById: Map<string, ChatMessage>
  filterActive: boolean
  liveBotStream: LiveBotStreamState | null
  galleryValue: { images: any[]; history: { conversation: string } }
  bubbleGroups: ReturnType<typeof messageGroups>
  selecting: boolean
  selectedIds: Set<string>
  newestId?: string
  names: Record<string, string>
  profile: MessengerMeta['state']['profile']
  sendingBusy: boolean
  messageToEdit: ChatMessage | null
  quoteMessages: QuoteSelectionMessage[]
  quoteEnabled: boolean
  deliveryMembers: DeliveryMemberInfo[]
  memberName: (id: string) => string
  meta: MessengerMeta
  renderGroupOrBotAvatar: (large?: boolean) => ReactNode
  renderBotAuthorAvatar?: (opts?: {
    authorAgentId?: string
    authorName?: string
    state?: 'idle' | 'working' | 'responding'
  }) => ReactNode
  isBotReply: (message: ChatMessage) => boolean
  onInterruptGroupJump: () => void
  onSetAwayFromLatest: (v: boolean) => void
  onLoadOlder: () => void
  onClearFilters: () => void
  onUnhide: (id: string) => void
  onToggleSelection: (id: string) => void
  onNavigateReply: (reply: NonNullable<ChatMessage['reply']>, messageId: string) => void
  onJumpReply: (message: ChatMessage) => void
  onOpenThread: (id: string) => void
  onWithdraw: (message: ChatMessage) => void
  onChooseReply: (message: ChatMessage) => void
  onStartEdit: (message: ChatMessage) => void
  onPrivate: (id: string) => void
  onPeekEmployee: (id: string) => void
  onRetryDeliveries: (messageId: string, employeeIds: string[]) => Promise<void>
  onReassignDelivery: (messageId: string, fromEmployeeId: string, toEmployeeId: string) => Promise<void>
  onSteerDeliveries?: (
    messageId: string,
    employeeIds?: string[],
  ) => Promise<{ steeredEmployeeIds: string[]; skipped?: { employeeId: string; reason: string }[] }>
  onHandoff?: (message: ChatMessage) => void
  onQuote: (id: string, quote: MessageQuote) => void
}) {
  const streaming = !!liveBotStream?.text || liveBotStream?.liveState === 'streaming'
  const replied = useMemo(() => botMode ? botReplyTargets(combinedHistory, isBotReply, streaming) : null,
    [botMode, combinedHistory, isBotReply, streaming])
  return (
    <>
      <ConversationSearch
        key={scopeKey}
        topicId={topicId !== 'all' ? topicId : undefined}
        conversation={conversation}
        open={search}
        onOpen={onSetSearch}
        items={searchItems}
        transcript={transcript}
        onReveal={async (id, signal) => {
          follow.current = false
          return (await viewport.current?.scrollToMessage(id, { block: 'center', signal })) ?? null
        }}
        onNavigate={(gap) => {
          follow.current = gap < 5
          if (gap < 5) scrollTarget.current = transcript.current?.scrollTop ?? null
          onSetAwayFromLatest(gap > 80)
        }}
      />
      <MessageGalleryContext.Provider value={galleryValue}>
        <div
          className="group-transcript"
          data-reading-key={draftKey}
          aria-busy={loading || reading.restoring}
          ref={transcript}
          tabIndex={0}
          onPointerDown={(event) => {
            if (
              (event.target as Element | null)?.closest(
                'button, a, input, textarea, select, [role="button"], .message-actions, .message-annotations, .message-photo, .group-reply-link, .group-thread-link',
              )
            ) {
              return
            }
            follow.current = false
            onInterruptGroupJump()
          }}
          onTouchStart={() => {
            follow.current = false
            onInterruptGroupJump()
          }}
          onKeyDown={(event) => {
            if (
              ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key) &&
              !(event.target as Element).closest('input,textarea,[contenteditable=true]')
            ) {
              if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) follow.current = false
              else if (event.key === 'End') follow.current = true
              onInterruptGroupJump()
            }
          }}
          aria-label={uiText('Group messages')}
          onScroll={(event) => {
            const el = event.currentTarget
            const gap = el.scrollHeight - el.clientHeight - el.scrollTop
            if (
              !reading.restoring &&
              !conversationJump &&
              positioned.current &&
              Math.abs(el.scrollTop - (scrollTarget.current ?? -Infinity)) > 1
            ) {
              follow.current = gap < 5
            }
            if (gap < 5 && follow.current) scrollTarget.current = el.scrollTop
            onSetAwayFromLatest(!follow.current && gap > 80)
            reading.remember()
          }}
          onWheel={(event) => {
            onInterruptGroupJump()
            if (event.deltaY < 0) follow.current = false
          }}
        >
          {before && (
            <button className="group-load-older" disabled={older} onClick={onLoadOlder}>
              {older ? uiText('Loading…') : uiText('Load earlier messages')}
            </button>
          )}
          {!combinedHistory.length && !liveBotStream && (
            <div className="group-empty">
              {renderGroupOrBotAvatar(true)}
              <h2>{loading ? uiText('Loading conversation…') : uiText('Welcome to {0}', [group.name])}</h2>
              <p>
                {botMode ? (
                  uiText('No messages yet. Send a message to start.')
                ) : channelMode ? (
                  uiText(
                    group.details?.messagePolicy?.employeeMessages === 'everyone'
                      ? 'Channel · Publishers post independently and can read each other’s published messages'
                      : 'Channel · Publishers post independently without seeing each other’s messages',
                  )
                ) : (
                  <>
                    {uiText('Share an update, ask a question, or mention a teammate.')}{' '}
                    {uiText('Everyone stays informed. Reply or @mention to address someone.')}
                  </>
                )}
              </p>
            </div>
          )}
          {combinedHistory.length > 0 && filterActive && !displayedHistory.length && (
            <div className="group-filter-empty">
              <p>{uiText('No matching messages')}</p>
              <button type="button" className="group-filter-chip is-active" onClick={onClearFilters}>
                {uiText('Clear filter')}
              </button>
            </div>
          )}
          <MessageViewport
            key={scopeKey}
            items={displayedHistory}
            scrollRef={transcript}
            apiRef={viewport}
            renderAllBelow={24}
            following={() => follow.current}
            onProgrammaticScroll={(top) => {
              scrollTarget.current = top
              const el = transcript.current
              if (el) onSetAwayFromLatest(!follow.current && el.scrollHeight - el.clientHeight - el.scrollTop > 80)
              reading.remember()
            }}
            renderItem={(message, index) => {
              const msgHidden = !!meta.state.messages[messageKey(conversation, message.id)]?.hidden
              const showDate =
                !index ||
                new Date(displayedHistory[index - 1].createdAt).toDateString() !==
                  new Date(message.createdAt).toDateString()
              const replyTargetMessage = message.replyTo ? historyById.get(message.replyTo) : undefined
              return (
                <GroupMessageRow
                  key={message.id}
                  message={message}
                  group={group}
                  propStore={propStore}
                  conversation={conversation}
                  botMode={botMode}
                  bot={bot}
                  botAuthorName={
                    botMode && bot
                      ? (botAdapter?.resolveAuthorName?.(bot, {
                          authorAgentId: message.bot?.authorAgentId,
                          authorName: message.authorName,
                        }) ?? (bot.kind === 'private' ? group.name : message.authorName))
                      : undefined
                  }
                  renderBotAuthorAvatar={renderBotAuthorAvatar}
                  renderBotRowNotice={botAdapter?.renderRowNotice}
                  botReplied={replied?.has(message.id)}
                  isBotReplyFlag={botMode ? isBotReply(message) : message.author.kind === 'agent'}
                  bubbleGroup={bubbleGroups.get(message.id)}
                  hidden={msgHidden}
                  selecting={selecting}
                  selected={selectedIds.has(message.id)}
                  isNewest={message.id === newestId}
                  showDate={showDate}
                  isFirstUnread={message.id === firstUnread}
                  hasEarlierUnread={
                    before !== null && unreadAfter !== null && !!history[0] && history[0].sequence > unreadAfter + 1
                  }
                  older={older}
                  replyTargetMessage={replyTargetMessage}
                  names={names}
                  profile={profile}
                  canEdit={!channelMode && !sendingBusy && !messageToEdit}
                  canReply={!channelMode && !messageToEdit}
                  onLoadOlder={onLoadOlder}
                  onUnhide={onUnhide}
                  onToggleSelection={onToggleSelection}
                  onNavigateReply={onNavigateReply}
                  onJumpReply={onJumpReply}
                  onOpenThread={onOpenThread}
                  onWithdraw={onWithdraw}
                  onChooseReply={onChooseReply}
                  onStartEdit={onStartEdit}
                  onPrivate={onPrivate}
                  onPeekEmployee={onPeekEmployee}
                  deliveryMembers={deliveryMembers}
                  memberName={memberName}
                  onRetryDeliveries={onRetryDeliveries}
                  onReassignDelivery={onReassignDelivery}
                  onSteerDeliveries={onSteerDeliveries}
                  onHandoff={onHandoff}
                />
              )
            }}
          />
          {botMode && liveBotStream && liveBotStream.text && (
            <div className="group-message-row is-incoming is-live-stream" data-bot-live-stream="true">
              {renderBotAuthorAvatar?.({
                authorAgentId: liveBotStream.activeAgentId,
                authorName: liveBotStream.authorName,
                state: 'responding',
              })}
              <article className="group-message from-employee is-streaming">
                <MessageBubbleTail />
                <div className="group-message-heading">
                  <strong>
                    {bot && botAdapter?.resolveAuthorName
                      ? botAdapter.resolveAuthorName(bot, {
                          authorAgentId: liveBotStream.activeAgentId,
                          authorName: liveBotStream.authorName,
                        })
                      : bot?.kind === 'private'
                        ? group.name
                        : liveBotStream.authorName || botAdapter?.providerLabel}
                  </strong>
                  <span className="chats-streaming-dot" aria-hidden="true" />
                </div>
                <MessageRichBody group={group.id} text={liveBotStream.text} paths={[]} />
              </article>
            </div>
          )}
        </div>
      </MessageGalleryContext.Provider>
      {!messageToEdit && (
        <QuoteSelection
          container={transcript}
          messages={quoteMessages}
          conversation={conversation}
          sourceTitle={group.name}
          identity={group.id}
          enabled={quoteEnabled}
          onQuote={onQuote}
        />
      )}
    </>
  )
}
