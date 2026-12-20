import { Fragment, useCallback, type RefObject } from 'react'
import type { ChatGroupView, ChatMessage } from '../../../../shared/chat-groups'
import type { MessageQuote } from '../../../../shared/message-quotes'
import type { GalleryImage } from '../../../../shared/messenger'
import type { Store } from '../../../../shared/types'
import { MessageDate } from '../../chat/MessageActions'
import { MessageGalleryContext } from '../../chat/MessageImage'
import { MessageViewport, type MessageViewportHandle } from '../../chat/MessageViewport'
import { QuoteSelection } from '../../chat/QuoteSelection'
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../../chat/telegramRipple'
import { UnreadDivider } from '../../chat/UnreadDivider'
import { translate as uiText } from '../../i18n'
import type { ChannelFeedView } from '../channel-post-model'
import { EmployeePortrait } from '../EmployeePortrait'
import { GroupAvatar } from '../GroupAvatar'
import { Icon } from '../Icon'
import type { PublisherItem } from './BotChannelHeader'
import { BotChannelBoardGrid, BotChannelMessageCard } from './BotMessageRow'

export const BOT_CHANNEL_VIRTUALIZE_THRESHOLD = 24

const compactCount = (count: number) =>
  count >= 1000 ? `${(count / 1000).toFixed(count >= 10000 ? 0 : 1).replace(/\.0$/, '')}K` : String(count)

