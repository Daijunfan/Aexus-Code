import type { ReactNode, RefObject } from 'react'
import type { ChannelPost, ChannelStorage } from '../../../shared/channels'
import type { HubPostSynthesis } from '../../../shared/hub-agent'
import { RichMessageText } from '../chat/RichMessageText'
import { translate as uiText } from '../i18n'
import {
  ChannelCardActionToolbar,
  ChannelDocumentList,
  ChannelEditorialAuthorHeader,
  ChannelProvenanceRow,
  ChannelTelegramStatsBar,
  ChannelXTweetHeader,
  type ChannelDocumentItem,
} from './channels/ChannelNewsMeta'
import { Icon } from './Icon'
import { InlineBotSynthesisCard } from './InlineBotSynthesisCard'

export type { ChannelDocumentItem }

export type ChannelCardSharedProps = {
  post: ChannelPost
  isZh: boolean
  author: string
  handle?: string
  showHandle: boolean
  community?: string
  showCommunity: boolean
  relative: string
  channelName?: string
  inPlatformChannel: boolean
  platformDisplayName: string
  unread?: boolean
  showHeading: boolean
  displayBody: string
  fullContent: boolean
  expanded: boolean
  documents: ChannelDocumentItem[]
  channelStorage?: ChannelStorage
  photoGrid: ReactNode
  avatarNode: ReactNode
  visibleSynthesis?: HubPostSynthesis
  cachedSynthesis?: HubPostSynthesis | null
  hasProvenance: boolean
  isPureDocumentPost: boolean
  isYouTube: boolean
  isReddit: boolean
  externalActionLabel: string
  savingBookmark: boolean
  copiedTweet: boolean
  error: string
  askBotBtnRef: RefObject<HTMLButtonElement | null>
  onAuthor: (sourceId: string) => void
  onChanged: (post: ChannelPost | null) => void
  onOpenMenu: (button: HTMLButtonElement) => void
  onExpand: () => void
  onDismissSynthesis: (id: string) => void
  onOpenBotPopover: () => void
  onToggleBookmark: () => void
  onCopyText: () => void
  onOpenOriginal: () => void
}

export function ChannelXTweetLayout(
  props: ChannelCardSharedProps & { threadConnectBottom: boolean },
) {
  const {
    post,
    isZh,
    author,
    handle,
    showHandle,
    relative,
    channelName,
    inPlatformChannel,
    unread,
    showHeading,
    displayBody,
    fullContent,
    expanded,
    documents,
    channelStorage,
    photoGrid,
    avatarNode,
    visibleSynthesis,
    cachedSynthesis,
    isYouTube,
    externalActionLabel,
    savingBookmark,
    copiedTweet,
    error,
    askBotBtnRef,
    threadConnectBottom,
    onAuthor,
    onChanged,
    onOpenMenu,
    onExpand,
    onDismissSynthesis,
    onOpenBotPopover,
    onToggleBookmark,
    onCopyText,
    onOpenOriginal,
  } = props

  return (
    <div className="x-tweet-layout">
      <div className="x-tweet-gutter">
        <button
          type="button"
          className="x-tweet-avatar-btn"
          aria-label={uiText('Author information {0}', [author])}
          onClick={() => onAuthor(post.sourceId)}
        >
          {avatarNode}
        </button>
        {threadConnectBottom && <span className="x-thread-connector" aria-hidden="true" />}
      </div>
      <div className="x-tweet-main">
        <ChannelXTweetHeader
          post={post}
          isZh={isZh}
          author={author}
          handle={handle}
          showHandle={showHandle}
          relative={relative}
          channelName={channelName}
          inPlatformChannel={inPlatformChannel}
          unread={unread}
          onAuthor={onAuthor}
          onOpenMenu={onOpenMenu}
        />

        {showHeading && <h2 className="x-tweet-title">{post.title}</h2>}
        <ChannelDocumentList
          post={post}
          documents={documents}
          channelName={channelName}
          channelStorage={channelStorage}
          onChanged={onChanged}
        />
        {displayBody && (
          <>
            <RichMessageText
              quoteText
              className={
                'channel-news-body x-tweet-body' +
                (!fullContent && !expanded && displayBody.length > 700 ? ' collapsed' : '')
              }
              text={displayBody}
              images={false}
            />
            {!fullContent && displayBody.length > 700 && (
              <button className="channel-read-more x-tweet-read-more" aria-expanded={expanded} onClick={onExpand}>
                {uiText(expanded ? 'Show less' : 'Read more')}
                <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
              </button>
            )}
          </>
        )}
        {photoGrid}

        {visibleSynthesis && (
          <InlineBotSynthesisCard
            synthesis={visibleSynthesis}
            post={post}
            defaultCollapsed={visibleSynthesis.status === 'done' && !cachedSynthesis}
            onDismiss={() => onDismissSynthesis(visibleSynthesis.id)}
          />
        )}

        <ChannelCardActionToolbar
          variant="x-tweet"
          post={post}
          isZh={isZh}
          isYouTube={isYouTube}
          externalActionLabel={externalActionLabel}
          savingBookmark={savingBookmark}
          copiedTweet={copiedTweet}
          askBotBtnRef={askBotBtnRef}
          onOpenBotPopover={onOpenBotPopover}
          onToggleBookmark={onToggleBookmark}
          onCopyText={onCopyText}
          onOpenOriginal={onOpenOriginal}
        />

        {error && (
          <p className="channel-inline-error" role="alert">
            {uiText(error)}
          </p>
        )}
      </div>
    </div>
  )
}

