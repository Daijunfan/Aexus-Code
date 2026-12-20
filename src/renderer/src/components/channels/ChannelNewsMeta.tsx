import { Bookmark, Bot, Check, Copy, ExternalLink, MoreHorizontal, Play } from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import type { ChannelPost, ChannelStorage } from '../../../../shared/channels'
import { api } from '../../api'
import { translate as uiText } from '../../i18n'
import { formatMessageClock, formatMessageDateTime } from '../../message-time'
import { channelPlatform } from '../ChannelAvatar'
import { ChannelDocument } from '../ChannelDocument'
import { ChannelImage, formatCompactViews } from '../ChannelImage'
import { Icon } from '../Icon'
import { ProvenancePill } from '../ProvenancePill'

export type ChannelDocumentFile = NonNullable<ChannelPost['files']>[number]
export type ChannelDocumentItem = { post: ChannelPost; file: ChannelDocumentFile }

export function ChannelDocumentList({
  post,
  documents,
  channelName,
  channelStorage,
  onChanged,
}: {
  post: ChannelPost
  documents: ChannelDocumentItem[]
  channelName?: string
  channelStorage?: ChannelStorage
  onChanged: (post: ChannelPost | null) => void
}) {
  if (!documents.length) return null
  return (
    <div className="channel-news-documents">
      {documents.map(({ post: owner, file }) => (
        <ChannelDocument
          key={owner.id + '/' + file.id}
          postId={owner.id}
          channelId={owner.channelId}
          channelName={channelName}
          channelStorage={channelStorage}
          file={file}
          preview={
            file.thumbnailMediaId ? (
              <ChannelImage channelId={owner.channelId} postId={owner.id} mediaId={file.thumbnailMediaId} alt="" noDrag />
            ) : undefined
          }
          onSaved={() =>
            owner.id === post.id && void api.call<ChannelPost>('channel.post', { id: post.id }).then(onChanged)
          }
        />
      ))}
    </div>
  )
}

export function ChannelXTweetHeader({
  post,
  isZh,
  author,
  handle,
  showHandle,
  relative,
  channelName,
  inPlatformChannel,
  unread,
  onAuthor,
  onOpenMenu,
}: {
  post: ChannelPost
  isZh: boolean
  author: string
  handle?: string
  showHandle: boolean
  relative: string
  channelName?: string
  inPlatformChannel: boolean
  unread?: boolean
  onAuthor: (sourceId: string) => void
  onOpenMenu: (button: HTMLButtonElement) => void
}) {
  return (
    <header className="x-tweet-header">
      <button
        type="button"
        className="channel-author x-tweet-author"
        aria-label={uiText('Author information {0}', [author])}
        onClick={() => onAuthor(post.sourceId)}
      >
        <strong className="x-tweet-name">{author}</strong>
        {showHandle && <span className="x-tweet-handle">@{handle}</span>}
        <span className="x-tweet-dot" aria-hidden="true">
          ·
        </span>
        <time
          className="x-tweet-time"
          dateTime={new Date(post.publishedAt).toISOString()}
          title={formatMessageDateTime(post.publishedAt, true)}
        >
          {relative}
        </time>
        {!inPlatformChannel && channelName && channelName !== author && (
          <span className="channel-platform-badge" data-platform={post.plugin}>
            {channelPlatform(post.plugin)}
          </span>
        )}
      </button>
      <span className="x-tweet-header-end">
        {unread && (
          <span
            className="x-tweet-unread-dot"
            aria-label={isZh ? '未读' : 'Unread'}
            title={isZh ? '未读' : 'Unread'}
          />
        )}
        <button
          type="button"
          className="x-tweet-more-btn"
          data-channel-more={post.id}
          aria-haspopup="menu"
          aria-label={uiText('Article actions')}
          title={uiText('Article actions')}
          onClick={(event) => {
            event.stopPropagation()
            onOpenMenu(event.currentTarget)
          }}
        >
          <MoreHorizontal size={16} />
        </button>
      </span>
    </header>
  )
}