export function BotChannelFeedStage({
  isZh,
  group,
  store: _deprecatedStore,
  conversation,
  feedKey,
  view,
  filtered,
  readingKey,
  loading,
  older,
  before,
  query,
  savedOnly,
  selectedMembers,
  activeSinglePublisher,
  visibleMessages,
  newestFirstMessages,
  newestMessageId,
  firstUnreadId,
  savedIds,
  boardColumns,
  zoomValue,
  zoomIndicatorRef,
  galleryValue,
  quoteMessages,
  quoteEnabled,
  showJump,
  jumpUnread,
  feedRef,
  viewportRef,
  postsViewportRef,
  progressTrackRef,
  progressFillRef,
  scrollRafRef,
  followingRef,
  positionedRef,
  jumpingRef,
  onTakeReadingControl,
  onRememberReading,
  onSetAway,
  onLoadOlder,
  onClearAllFilters,
  onClearConversationFilter,
  onOpenDetail,
  onFilterAuthor,
  onPrivate,
  onWithdraw,
  onQuote,
  onResetZoom,
  onJumpToBottom,
}: {
  isZh: boolean
  group: ChatGroupView
  /** @deprecated Consumes appStore selectors directly */
  store?: Store
  conversation: string
  feedKey: string
  view: ChannelFeedView
  filtered: boolean
  readingKey: string
  loading: boolean
  older: boolean
  before: number | null
  query: string
  savedOnly: boolean
  selectedMembers: string[]
  activeSinglePublisher?: PublisherItem
  visibleMessages: ChatMessage[]
  newestFirstMessages: ChatMessage[]
  newestMessageId?: string
  firstUnreadId?: string
  savedIds: Set<string>
  boardColumns: number | null
  zoomValue: number
  zoomIndicatorRef: RefObject<HTMLButtonElement | null>
  galleryValue: { images: GalleryImage[]; history: { conversation: string } }
  quoteMessages: Array<{ id: string; source: string; authorName: string }>
  quoteEnabled: boolean
  showJump: boolean
  jumpUnread: number
  feedRef: RefObject<HTMLDivElement | null>
  viewportRef: RefObject<MessageViewportHandle | null>
  postsViewportRef: RefObject<MessageViewportHandle | null>
  progressTrackRef: RefObject<HTMLDivElement | null>
  progressFillRef: RefObject<HTMLSpanElement | null>
  scrollRafRef: RefObject<number>
  followingRef: RefObject<boolean>
  positionedRef: RefObject<boolean>
  jumpingRef: RefObject<boolean>
  onTakeReadingControl: () => void
  onRememberReading: () => void
  onSetAway: (away: boolean) => void
  onLoadOlder: () => void
  onClearAllFilters: () => void
  onClearConversationFilter: () => void
  onOpenDetail: (messageId: string) => void
  onFilterAuthor: (employeeId: string) => void
  onPrivate: (employeeId: string) => void
  onWithdraw: (message: ChatMessage) => void
  onQuote: (id: string, quote: MessageQuote) => void
  onResetZoom: () => void
  onJumpToBottom: () => void
}) {
  const hasFeedContent = visibleMessages.length > 0

  const renderChannelEntry = useCallback(
    (message: ChatMessage, index: number) => {
      const prev = index > 0 ? visibleMessages[index - 1] : undefined
      const showDate = !prev || new Date(prev.createdAt).toDateString() !== new Date(message.createdAt).toDateString()
      return (
        <Fragment key={message.id}>
          {showDate && <MessageDate value={message.createdAt} />}
          {message.id === firstUnreadId && (
            <div data-channel-unread={message.id}>
              <UnreadDivider />
            </div>
          )}
          <div className="channel-news-item" data-chat-item={message.id} data-post-time={message.createdAt}>
            <BotChannelMessageCard
              message={message}
              group={group}
              conversation={conversation}
              isNewest={message.id === newestMessageId}
              onFilterAuthor={onFilterAuthor}
              onPrivate={onPrivate}
              onWithdraw={onWithdraw}
            />
          </div>
        </Fragment>
      )
    },
    [visibleMessages, firstUnreadId, group, conversation, newestMessageId, onFilterAuthor, onPrivate, onWithdraw],
  )

  const renderPostsEntry = useCallback(
    (message: ChatMessage) => (
      <div className="channel-posts-item" data-chat-item={message.id} key={message.id}>
        <BotChannelMessageCard
          postMode
          message={message}
          group={group}
          conversation={conversation}
          isNewest={message.id === newestMessageId}
          onFilterAuthor={onFilterAuthor}
          onPrivate={onPrivate}
          onWithdraw={onWithdraw}
        />
      </div>
    ),
    [group, conversation, newestMessageId, onFilterAuthor, onPrivate, onWithdraw],
  )

  return (
    <>
      <MessageGalleryContext.Provider value={galleryValue}>
        <div
          ref={feedRef}
          className={
            'channel-feed ' +
            (view === 'board'
              ? 'channel-post-feed'
              : view === 'posts'
                ? 'channel-posts-timeline-feed'
                : 'channel-timeline group-transcript')
          }
          data-reading-key={!filtered ? readingKey : undefined}
          data-top-aligned={view === 'conversation' && (filtered || visibleMessages.length <= 2) ? 'true' : undefined}
          data-filtered={view === 'conversation' && filtered ? 'true' : undefined}
          tabIndex={0}
          aria-label={uiText('Channel messages')}
          aria-busy={loading}
          onPointerDown={onTakeReadingControl}
          onTouchMove={(event) => {
            if (event.touches.length === 1) onTakeReadingControl()
          }}
          onKeyDown={(event) => {
            if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) {
              onTakeReadingControl()
              if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) followingRef.current = false
              else if (event.key === 'End') followingRef.current = true
            }
          }}
          onWheel={(event) => {
            if (event.ctrlKey) return
            if (event.deltaY) {
              onTakeReadingControl()
              if (view === 'conversation' && event.deltaY < 0) {
                followingRef.current = false
                if ((feedRef.current?.scrollTop ?? Infinity) < 120 && before && !older) onLoadOlder()
              }
            }
          }}
          onScroll={() => {
            if (scrollRafRef.current) return
            scrollRafRef.current = requestAnimationFrame(() => {
              scrollRafRef.current = 0
              const el = feedRef.current
              if (!el) return
              const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
              if (progressTrackRef.current && progressFillRef.current) {
                const active = maxScroll > 120 && el.scrollTop > 10
                progressTrackRef.current.dataset.active = active ? 'true' : 'false'
                if (active) {
                  progressFillRef.current.style.transform = `scaleX(${Math.min(1, Math.max(0, el.scrollTop / maxScroll))})`
                }
              }
              if (el.dataset.channelZooming) return
              const gap = maxScroll - el.scrollTop
              if (view === 'conversation') {
                if (positionedRef.current && !jumpingRef.current) followingRef.current = gap < 5
                onSetAway(gap > 80)
                onRememberReading()
                if (el.scrollTop < 120 && before && !older) onLoadOlder()
              } else {
                onSetAway(gap > 80)
                onRememberReading()
              }
            })
          }}
        >
          {!hasFeedContent && (
            <div className="channel-feed-empty hub-empty-state">
              {activeSinglePublisher ? (
                <span className="bot-channel-empty-avatar">
                  <EmployeePortrait
                    employeeId={activeSinglePublisher.id}
                    avatar={
                      activeSinglePublisher.card?.avatar ??
                      (activeSinglePublisher.card?.engine === 'codex' ? 'robot' : 'cat')
                    }
                    color={activeSinglePublisher.card?.color}
                    large
                  />
                </span>
              ) : (
                <GroupAvatar group={group} large />
              )}
              <h2>
                {loading
                  ? uiText('Loading posts…')
                  : query
                    ? uiText('No matching posts')
                    : savedOnly
                      ? uiText('No saved posts yet')
                      : activeSinglePublisher
                        ? isZh
                          ? `${activeSinglePublisher.title} 暂无发布`
                          : `No posts from ${activeSinglePublisher.title} yet`
                        : uiText('Welcome to {0}', [group.name])}
              </h2>
              <p>
                {query
                  ? uiText('Try another phrase.')
                  : savedOnly
                    ? uiText('Bookmark a post to keep it here.')
                    : uiText(
                        group.details?.messagePolicy?.employeeMessages === 'everyone'
                          ? 'Channel · Publishers post independently and can read each other’s published messages'
                          : 'Channel · Publishers post independently without seeing each other’s messages',
                      )}
              </p>
              {!loading && (selectedMembers.length > 0 || query || savedOnly) && (
                <button type="button" onClick={onClearAllFilters}>
                  <Icon name="arrow-left" />
                  {uiText('Show all posts')}
                </button>
              )}
            </div>
          )}

          {hasFeedContent && (
            <div className="channel-zoom-sizer">
              <div className="channel-zoom-stage">
                {view === 'conversation' && before && (
                  <div className="channel-earlier">
                    <button className="channel-load-more" disabled={loading || older} onClick={onLoadOlder}>
                      {older ? uiText('Loading…') : uiText('Load earlier messages')}
                    </button>
                  </div>
                )}

                {view === 'posts' && (
                  <div className="channel-posts-timeline">
                    <MessageViewport
                      items={newestFirstMessages}
                      scrollRef={feedRef}
                      apiRef={postsViewportRef}
                      enabled
                      contentScale={zoomValue}
                      renderAllBelow={BOT_CHANNEL_VIRTUALIZE_THRESHOLD}
                      following={() => false}
                      onProgrammaticScroll={() => {}}
                      renderItem={renderPostsEntry}
                    />
                    <div className="channel-posts-sentinel">
                      {older ? (
                        <span>{uiText('Loading…')}</span>
                      ) : before ? (
                        <button type="button" onClick={onLoadOlder}>
                          {uiText('Load more posts')}
                        </button>
                      ) : (
                        <span>{uiText('You are all caught up.')}</span>
                      )}
                    </div>
                  </div>
                )}

                {view === 'board' && (
                  <>
                    <BotChannelBoardGrid
                      messages={visibleMessages}
                      group={group}
                      conversation={conversation}
                      savedIds={savedIds}
                      columns={boardColumns}
                      scrollRef={feedRef}
                      onOpen={(msg) => onOpenDetail(msg.id)}
                      onFilterAuthor={onFilterAuthor}
                    />
                    {before && (
                      <button className="channel-load-more" disabled={loading || older} onClick={onLoadOlder}>
                        {older ? uiText('Loading…') : uiText('Load earlier messages')}
                      </button>
                    )}
                  </>
                )}

                {view === 'conversation' && (
                  <MessageViewport
                    items={visibleMessages}
                    scrollRef={feedRef}
                    apiRef={viewportRef}
                    enabled={view === 'conversation'}
                    contentScale={zoomValue}
                    renderAllBelow={BOT_CHANNEL_VIRTUALIZE_THRESHOLD}
                    following={() => followingRef.current}
                    onProgrammaticScroll={() => {}}
                    renderItem={renderChannelEntry}
                  />
                )}
              </div>
            </div>
          )}
        </div>
      </MessageGalleryContext.Provider>

      <QuoteSelection
        container={feedRef}
        messages={quoteMessages}
        conversation={conversation}
        sourceTitle={group.name}
        identity={feedKey + ':' + view}
        enabled={quoteEnabled}
        onQuote={onQuote}
      />

      <button
        ref={zoomIndicatorRef}
        hidden
        type="button"
        className="channel-zoom-indicator"
        title={uiText('Reset posts size')}
        onClick={onResetZoom}
      />

      <div
        className="channel-reader-controls"
        hidden={!hasFeedContent && !(view === 'conversation' && filtered)}
        onPointerDownCapture={(event) => handleTelegramRipplePointerDown(event, '.channel-jump-latest')}
        onClickCapture={(event) => handleTelegramRippleClick(event, '.channel-jump-latest')}
      >
        <button
          className="channel-jump-latest"
          data-visible={showJump ? 'true' : 'false'}
          aria-hidden={!showJump || undefined}
          tabIndex={showJump ? 0 : -1}
          disabled={!showJump}
          aria-label={uiText(view === 'conversation' ? 'Latest messages' : 'Scroll to bottom')}
          title={uiText(view === 'conversation' ? 'Latest messages' : 'Scroll to bottom')}
          onClick={onJumpToBottom}
        >
          {view === 'conversation' && jumpUnread > 0 && (
            <span className="channel-jump-badge" aria-hidden="true">
              {compactCount(jumpUnread)}
            </span>
          )}
          <Icon name="arrow-down" />
        </button>
        {view === 'conversation' && filtered && (
          <div className="channel-filter-note">
            <button onClick={onClearConversationFilter}>
              <Icon name="arrow-left" />
              {uiText('Back to channel conversation')}
            </button>
          </div>
        )}
      </div>
    </>
  )
}