export function ChannelEditorialLayout(
  props: ChannelCardSharedProps & { telegram: ChannelPost['telegram'] },
) {
  const {
    post,
    isZh,
    author,
    handle,
    showHandle,
    community,
    showCommunity,
    relative,
    channelName,
    inPlatformChannel,
    platformDisplayName,
    unread,
    showHeading,
    displayBody,
    fullContent,
    expanded,
    documents,
    channelStorage,
    photoGrid,
    avatarNode,
    visibleSynthesis,
    cachedSynthesis,
    hasProvenance,
    isPureDocumentPost,
    isYouTube,
    isReddit,
    externalActionLabel,
    savingBookmark,
    copiedTweet,
    error,
    telegram,
    askBotBtnRef,
    onAuthor,
    onChanged,
    onOpenMenu,
    onExpand,
    onDismissSynthesis,
    onOpenBotPopover,
    onToggleBookmark,
    onCopyText,
    onOpenOriginal,
  } = props

  return (
    <>
      <ChannelEditorialAuthorHeader
        post={post}
        isZh={isZh}
        author={author}
        handle={handle}
        showHandle={showHandle}
        community={community}
        showCommunity={showCommunity}
        relative={relative}
        channelName={channelName}
        inPlatformChannel={inPlatformChannel}
        platformDisplayName={platformDisplayName}
        unread={unread}
        avatarNode={avatarNode}
        isPureDocumentPost={isPureDocumentPost}
        isReddit={isReddit}
        onAuthor={onAuthor}
        onOpenMenu={onOpenMenu}
      />

      {fullContent && photoGrid}
      {showHeading && <h2>{post.title}</h2>}
      <ChannelDocumentList
        post={post}
        documents={documents}
        channelName={channelName}
        channelStorage={channelStorage}
        onChanged={onChanged}
      />
      {displayBody && (
        <>
          <RichMessageText
            quoteText
            className={'channel-news-body' + (!fullContent && !expanded && displayBody.length > 700 ? ' collapsed' : '')}
            text={displayBody}
            images={false}
          />
          {!fullContent && displayBody.length > 700 && (
            <button className="channel-read-more" aria-expanded={expanded} onClick={onExpand}>
              {uiText(expanded ? 'Show less' : 'Read more')}
              <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
            </button>
          )}
        </>
      )}
      {!fullContent && photoGrid}
      <ChannelTelegramStatsBar post={post} telegram={telegram} />

      {visibleSynthesis && (
        <InlineBotSynthesisCard
          synthesis={visibleSynthesis}
          post={post}
          defaultCollapsed={visibleSynthesis.status === 'done' && !cachedSynthesis}
          onDismiss={() => onDismissSynthesis(visibleSynthesis.id)}
        />
      )}

      <ChannelProvenanceRow post={post} author={author} hasProvenance={hasProvenance} />

      {!isPureDocumentPost && (
        <ChannelCardActionToolbar
          variant="editorial"
          post={post}
          isZh={isZh}
          isYouTube={isYouTube}
          externalActionLabel={externalActionLabel}
          savingBookmark={savingBookmark}
          copiedTweet={copiedTweet}
          askBotBtnRef={askBotBtnRef}
          onOpenBotPopover={onOpenBotPopover}
          onToggleBookmark={onToggleBookmark}
          onCopyText={onCopyText}
          onOpenOriginal={onOpenOriginal}
        />
      )}

      {error && (
        <p className="channel-inline-error" role="alert">
          {uiText(error)}
        </p>
      )}
    </>
  )
}