export function ChannelEditorialAuthorHeader({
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
  avatarNode,
  isPureDocumentPost,
  isReddit,
  onAuthor,
  onOpenMenu,
}: {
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
  avatarNode: ReactNode
  isPureDocumentPost: boolean
  isReddit: boolean
  onAuthor: (sourceId: string) => void
  onOpenMenu: (button: HTMLButtonElement) => void
}) {
  return (
    <header className="channel-editorial-header">
      <button
        className="channel-author"
        aria-label={uiText('Author information {0}', [isReddit && community ? community : author])}
        onClick={() => onAuthor(post.sourceId)}
      >
        {avatarNode}
        <span>
          {isReddit && community ? (
            <>
              <strong className="reddit-community-heading">
                <span className="reddit-subreddit-pill">{community}</span>
              </strong>
              <small style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                {showCommunity && (
                  <>
                    <span>{author.startsWith('u/') ? author : `u/${author}`}</span>
                    <b>·</b>
                  </>
                )}
                <time
                  dateTime={new Date(post.publishedAt).toISOString()}
                  title={formatMessageDateTime(post.publishedAt, true)}
                >
                  {relative}
                </time>
                {!inPlatformChannel && (
                  <span className="channel-platform-badge" data-platform={post.plugin}>
                    {platformDisplayName}
                  </span>
                )}
              </small>
            </>
          ) : (
            <>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>{author}</strong>
              <small style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                {channelName && channelName !== author && <span>{channelName}</span>}
                {showCommunity && (
                  <>
                    {channelName && channelName !== author && <b>·</b>}
                    <span>{community}</span>
                  </>
                )}
                {!showCommunity && showHandle && (
                  <>
                    {channelName && channelName !== author && <b>·</b>}
                    <span>@{handle}</span>
                  </>
                )}
                {(channelName || showCommunity || showHandle) && <b>·</b>}
                <time
                  dateTime={new Date(post.publishedAt).toISOString()}
                  title={formatMessageDateTime(post.publishedAt, true)}
                >
                  {relative}
                </time>
                {!inPlatformChannel && (
                  <span className="channel-platform-badge" data-platform={post.plugin}>
                    {platformDisplayName}
                  </span>
                )}
              </small>
            </>
          )}
        </span>
      </button>
      <span className="channel-editorial-header-end">
        {unread && (
          <span
            className="x-tweet-unread-dot"
            aria-label={isZh ? '未读' : 'Unread'}
            title={isZh ? '未读' : 'Unread'}
          />
        )}
        {!isPureDocumentPost && (
          <button
            type="button"
            className="x-tweet-more-btn"
            data-channel-more={post.id}
            aria-haspopup="menu"
            aria-label={uiText('Article actions')}
            title={uiText('Article actions')}
            onClick={(event) => {
              event.stopPropagation()
              onOpenMenu(event.currentTarget)
            }}
          >
            <MoreHorizontal size={16} />
          </button>
        )}
      </span>
    </header>
  )
}

export function ChannelTelegramStatsBar({
  post,
  telegram,
}: {
  post: ChannelPost
  telegram: ChannelPost['telegram']
}) {
  if (post.plugin !== 'telegram') return null
  return (
    <div className="telegram-document-bottom">
      <div className="telegram-original-reactions">
        {telegram?.reactions?.map((reaction) => (
          <span key={reaction.emoji}>
            <span>{reaction.emoji}</span>
            {formatCompactViews(reaction.count)}
          </span>
        ))}
      </div>
      <span className="telegram-original-stats">
        {telegram?.views !== undefined && (
          <>
            <Icon name="eye" />
            {formatCompactViews(telegram.views)}
          </>
        )}
        <time dateTime={new Date(post.publishedAt).toISOString()}>{formatMessageClock(post.publishedAt)}</time>
      </span>
    </div>
  )
}

export function ChannelProvenanceRow({
  post,
  author,
  hasProvenance,
}: {
  post: ChannelPost
  author: string
  hasProvenance: boolean
}) {
  if (!hasProvenance) return null
  return (
    <div
      className="channel-editorial-provenance"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 6,
        marginTop: 8,
      }}
    >
      {post.saved && (
        <ProvenancePill
          compact
          entity={{ kind: 'library', section: 'saved-clips', title: post.title || author }}
          label={uiText('Saved Clips')}
        />
      )}
    </div>
  )
}

