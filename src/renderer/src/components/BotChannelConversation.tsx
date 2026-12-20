import { memo, useRef } from 'react'
import type { ChatGroupView } from '../../../shared/chat-groups'
import type { CloudHost } from '../../../shared/remote'
import type { Session, Store } from '../../../shared/types'
import { FloatingScrollDate } from '../chat/FloatingScrollDate'
import type { MessageViewportHandle } from '../chat/MessageViewport'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import '../styles/channel-discussion.css'
import '../styles/channel-posts.css'
import '../styles/channels.css'
import '../styles/group-message-layout.css'
import { BotChannelFeedStage } from './bots/BotChannelFeedStage'
import { BotChannelHeader } from './bots/BotChannelHeader'
import { BotChannelModals } from './bots/BotChannelModals'
import { BotChannelCoverImage, getCoverImageObserverState } from './bots/BotCoverImage'
import { useBotChannelFeed } from './bots/useBotChannelFeed'
import { useCatalog } from './useCatalog'

export { BotChannelCoverImage, getCoverImageObserverState }

export const BotChannelConversation = memo(function BotChannelConversation({
  group,
  store: _deprecatedStore,
  sessions: propSessions,
  onBack,
  onPrivate,
}: {
  group: ChatGroupView
  /** @deprecated Consumes appStore selectors directly */
  store?: Store
  /** @deprecated Consumes sessionStore selectors directly */
  sessions?: Session[]
  onBack: () => void
  onPrivate: (employeeId: string) => void
}) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'

  const sectionRef = useRef<HTMLElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const optionsButton = useRef<HTMLButtonElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const feedRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<MessageViewportHandle | null>(null)
  const postsViewportRef = useRef<MessageViewportHandle | null>(null)
  const progressTrack = useRef<HTMLDivElement>(null)
  const progressFill = useRef<HTMLSpanElement>(null)
  const scrollRaf = useRef(0)

  const { value: hosts } = useCatalog<CloudHost>(
    'host.list',
    group.storage?.kind === 'remote',
    (event) => event.channel === 'store:changed' || event.channel === 'hosts:changed',
  )
  const remoteHostName =
    group.storage?.kind === 'remote' && group.storage.hostId
      ? hosts.find((h) => h.id === group.storage?.hostId)?.name || group.storage.hostId
      : undefined

  const feed = useBotChannelFeed({
    group,
    isZh,
    propSessions,
    sectionRef,
    headerRef,
    searchInputRef: searchInput,
    feedRef,
    viewportRef,
    postsViewportRef,
    onPrivate,
  })

  return (
    <section
      ref={sectionRef}
      className="message-conversation channel-conversation bot-channel-conversation"
      data-channel-triage-root="true"
      data-channel-id={group.id}
      data-bot-channel-id={group.id}
      data-feed-view={feed.view}
      aria-label={uiText('Channel {0}', [group.name])}
    >
      <FloatingScrollDate scrollRef={feedRef} active={feed.view === 'conversation'} className="is-channel" />

      <BotChannelHeader
        headerRef={headerRef}
        optionsButtonRef={optionsButton}
        searchInputRef={searchInput}
        progressTrackRef={progressTrack}
        progressFillRef={progressFill}
        group={group}
        hosts={hosts}
        remoteHostName={remoteHostName}
        activeSinglePublisher={feed.activeSinglePublisher}
        publishers={feed.publishers}
        workingPublishers={feed.workingPublishers}
        shownPosts={feed.shownPosts}
        view={feed.view}
        boardColumns={feed.boardColumns}
        searching={feed.searching}
        savedOnly={feed.savedOnly}
        optionsOpen={Boolean(feed.options)}
        refreshing={feed.refreshing}
        input={feed.input}
        errorText={feed.loadError || feed.bottomReadError.error}
        selectedMembers={feed.selectedMembers}
        onBack={onBack}
        onAvatarOpen={() => {
          if (feed.activeSinglePublisher?.card) onPrivate(feed.activeSinglePublisher.id)
          else feed.setGroupInfoOpen('overview')
        }}
        onPeekWorking={feed.setPeekEmployeeId}
        onChangeView={feed.changeView}
        onChangeBoardColumns={feed.changeBoardColumns}
        onToggleSearch={() => (feed.searching ? feed.closeSearch() : feed.setSearching(true))}
        onCloseSearch={feed.closeSearch}
        onToggleSavedOnly={() => {
          const next = !feed.savedOnly
          feed.setSavedOnly(next)
          feed.following.current = !next
          if (next && feedRef.current) feedRef.current.scrollTop = 0
        }}
        onToggleOptions={feed.setOptions}
        onChooseMembers={(ids) => feed.chooseMembers(ids)}
        onToggleAllMembers={feed.toggleAllMembers}
        onPublisherAvatarClick={feed.handlePublisherAvatarClick}
        onInputChange={(val) => {
          feed.setInput(val)
          feed.following.current = !val.trim()
          if (val.trim() && feedRef.current) feedRef.current.scrollTop = 0
        }}
        onRetryLoad={() => void feed.fetchHistory()}
      />

      <BotChannelFeedStage
        isZh={isZh}
        group={group}
        conversation={feed.conversation}
        feedKey={feed.feedKey}
        view={feed.view}
        filtered={feed.filtered}
        readingKey={feed.readingKey}
        loading={feed.loading}
        older={feed.older}
        before={feed.before}
        query={feed.query}
        savedOnly={feed.savedOnly}
        selectedMembers={feed.selectedMembers}
        activeSinglePublisher={feed.activeSinglePublisher}
        visibleMessages={feed.visibleMessages}
        newestFirstMessages={feed.newestFirstMessages}
        newestMessageId={feed.newestMessage?.id}
        firstUnreadId={feed.firstUnreadId}
        savedIds={feed.savedIds}
        boardColumns={feed.boardColumns}
        zoomValue={feed.zoom.value}
        zoomIndicatorRef={feed.zoom.indicator}
        galleryValue={feed.galleryValue}
        quoteMessages={feed.quoteMessages}
        quoteEnabled={
          feed.surfaceVisible &&
          feed.view !== 'board' &&
          !feed.detailMessageId &&
          !feed.editing &&
          !feed.groupInfoOpen &&
          !feed.options &&
          !feed.peekEmployeeId &&
          !feed.messengerUI.library &&
          !feed.messengerUI.forward &&
          !feed.messengerUI.replyTarget
        }
        showJump={feed.showJump}
        jumpUnread={feed.jumpUnread}
        feedRef={feedRef}
        viewportRef={viewportRef}
        postsViewportRef={postsViewportRef}
        progressTrackRef={progressTrack}
        progressFillRef={progressFill}
        scrollRafRef={scrollRaf}
        followingRef={feed.following}
        positionedRef={feed.positioned}
        jumpingRef={feed.jumping}
        onTakeReadingControl={feed.takeReadingControl}
        onRememberReading={() => feed.readingMemory.remember()}
        onSetAway={feed.setAway}
        onLoadOlder={() => void feed.loadOlder()}
        onClearAllFilters={() => {
          feed.setInput('')
          feed.setQuery('')
          feed.setSavedOnly(false)
          if (feed.selectedMembers.length) feed.chooseMembers([])
        }}
        onClearConversationFilter={() => {
          feed.setInput('')
          feed.setQuery('')
          feed.setSavedOnly(false)
          feed.following.current = true
        }}
        onOpenDetail={feed.setDetailMessageId}
        onFilterAuthor={feed.filterToSingleAuthor}
        onPrivate={onPrivate}
        onWithdraw={feed.withdrawMessage}
        onQuote={feed.handleQuote}
        onResetZoom={() => feed.zoom.change(1)}
        onJumpToBottom={feed.jumpToBottom}
      />

      <BotChannelModals
        visible={feed.viewSurfaceVisible}
        isZh={isZh}
        group={group}
        sessions={feed.sessions}
        conversation={feed.conversation}
        view={feed.view}
        savedOnly={feed.savedOnly}
        refreshing={feed.refreshing}
        zoomValue={feed.zoom.value}
        workingPublishers={feed.workingPublishers}
        detailMessage={feed.detailMessage}
        galleryValue={feed.galleryValue}
        options={feed.options}
        optionsTrigger={optionsButton.current}
        peekEmployeeId={feed.peekEmployeeId}
        groupInfoOpen={feed.groupInfoOpen}
        editing={feed.editing}
        migrating={feed.migrating}
        remoteHostName={remoteHostName}
        withdrawTarget={feed.withdrawTarget}
        withdrawBusy={feed.withdrawBusy}
        onCloseDetail={() => feed.setDetailMessageId(null)}
        onLocateInStream={(id) => void feed.locateInStream(id)}
        onFilterAuthor={feed.filterToSingleAuthor}
        onPrivate={onPrivate}
        onWithdraw={feed.withdrawMessage}
        onCloseOptions={() => feed.setOptions(null)}
        onRefreshFeed={() => void feed.refreshFeed()}
        onToggleSavedOnly={() => {
          feed.setSavedOnly((v) => !v)
          feed.following.current = true
        }}
        onOpenSharedFiles={() => feed.messengerActions.setLibrary({ conversation: feed.conversation, filter: 'files' })}
        onSetPeekEmployee={feed.setPeekEmployeeId}
        onChangeZoom={(next) => feed.zoom.change(next)}
        onOpenEditing={() => feed.setEditing(true)}
        onCloseEditing={() => feed.setEditing(false)}
        onOpenMigrating={() => feed.setMigrating(true)}
        onCloseMigrating={() => feed.setMigrating(false)}
        onMigrated={() => void feed.fetchHistory()}
        onSetGroupInfoOpen={feed.setGroupInfoOpen}
        onCancelWithdraw={() => feed.setWithdrawTarget(null)}
        onConfirmWithdraw={() => void feed.confirmWithdraw()}
      />
    </section>
  )
})