export function ChannelCardActionToolbar({
  variant,
  post,
  isZh,
  isYouTube,
  externalActionLabel,
  savingBookmark,
  copiedTweet,
  askBotBtnRef,
  onOpenBotPopover,
  onToggleBookmark,
  onCopyText,
  onOpenOriginal,
}: {
  variant: 'x-tweet' | 'editorial'
  post: ChannelPost
  isZh: boolean
  isYouTube: boolean
  externalActionLabel: string
  savingBookmark: boolean
  copiedTweet: boolean
  askBotBtnRef: RefObject<HTMLButtonElement | null>
  onOpenBotPopover: () => void
  onToggleBookmark: () => void
  onCopyText: () => void
  onOpenOriginal: () => void
}) {
  const isTweet = variant === 'x-tweet'
  return (
    <div
      className={isTweet ? 'x-tweet-actions' : 'channel-card-actions x-tweet-actions'}
      role="toolbar"
      aria-label={isZh ? (isTweet ? '推文操作' : '文章操作') : 'Post actions'}
    >
      <button
        ref={askBotBtnRef}
        type="button"
        className="x-tweet-action-btn"
        data-channel-ask-bot={post.id}
        data-channel-action="ask-bot"
        data-hub-action="ask-bot"
        data-triage-action="ask-bot"
        aria-label={isZh ? '问 Bot (B)' : 'Ask Bot (B)'}
        title={isZh ? '问 Bot (B)' : 'Ask Bot (B)'}
        onClick={(event) => {
          event.stopPropagation()
          onOpenBotPopover()
        }}
      >
        <Bot size={15} />
        <span>{isZh ? '问 Bot' : 'Ask Bot'}</span>
      </button>
      <button
        type="button"
        className={'x-tweet-action-btn' + (post.saved ? ' is-saved' : '')}
        data-channel-bookmark={post.id}
        data-channel-action="save"
        data-triage-action="bookmark"
        data-active={post.saved ? 'true' : undefined}
        aria-pressed={post.saved}
        disabled={savingBookmark}
        aria-label={isZh ? '收藏 (S)' : 'Save (S)'}
        title={
          isZh
            ? post.saved
              ? '取消收藏 (S)'
              : isTweet
                ? '收藏推文 (S)'
                : '收藏文章 (S)'
            : post.saved
              ? 'Remove bookmark (S)'
              : 'Save (S)'
        }
        onClick={(event) => {
          event.stopPropagation()
          onToggleBookmark()
        }}
      >
        <Bookmark size={15} fill={post.saved ? 'currentColor' : 'none'} />
        <span>{post.saved ? (isZh ? '已收藏' : 'Saved') : isZh ? '收藏' : 'Save'}</span>
      </button>
      <button
        type="button"
        className={'x-tweet-action-btn' + (copiedTweet ? ' is-copied' : '')}
        aria-label={isZh ? '复制内容' : 'Copy text'}
        title={isZh ? (isTweet ? '复制推文内容' : '复制文章内容') : 'Copy post text'}
        onClick={(event) => {
          event.stopPropagation()
          onCopyText()
        }}
      >
        {copiedTweet ? <Check size={14} /> : <Copy size={14} />}
        <span>{copiedTweet ? (isZh ? '已复制' : 'Copied') : isZh ? '复制' : 'Copy'}</span>
      </button>
      {post.url && (
        <button
          type="button"
          className={'x-tweet-action-btn is-link' + (!isTweet && isYouTube ? ' is-youtube-watch' : '')}
          aria-label={isTweet ? (isZh ? '在 X 查看原文' : 'Open on X') : externalActionLabel}
          title={post.url}
          onClick={(event) => {
            event.stopPropagation()
            onOpenOriginal()
          }}
        >
          {!isTweet && isYouTube ? <Play size={13} fill="currentColor" /> : <ExternalLink size={14} />}
          <span>{isTweet ? (isZh ? '原文' : 'X') : externalActionLabel}</span>
        </button>
      )}
    </div>
  )
}
