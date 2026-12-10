import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Bookmark, Bot, Check, Copy, MoreHorizontal } from 'lucide-react'
import type { ChatGroupView, ChatHistory, ChatMessage } from '../../../shared/chat-groups'
import type { CloudHost } from '../../../shared/remote'
import type { MessageQuote } from '../../../shared/message-quotes'
import { conversationKey, messageKey } from '../../../shared/messenger'
import type { Session, Store, StoredSession } from '../../../shared/types'
import { api } from '../api'
import { createRefreshQueue } from '../snapshot'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { formatMessageClock, formatMessageDateTime, formatShortMonthDay } from '../message-time'
import { useReadAtBottom, useVisibleReceipt } from '../chat/useReplyRead'
import { readingPosition, useReadingPosition } from '../chat/useReadingPosition'
import { MessageViewport, type MessageViewportHandle } from '../chat/MessageViewport'
import { FloatingScrollDate } from '../chat/FloatingScrollDate'
import { UnreadDivider } from '../chat/UnreadDivider'
import { MessageRichBody } from '../chat/MessageRichBody'
import { MessageVisualCards } from '../chat/MessageVisualCard'
import { isPreviewableDocument, MessageFile, useAttachmentThumbnail } from '../chat/MessageAttachments'
import { MessageGalleryContext, messageGalleryItems } from '../chat/MessageImage'
import { imageDragAttrs } from '../chat/nativeImageDrag'
import { readGalleryImage } from '../chat/MessageImageViewer'
import { MessageDate } from '../chat/MessageActions'
import { useMessageCopy } from '../chat/useMessageCopy'
import { emitAmbientFeedback } from '../chat/ambientFeedback'
import { askBotWithContext } from '../chat/askBotWithContext'
import { QuoteSelection } from '../chat/QuoteSelection'
import { highlightQuote } from '../chat/quoteTextRange'
import { useChatTargetJump, useIsMessageSurfaceVisible } from '../chat/Chat'
import { isSurfaceNodeActive, useMessageSurfaceState } from '../chat/useMessageSurfaceVisible'
import { AgentLivePeekDrawer } from '../chat/AgentLivePeekDrawer'
import { playMessageMotion } from '../chat/surfaceMotion'
import { handleTelegramRippleClick, handleTelegramRipplePointerDown } from '../chat/telegramRipple'
import { useDialogFocus } from '../office/useDialogFocus'
import { recordHubHistoryLocation, registerHubContextActions } from '../navigation/hubActivityStore'
import { isImeComposing } from '../utils/clientPlatform'
import { GroupAvatar } from './GroupAvatar'
import { GroupEditor } from './GroupEditor'
import { GroupHub } from './GroupHub'
import { EmployeePortrait } from './EmployeePortrait'
import { EmployeeHostBadge } from './StorageHostBadge'
import { MessageAuthorAvatar, resolveChannelPublisherFallback } from './MessageIdentity'
import { BoardColumnsControl, ChannelViewSwitch } from './ChannelPostFeed'
import { postExcerpt, type ChannelFeedView } from './channel-post-model'
import { useMessengerActions, useMessengerMeta, useMessengerUI } from './useMessenger'
import { MessageMenu } from './MessageMenu'
import { Icon } from './Icon'
import { hasVisibleModalDialog } from './TeamViews'
import { usePostsZoom } from './usePostsZoom'
import { useCatalog } from './useCatalog'
import { CHANNEL_MEDIA_INVALIDATE_EVENT } from './StorageMigrationModal'
import '../styles/channel-discussion.css'
import '../styles/group-message-layout.css'
import '../styles/channels.css'
import '../styles/channel-posts.css'

const StorageMigrationModal = lazy(() =>
  import('./StorageMigrationModal').then((m) => ({ default: m.StorageMigrationModal })),
)

const BOT_CHANNEL_VIRTUALIZE_THRESHOLD = 24
const MAX_BOT_CHANNEL_CACHE = 24
const MAX_COVER_IMAGE_CACHE = 120

type CachedBotChannel = { messages: ChatMessage[]; nextBefore: number | null; unreadAfter: number | null }
const recentBotChannels = new Map<string, CachedBotChannel>()
const coverImageCache = new Map<string, Promise<string>>()

function readBotChannelCache(id: string): CachedBotChannel | undefined {
  const hit = recentBotChannels.get(id)
  if (!hit) return undefined
  recentBotChannels.delete(id)
  recentBotChannels.set(id, hit)
  return hit
}

function writeBotChannelCache(id: string, entry: CachedBotChannel) {
  recentBotChannels.delete(id)
  recentBotChannels.set(id, entry)
  while (recentBotChannels.size > MAX_BOT_CHANNEL_CACHE) {
    const oldest = recentBotChannels.keys().next().value
    if (oldest === undefined) break
    recentBotChannels.delete(oldest)
  }
}

function loadCoverImage(groupId: string, path: string): Promise<string> {
  const key = `${groupId}\n${path}`
  const existing = coverImageCache.get(key)
  if (existing) {
    coverImageCache.delete(key)
    coverImageCache.set(key, existing)
    return existing
  }
  const work = readGalleryImage({ group: groupId, path })
  coverImageCache.set(key, work)
  work.catch(() => {
    if (coverImageCache.get(key) === work) coverImageCache.delete(key)
  })
  while (coverImageCache.size > MAX_COVER_IMAGE_CACHE) {
    const oldest = coverImageCache.keys().next().value
    if (oldest === undefined) break
    coverImageCache.delete(oldest)
  }
  return work
}

const compactCount = (count: number) =>
  count >= 1000 ? `${(count / 1000).toFixed(count >= 10000 ? 0 : 1).replace(/\.0$/, '')}K` : String(count)

function messageImagePaths(message: ChatMessage): string[] {
  const cardImages = new Set((message.visualCards ?? []).flatMap((c) => (c.images ?? []).map((img) => img.path).filter(Boolean)))
  return (message.attachments ?? []).filter((file) => file.kind === 'image' && !cardImages.has(file.path)).map((file) => file.path)
}

function allMessageImagePaths(message: ChatMessage): string[] {
  return (message.attachments ?? []).filter((file) => file.kind === 'image').map((file) => file.path)
}

function messageFileAttachments(message: ChatMessage) {
  return (message.attachments ?? []).filter((file) => file.kind === 'file')
}

function messageImageDimensions(message: ChatMessage): Record<string, { width: number; height: number }> | undefined {
  const entries = (message.attachments ?? [])
    .filter((file) => file.kind === 'image' && typeof file.width === 'number' && typeof file.height === 'number')
    .map((file) => [file.path, { width: file.width!, height: file.height! }] as const)
  return entries.length ? Object.fromEntries(entries) : undefined
}

function extractHeadingAndExcerpt(text: string): { heading: string; excerpt: string } {
  const trimmed = text.trim()
  if (!trimmed) return { heading: '', excerpt: '' }
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (!lines.length) return { heading: '', excerpt: '' }
  const firstRaw = lines[0]
  const cleanFirst = postExcerpt(firstRaw)
  const isExplicitHeading =
    /^#{1,6}\s+/.test(firstRaw) ||
    /^\*\*[^*]+\*\*$/.test(firstRaw) ||
    /^【[^】]+】/.test(firstRaw) ||
    (lines.length > 1 && cleanFirst.length > 0 && cleanFirst.length <= 72)
  if (isExplicitHeading && lines.length > 1) {
    return {
      heading: cleanFirst,
      excerpt: postExcerpt(lines.slice(1).join('\n')),
    }
  }
  const full = postExcerpt(trimmed)
  return { heading: '', excerpt: full }
}

const BotChannelCoverImage = memo(function BotChannelCoverImage({
  groupId,
  path,
  alt,
}: {
  groupId: string
  path: string
  alt: string
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '200px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [groupId, path])

  useEffect(() => {
    const retryIfFailed = () => {
      coverImageCache.delete(`${groupId}\n${path}`)
      setFailed((prev) => {
        if (prev) setAttempt((n) => n + 1)
        return false
      })
    }
    const offEvent = api.onEvent((event) => {
      if (
        event.channel === 'client:connected' ||
        event.channel === 'hosts:changed' ||
        (event.channel === 'chat:changed' && event.payload.id === groupId)
      ) {
        retryIfFailed()
      }
    })
    const onInvalidate = (ev: Event) => {
      const detail = (ev as CustomEvent<{ entityId?: string }>).detail
      if (!detail?.entityId || detail.entityId === groupId) {
        coverImageCache.delete(`${groupId}\n${path}`)
        setSrc('')
        setFailed(false)
        setAttempt((n) => n + 1)
      }
    }
    window.addEventListener(CHANNEL_MEDIA_INVALIDATE_EVENT, onInvalidate)
    return () => {
      offEvent()
      window.removeEventListener(CHANNEL_MEDIA_INVALIDATE_EVENT, onInvalidate)
    }
  }, [groupId, path])

  useEffect(() => {
    setSrc('')
    setFailed(false)
    if (!visible) return
    let active = true
    void loadCoverImage(groupId, path)
      .then((dataUrl) => {
        if (active) setSrc(dataUrl)
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => {
      active = false
    }
  }, [groupId, path, visible, attempt])

  const state = src ? 'ready' : failed ? 'error' : visible ? 'loading' : 'idle'

  return (
    <div
      ref={boxRef}
      className={`channel-local-image${failed ? ' unavailable' : ''}`}
      data-state={state}
      aria-busy={state === 'loading' || undefined}
    >
      {src ? (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          {...imageDragAttrs({
            name: path.split(/[\\/]/).at(-1) || alt || 'image',
            location: path.startsWith('@bot/') ? undefined : { group: groupId, path },
          })}
          onError={() => {
            coverImageCache.delete(`${groupId}\n${path}`)
            setSrc('')
            setFailed(true)
          }}
        />
      ) : failed ? (
        <button
          type="button"
          className="channel-image-retry"
          aria-label={uiText('Retry loading image')}
          onClick={(event) => {
            event.stopPropagation()
            coverImageCache.delete(`${groupId}\n${path}`)
            setFailed(false)
            setAttempt((n) => n + 1)
          }}
        >
          <Icon name="warning" />
          <span>{uiText('Retry')}</span>
        </button>
      ) : (
        <Icon name="file-media" />
      )}
    </div>
  )
})

type PublisherItem = {
  id: string
  title: string
  card?: StoredSession
  working: boolean
  postCount: number
}

const BotChannelPublisherTabs = memo(function BotChannelPublisherTabs({
  publishers,
  values,
  onChange,
  onAll,
  onAvatarClick,
}: {
  publishers: PublisherItem[]
  values: string[]
  onChange: (ids: string[]) => void
  onAll: () => void
  onAvatarClick: (employeeId: string, working: boolean) => void
}) {
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const searchWrap = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const searchButton = useRef<HTMLButtonElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)

  const closeSearch = () => {
    setSearching(false)
    setQuery('')
  }

  useEffect(() => {
    if (!searching) return
    searchInput.current?.focus()
    const outside = (event: MouseEvent) => {
      if (!searchWrap.current?.contains(event.target as Node)) closeSearch()
    }
    document.addEventListener('click', outside)
    return () => document.removeEventListener('click', outside)
  }, [searching])

  const needle = query.trim().toLowerCase()
  const shown = useMemo(
    () => (needle ? publishers.filter((p) => p.title.toLowerCase().includes(needle)) : publishers),
    [publishers, needle],
  )

  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    let raf = 0
    const syncOverflow = () => {
      raf = 0
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
      const left = el.scrollLeft > 2 ? 'true' : 'false'
      const right = maxScroll - el.scrollLeft > 2 ? 'true' : 'false'
      if (el.dataset.overflowLeft !== left) el.dataset.overflowLeft = left
      if (el.dataset.overflowRight !== right) el.dataset.overflowRight = right
    }
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(syncOverflow)
    }
    syncOverflow()
    el.addEventListener('scroll', schedule, { passive: true })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    ro?.observe(el)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      el.removeEventListener('scroll', schedule)
      ro?.disconnect()
    }
  }, [shown.length, searching])

  const selectedSet = useMemo(() => new Set(values), [values])

  return (
    <div
      className="channel-source-tabs"
      role="group"
      aria-label={uiText('Channel publishers')}
      onPointerDownCapture={(event) => handleTelegramRipplePointerDown(event, '.channel-source-chip, .channel-all-sources')}
      onClickCapture={(event) => handleTelegramRippleClick(event, '.channel-source-chip, .channel-all-sources')}
    >
      <button
        className="channel-all-sources"
        type="button"
        aria-label={uiText('All publishers')}
        title={uiText('All publishers')}
        aria-pressed={!values.length}
        onClick={onAll}
      >
        <span>{uiText('All')}</span>
      </button>
      <div ref={stripRef} className="channel-source-strip">
        {shown.map((pub) => {
          const isSelected = selectedSet.has(pub.id)
          return (
            <div
              key={pub.id}
              className="channel-source-chip bot-channel-publisher-chip"
              data-selected={isSelected}
              data-working={pub.working ? 'true' : undefined}
              data-publisher-id={pub.id}
            >
              <button
                type="button"
                className="channel-source-avatar"
                aria-label={pub.working ? uiText('Peek live progress for {0}', [pub.title]) : uiText('Open {0}', [pub.title])}
                title={pub.working ? uiText('Working — click to inspect') : pub.title}
                onClick={() => onAvatarClick(pub.id, pub.working)}
              >
                <span className="bot-channel-chip-portrait">
                  <EmployeePortrait
                    employeeId={pub.id}
                    avatar={pub.card?.avatar ?? (pub.card?.engine === 'codex' ? 'robot' : 'cat')}
                    color={pub.card?.color}
                  />
                </span>
              </button>
              <button
                type="button"
                className="channel-source-select"
                aria-pressed={isSelected}
                title={pub.title}
                onClick={() => onChange(isSelected ? values.filter((id) => id !== pub.id) : [...values, pub.id])}
              >
                <span>{pub.title}</span>
                {pub.working && (
                  <span className="bot-channel-chip-working" aria-label={uiText('Working')}>
                    <i />
                    <i />
                    <i />
                  </span>
                )}
              </button>
            </div>
          )
        })}
        {!shown.length && <span className="channel-source-no-results">{uiText('No matching publishers')}</span>}
      </div>
      <div
        className="channel-source-filter"
        ref={searchWrap}
        data-searching={searching}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !isImeComposing(event)) {
            event.preventDefault()
            event.stopPropagation()
            closeSearch()
            searchButton.current?.focus()
          }
        }}
      >
        <button
          ref={searchButton}
          type="button"
          aria-label={uiText('Search publishers')}
          title={uiText('Search publishers')}
          aria-expanded={searching}
          onClick={() => (searching ? closeSearch() : setSearching(true))}
        >
          <Icon name="search" />
        </button>
        {searching && (
          <input
            ref={searchInput}
            type="search"
            aria-label={uiText('Search publishers')}
            placeholder={uiText('Search publishers…')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
      </div>
    </div>
  )
})

const BotChannelPostCard = memo(function BotChannelPostCard({
  message,
  group,
  store,
  conversation,
  saved,
  onOpen,
  onFilterAuthor,
}: {
  message: ChatMessage
  group: ChatGroupView
  store: Store
  conversation: string
  saved: boolean
  onOpen: (message: ChatMessage) => void
  onFilterAuthor: (employeeId: string) => void
}) {
  const photos = useMemo(() => allMessageImagePaths(message), [message])
  const files = useMemo(() => messageFileAttachments(message), [message])
  const cover = photos[0]
  const previewFile = useMemo(() => files.find((f) => isPreviewableDocument(f.name)), [files])
  const docThumb = useAttachmentThumbnail(conversation, previewFile?.path, !cover && Boolean(previewFile))
  const hasVisualCover = Boolean(cover || docThumb)
  const textOnly = !hasVisualCover
  const docExt = previewFile ? (previewFile.name.split('.').at(-1)?.toUpperCase().slice(0, 5) ?? 'FILE') : ''
  const { heading, excerpt } = useMemo(() => extractHeadingAndExcerpt(message.text), [message.text])
  const fallback = useMemo(
    () => (message.author.kind === 'agent' ? resolveChannelPublisherFallback(group, store, message.authorName) : undefined),
    [group, store, message.author.kind, message.authorName],
  )
  const authorId = message.author.kind === 'agent' ? message.author.employeeId : undefined
  const authorName = message.author.kind === 'operator' ? uiText('You') : message.authorName
  const date = new Date(message.createdAt)
  const displayHeading = heading || (hasVisualCover ? excerpt || previewFile?.name || '' : '')
  const showTextHeading = textOnly && Boolean(heading && excerpt && heading !== excerpt)

  return (
    <article
      className={`channel-post-card bot-channel-board-card${textOnly ? ' is-text-only' : ''}`}
      role="listitem"
      data-text-only={textOnly ? 'true' : undefined}
      data-news-id={message.id}
      data-chat-item={message.id}
    >
      <div className="channel-post-content">
        <button
          type="button"
          className="channel-post-open"
          onClick={() => onOpen(message)}
          aria-label={uiText('Open post from {0}: {1}', [authorName, displayHeading || excerpt.slice(0, 90) || uiText('Post')])}
        >
          <div className={'channel-post-cover' + (cover ? '' : docThumb ? ' is-doc-thumb' : ' is-text')}>
            {cover ? (
              <BotChannelCoverImage groupId={group.id} path={cover} alt={displayHeading || authorName} />
            ) : docThumb ? (
              <>
                <img className="bot-channel-board-thumb" src={docThumb} alt={previewFile?.name || displayHeading || authorName} loading="lazy" draggable={false} />
                {docExt && <span className="bot-channel-doc-badge">{docExt}</span>}
              </>
            ) : (
              <div className="channel-post-text">
                {showTextHeading && <h3>{heading}</h3>}
                <p>{excerpt || heading || (files.length ? files.map((f) => f.name).join(' · ') : uiText('Attachment'))}</p>
                {files.length > 0 && (
                  <div className="bot-channel-board-files">
                    {files.slice(0, 2).map((f) => (
                      <span key={f.path} className="bot-channel-board-file-chip">
                        <Icon name="file" />
                        <span>{f.name}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
            {photos.length > 1 && (
              <span className="channel-post-album" aria-label={uiText('{0} photos', [photos.length])}>
                <Icon name="files" />
                {photos.length}
              </span>
            )}
            {hasVisualCover && files.length > (docThumb ? 1 : 0) && (
              <span className="bot-channel-cover-file-badge" title={files.map((f) => f.name).join(', ')}>
                <Icon name="file" />
                {files.length}
              </span>
            )}
            {saved && (
              <span className="channel-post-saved" title={uiText('Saved')} aria-label={uiText('Saved')}>
                <Icon name="bookmark" />
              </span>
            )}
          </div>
          {hasVisualCover && displayHeading && (
            <div className="channel-post-details">
              <h3>{displayHeading}</h3>
            </div>
          )}
        </button>
        <button
          type="button"
          className="channel-post-author"
          aria-label={uiText('Filter posts by {0}', [authorName])}
          onClick={() => {
            if (authorId && group.members.some((m) => m.id === authorId)) onFilterAuthor(authorId)
          }}
        >
          <span className="channel-author-avatar bot-channel-board-avatar">
            <MessageAuthorAvatar
              author={message.author}
              authorName={authorName}
              authorAvatar={message.authorAvatar}
              authorColor={message.authorColor}
              fallbackEmployee={fallback}
              store={store}
            />
          </span>
          <span>{authorName}</span>
          <time
            className="bot-channel-board-time"
            dateTime={date.toISOString()}
            title={formatMessageDateTime(message.createdAt, true)}
          >
            {date.toDateString() === new Date().toDateString() ? formatMessageClock(message.createdAt) : formatShortMonthDay(date)}
          </time>
        </button>
        <span className="reply-seen-marker" data-group-read={message.id} aria-hidden="true" />
      </div>
    </article>
  )
})

const BotChannelBoardGrid = memo(function BotChannelBoardGrid({
  messages,
  group,
  store,
  conversation,
  savedIds,
  columns,
  onOpen,
  onFilterAuthor,
}: {
  messages: readonly ChatMessage[]
  group: ChatGroupView
  store: Store
  conversation: string
  savedIds: Set<string>
  columns: number | null
  onOpen: (message: ChatMessage) => void
  onFilterAuthor: (employeeId: string) => void
}) {
  const shown = useMemo(
    () => [...messages].sort((a, b) => b.createdAt - a.createdAt || b.sequence - a.sequence),
    [messages],
  )
  const grid = useRef<HTMLDivElement>(null)
  const spanCache = useRef(new WeakMap<HTMLElement, number>())
  const observerRef = useRef<ResizeObserver | null>(null)
  const observedCardsRef = useRef<Set<HTMLElement>>(new Set())

  useLayoutEffect(() => {
    const cache = spanCache.current
    const observed = observedCardsRef.current
    const pendingSpans = new Map<HTMLElement, number>()
    let rafId = 0
    const flush = () => {
      rafId = 0
      for (const [card, span] of pendingSpans) {
        if (!card.isConnected) continue
        const row = card.parentElement
        if (!row || cache.get(card) === span) continue
        cache.set(card, span)
        row.style.gridRowEnd = 'span ' + span
      }
      pendingSpans.clear()
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const card = entry.target as HTMLElement
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
        const span = Math.ceil(height + 16)
        if (cache.get(card) !== span) pendingSpans.set(card, span)
      }
      if (pendingSpans.size > 0 && rafId === 0) rafId = requestAnimationFrame(flush)
    })
    observerRef.current = observer
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId)
      pendingSpans.clear()
      observer.disconnect()
      observed.clear()
      observerRef.current = null
    }
  }, [])

  const prevColumnsRef = useRef<number | null>(columns)
  useLayoutEffect(() => {
    const root = grid.current
    const observer = observerRef.current
    if (!root || !observer) return
    const columnsChanged = prevColumnsRef.current !== columns
    prevColumnsRef.current = columns
    const cache = spanCache.current
    const observed = observedCardsRef.current
    for (const prev of observed) {
      if (!prev.isConnected) {
        observer.unobserve(prev)
        observed.delete(prev)
      }
    }
    const measureTargets: HTMLElement[] = []
    for (const card of root.querySelectorAll<HTMLElement>('.channel-post-content')) {
      if (!observed.has(card)) {
        observed.add(card)
        observer.observe(card)
        if (!cache.has(card)) measureTargets.push(card)
      } else if (columnsChanged) {
        measureTargets.push(card)
      }
    }
    if (!measureTargets.length) return
    const updates: { row: HTMLElement; card: HTMLElement; span: number }[] = []
    for (const card of measureTargets) {
      const row = card.parentElement
      if (!row) continue
      updates.push({ row, card, span: Math.ceil(card.offsetHeight + 16) })
    }
    for (const { row, card, span } of updates) {
      cache.set(card, span)
      row.style.gridRowEnd = 'span ' + span
    }
  }, [shown, columns])

  return (
    <div className="channel-post-browser">
      <div
        ref={grid}
        className="channel-post-grid"
        data-custom-columns={columns ? String(columns) : undefined}
        style={columns ? ({ '--board-columns': String(columns) } as CSSProperties) : undefined}
        role="list"
        aria-label={uiText('Board')}
      >
        {shown.map((message) => (
          <BotChannelPostCard
            key={message.id}
            message={message}
            group={group}
            store={store}
            conversation={conversation}
            saved={savedIds.has(message.id)}
            onOpen={onOpen}
            onFilterAuthor={onFilterAuthor}
          />
        ))}
      </div>
    </div>
  )
})

const BotChannelMessageCard = memo(function BotChannelMessageCard({
  message,
  group,
  store,
  conversation,
  postMode = false,
  isNewest = false,
  onFilterAuthor,
  onPrivate,
  onWithdraw,
}: {
  message: ChatMessage
  group: ChatGroupView
  store: Store
  conversation: string
  postMode?: boolean
  isNewest?: boolean
  onFilterAuthor: (employeeId: string) => void
  onPrivate: (employeeId: string) => void
  onWithdraw: (message: ChatMessage) => void
}) {
  const isZh = interfaceLanguage() === 'zh-CN'
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const copyTimerRef = useRef<number | null>(null)
  const alive = useRef(true)
  const actions = useMessengerActions()
  const meta = useMessengerMeta()
  const clipboard = useMessageCopy(message.text)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    }
  }, [])
  const prefs = meta?.state.messages[messageKey(conversation, message.id)]
  const saved = Boolean(prefs?.saved)
  const pinned = Boolean(message.pinnedAt || prefs?.pinned)
  const protectedContent = Boolean(group.details?.protectedContent)
  const imagePaths = useMemo(() => messageImagePaths(message), [message])
  const allImages = useMemo(() => allMessageImagePaths(message), [message])
  const dimensions = useMemo(() => messageImageDimensions(message), [message])
  const files = useMemo(() => messageFileAttachments(message), [message])
  const { heading } = useMemo(() => extractHeadingAndExcerpt(message.text), [message.text])
  const fallback = useMemo(
    () => (message.author.kind === 'agent' ? resolveChannelPublisherFallback(group, store, message.authorName) : undefined),
    [group, store, message.author.kind, message.authorName],
  )
  const authorId = message.author.kind === 'agent' ? message.author.employeeId : undefined
  const authorName = message.author.kind === 'operator' ? uiText('You') : message.authorName
  const canOpenAgent = Boolean(authorId && store.sessions.some((card) => card.id === authorId && !card.deleting))
  const canFilterAuthor = Boolean(authorId && group.members.some((m) => m.id === authorId))
  const isLongPost = postMode && message.text.length > 420
  const collapsed = isLongPost && !expanded

  const toggleSave = async () => {
    if (!actions || saving) return
    setSaving(true)
    try {
      const nextSaved = !saved
      await actions.message(conversation, message.id, { saved: nextSaved })
      if (alive.current) {
        emitAmbientFeedback({
          icon: 'bookmark',
          tone: nextSaved ? 'success' : 'info',
          label: uiText(nextSaved ? 'Saved' : 'Remove from saved'),
        })
      }
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  const handleCopy = async () => {
    if (protectedContent || !message.text.trim()) return
    if (await clipboard.copy(message.text)) {
      if (alive.current) {
        setCopied(true)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => {
          if (alive.current) setCopied(false)
        }, 1600)
        emitAmbientFeedback({ icon: 'check', tone: 'success', label: uiText('Copied to clipboard') })
      }
    }
  }

  const handleAskBot = () => {
    void askBotWithContext({
      title: heading || authorName,
      text: message.text,
      sessions: store.sessions,
      sourceRef: {
        kind: 'chat',
        conversation,
        messageId: message.id,
        title: heading || group.name,
      },
      prepareReply: actions?.prepareReply
        ? (to, reply, textOnly) =>
            actions.prepareReply(to, { conversation: reply.conversation, id: reply.id }, textOnly)
        : undefined,
    })
  }

  const togglePin = async () => {
    if (!actions) return
    setMenu(null)
    const nextPinned = !pinned
    try {
      await api.call('chat.pin', { id: group.id, messageId: message.id, pinned: nextPinned })
      await actions.message(conversation, message.id, { pinned: nextPinned })
      if (alive.current) {
        emitAmbientFeedback({
          icon: 'pinned',
          tone: nextPinned ? 'accent' : 'info',
          label: uiText(nextPinned ? 'Pinned' : 'Unpinned'),
        })
      }
    } catch {}
  }

  const hideMessage = () => {
    if (!actions) return
    setMenu(null)
    void actions.message(conversation, message.id, { hidden: true }).then(() => {
      emitAmbientFeedback({
        icon: 'eye-closed',
        tone: 'info',
        label: uiText('Message hidden'),
        action: { label: uiText('Undo'), onClick: () => void actions.message(conversation, message.id, { hidden: false }) },
      })
    })
  }

  return (
    <article
      className="channel-news-card bot-channel-news-card"
      data-group-message={message.id}
      data-author-id={authorId}
    >
      <header>
        <button
          type="button"
          className="channel-author"
          disabled={!canFilterAuthor && !canOpenAgent}
          onClick={() => {
            if (canFilterAuthor && authorId) onFilterAuthor(authorId)
            else if (canOpenAgent && authorId) onPrivate(authorId)
          }}
        >
          <span className="channel-author-avatar bot-channel-card-avatar">
            <MessageAuthorAvatar
              author={message.author}
              authorName={authorName}
              authorAvatar={message.authorAvatar}
              authorColor={message.authorColor}
              fallbackEmployee={fallback}
              store={store}
            />
          </span>
          <span>
            <strong>{authorName}</strong>
            <small>
              <span>{group.name}</span>
              <b>·</b>
              <time dateTime={new Date(message.createdAt).toISOString()} title={formatMessageDateTime(message.createdAt, true)}>
                {formatMessageDateTime(message.createdAt)}
              </time>
              {message.editedAt && (
                <>
                  <b>·</b>
                  <span>{uiText('Edited')}</span>
                </>
              )}
            </small>
          </span>
        </button>
      </header>
      <div className={`channel-news-body bot-channel-news-body${collapsed ? ' collapsed' : ''}`} data-quote-text="true">
        <MessageRichBody
          group={group.id}
          text={message.text}
          paths={imagePaths}
          layout={message.layout}
          dimensions={dimensions}
          messageId={message.id}
        />
      </div>
      {isLongPost && (
        <button type="button" className="channel-read-more" onClick={() => setExpanded((v) => !v)}>
          <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
          <span>{expanded ? uiText('Show less') : uiText('Read more')}</span>
        </button>
      )}
      {!!message.visualCards?.length && (
        <MessageVisualCards cards={message.visualCards} group={group.id} messageId={message.id} />
      )}
      {files.length > 0 && (
        <div className="bot-channel-card-files">
          {files.map((file) => (
            <MessageFile key={file.path} messageId={message.id} conversation={conversation} file={file} />
          ))}
        </div>
      )}
      <div
        className="channel-card-actions x-tweet-actions bot-channel-card-actions"
        role="toolbar"
        aria-label={isZh ? '文章操作' : 'Post actions'}
      >
        <button
          type="button"
          className="x-tweet-action-btn"
          data-channel-action="ask-bot"
          aria-label={isZh ? '问 Bot' : 'Ask Bot'}
          title={isZh ? '问 Bot' : 'Ask Bot'}
          onClick={(event) => {
            event.stopPropagation()
            handleAskBot()
          }}
        >
          <Bot size={15} />
          <span>{isZh ? '问 Bot' : 'Ask Bot'}</span>
        </button>
        <button
          type="button"
          className={'x-tweet-action-btn' + (saved ? ' is-saved' : '')}
          data-channel-action="save"
          data-active={saved ? 'true' : undefined}
          aria-pressed={saved}
          disabled={saving}
          aria-label={isZh ? '收藏' : 'Save'}
          title={saved ? uiText('Remove from saved') : uiText('Save message')}
          onClick={(event) => {
            event.stopPropagation()
            void toggleSave()
          }}
        >
          <Bookmark size={15} fill={saved ? 'currentColor' : 'none'} />
          <span>{saved ? (isZh ? '已收藏' : 'Saved') : isZh ? '收藏' : 'Save'}</span>
        </button>
        {!protectedContent && message.text.trim() && (
          <button
            type="button"
            className={'x-tweet-action-btn' + (copied ? ' is-copied' : '')}
            aria-label={isZh ? '复制内容' : 'Copy text'}
            title={uiText(copied ? 'Copied to clipboard' : 'Copy text')}
            onClick={(event) => {
              event.stopPropagation()
              void handleCopy()
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? (isZh ? '已复制' : 'Copied') : isZh ? '复制' : 'Copy'}</span>
          </button>
        )}
        <button
          ref={moreBtnRef}
          type="button"
          className="x-tweet-action-btn"
          aria-haspopup="menu"
          aria-expanded={!!menu}
          aria-label={uiText('Message options')}
          title={uiText('Message options')}
          onClick={(event) => {
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            setMenu((prev) => (prev ? null : { x: rect.right, y: rect.bottom + 6 }))
          }}
        >
          <MoreHorizontal size={15} />
        </button>
      </div>
      {menu && (
        <MessageMenu anchor={menu} trigger={moreBtnRef.current} label={uiText('Message options')} onClose={() => setMenu(null)}>
          {canOpenAgent && authorId && (
            <button role="menuitem" onClick={() => { setMenu(null); onPrivate(authorId) }}>
              <Icon name="account" />
              {uiText('Open private chat')}
            </button>
          )}
          {!protectedContent && (
            <button
              role="menuitem"
              onClick={() => {
                setMenu(null)
                actions?.setForward({ messages: [{ conversation, id: message.id }], text: message.text, images: allImages.length })
              }}
            >
              <Icon name="arrow-right" />
              {uiText('Forward message')}
            </button>
          )}
          {!protectedContent && (
            <button
              role="menuitem"
              onClick={() => {
                setMenu(null)
                actions?.setReplyTarget({ conversation, id: message.id, text: message.text, images: allImages.length })
              }}
            >
              <Icon name="reply" />
              {uiText('Reply in another conversation')}
            </button>
          )}
          <button role="menuitem" onClick={() => void togglePin()}>
            <Icon name="pinned" />
            {pinned ? uiText('Unpin message') : uiText('Pin message')}
          </button>
          <button role="menuitem" data-danger="true" onClick={() => { setMenu(null); onWithdraw(message) }}>
            <Icon name="discard" />
            {uiText('Withdraw message')}
          </button>
          <hr />
          <button role="menuitem" data-danger="true" onClick={hideMessage}>
            <Icon name="eye-closed" />
            {uiText('Hide for me')}
          </button>
        </MessageMenu>
      )}
      {isNewest && <span className="reply-seen-marker" data-group-read={message.id} aria-hidden="true" />}
    </article>
  )
})

function BotChannelPostDetailModal({
  message,
  group,
  store,
  conversation,
  onClose,
  onLocateInStream,
  onFilterAuthor,
  onPrivate,
  onWithdraw,
}: {
  message: ChatMessage
  group: ChatGroupView
  store: Store
  conversation: string
  onClose: () => void
  onLocateInStream: () => void
  onFilterAuthor: (employeeId: string) => void
  onPrivate: (employeeId: string) => void
  onWithdraw: (message: ChatMessage) => void
}) {
  useI18n()
  const overlayRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const outsidePress = useRef(false)
  const detailZoom = usePostsZoom(scrollRef, true, `bot-detail:${group.id}:${message.id}`, 1)

  useDialogFocus('.channel-post-detail', true, () => null)

  useLayoutEffect(() => {
    const node = overlayRef.current
    if (!node) return
    const motion =
      panelRef.current &&
      playMessageMotion(
        panelRef.current,
        [
          { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(.985)' },
          { opacity: 1, transform: 'none' },
        ],
        180,
      )
    return () => {
      motion?.cancel()
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isImeComposing(event)) {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  return (
    <div
      ref={overlayRef}
      className="channel-post-detail-overlay"
      onPointerDown={(event) => {
        outsidePress.current = event.target === overlayRef.current
      }}
      onClick={(event) => {
        if (outsidePress.current && event.target === overlayRef.current) onClose()
        outsidePress.current = false
      }}
    >
      <section ref={panelRef} className="channel-post-detail" role="dialog" aria-modal="true" aria-label={group.name}>
        <header className="channel-post-detail-heading">
          <span>{group.name}</span>
          <div className="channel-post-detail-actions">
            <button type="button" className="channel-post-detail-locate" onClick={onLocateInStream}>
              <Icon name="comment-discussion" />
              <span>{uiText('Locate in channel')}</span>
            </button>
            <button type="button" className="channel-post-detail-close" aria-label={uiText('Close')} onClick={onClose}>
              <Icon name="close" />
            </button>
          </div>
        </header>
        <div ref={scrollRef} className="channel-post-detail-scroll">
          <div className="channel-zoom-sizer">
            <div className="channel-zoom-stage">
              <div className="channel-post-detail-stage">
                <BotChannelMessageCard
                  message={message}
                  group={group}
                  store={store}
                  conversation={conversation}
                  onFilterAuthor={(id) => {
                    onClose()
                    onFilterAuthor(id)
                  }}
                  onPrivate={(id) => {
                    onClose()
                    onPrivate(id)
                  }}
                  onWithdraw={(m) => {
                    onClose()
                    onWithdraw(m)
                  }}
                />
              </div>
            </div>
          </div>
        </div>
        <button
          ref={detailZoom.indicator}
          hidden
          type="button"
          className="channel-zoom-indicator is-detail"
          title={uiText('Reset posts size')}
          onClick={() => detailZoom.change(1)}
        />
      </section>
    </div>
  )
}

export const BotChannelConversation = memo(function BotChannelConversation({
  group,
  store,
  sessions,
  onBack,
  onPrivate,
}: {
  group: ChatGroupView
  store: Store
  sessions: Session[]
  onBack: () => void
  onPrivate: (employeeId: string) => void
}) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const conversation = conversationKey('group', group.id)
  const feedKey = 'bot-channel:' + group.id

  const messengerActions = useMessengerActions()!
  const messengerUI = useMessengerUI()!
  const messengerMeta = useMessengerMeta()!

  const savedView = messengerUI.channelViews[feedKey]
  const [view, setView] = useState<ChannelFeedView>(savedView?.view ?? 'conversation')
  const [selectedMembers, setSelectedMembers] = useState<string[]>(savedView?.sourceIds ?? [])
  const [previousMembers, setPreviousMembers] = useState<string[]>(savedView?.previousSourceIds ?? [])
  const viewRef = useRef<ChannelFeedView>(savedView?.view ?? 'conversation')
  const currentZoomScale = savedView?.viewScales?.[view] ?? savedView?.postsScale ?? 1
  const boardColumns = savedView?.boardColumns ?? null

  const changeBoardColumns = useCallback(
    (next: number | null) => {
      messengerActions.rememberChannelView(feedKey, { boardColumns: next })
    },
    [feedKey, messengerActions],
  )

  const cachedInit = readBotChannelCache(group.id)
  const [history, setHistory] = useState<ChatMessage[]>(() => cachedInit?.messages ?? [])
  const [loading, setLoading] = useState(() => !cachedInit)
  const [before, setBefore] = useState<number | null>(() => cachedInit?.nextBefore ?? null)
  const [older, setOlder] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [unreadAfter, setUnreadAfter] = useState<number | null>(() => cachedInit?.unreadAfter ?? null)

  const [searching, setSearching] = useState(false)
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [savedOnly, setSavedOnly] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [away, setAway] = useState(false)
  const [detailMessageId, setDetailMessageId] = useState<string | null>(null)
  const [options, setOptions] = useState<{ x: number; y: number } | null>(null)
  const [editing, setEditing] = useState(false)
  const [migrating, setMigrating] = useState(false)
  const [groupInfoOpen, setGroupInfoOpen] = useState<'overview' | 'members' | 'topics' | null>(null)
  const { value: hosts } = useCatalog<CloudHost>(
    'host.list',
    group.storage?.kind === 'remote',
    (event) => event.channel === 'store:changed' || event.channel === 'hosts:changed',
  )
  const remoteHostName =
    group.storage?.kind === 'remote' && group.storage.hostId
      ? hosts.find((h) => h.id === group.storage?.hostId)?.name || group.storage.hostId
      : undefined
  const [peekEmployeeId, setPeekEmployeeId] = useState<string | null>(null)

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
  const lastHeaderHeight = useRef<number | null>(null)
  const following = useRef(true)
  const positioned = useRef(false)
  const jumping = useRef(false)
  const loadedHistory = useRef<ChatMessage[]>(history)
  loadedHistory.current = history
  const beforeRef = useRef<number | null>(before)
  beforeRef.current = before
  const unreadAfterRef = useRef<number | null>(unreadAfter)
  unreadAfterRef.current = unreadAfter
  const readOrder = useRef(0)
  const loadedInitial = useRef(!!cachedInit)
  const jumpHighlightCleanupRef = useRef<(() => void) | null>(null)

  const surfaceVisible = useIsMessageSurfaceVisible(feedRef)
  const { visible: viewSurfaceVisible, activationEpoch: viewActivationEpoch } = useMessageSurfaceState(sectionRef)
  const viewSurfaceVisibleRef = useRef(viewSurfaceVisible)
  viewSurfaceVisibleRef.current = viewSurfaceVisible

  const closeSearch = () => {
    setSearching(false)
    setInput('')
    setQuery('')
  }

  useEffect(() => {
    const timer = setTimeout(() => setQuery(input.trim()), 160)
    return () => clearTimeout(timer)
  }, [input])
  useEffect(() => {
    if (searching && viewSurfaceVisibleRef.current) searchInput.current?.focus()
  }, [searching])

  const mergeMessages = useCallback(
    (incoming: ChatMessage[], nextBefore: number | null, nextUnread: number | null) => {
      setHistory((prev) => {
        const byId = new Map(prev.map((m) => [m.id, m]))
        for (const msg of incoming) {
          const old = byId.get(msg.id)
          if (!old || (old.editRevision ?? 0) <= (msg.editRevision ?? 0)) byId.set(msg.id, msg)
        }
        const merged = [...byId.values()].sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt)
        writeBotChannelCache(group.id, { messages: merged, nextBefore, unreadAfter: nextUnread })
        return merged
      })
    },
    [group.id],
  )

  const fetchHistory = useCallback(async () => {
    try {
      const [page, metaGroup] = await Promise.all([
        api.call<ChatHistory>('chat.history', { id: group.id, limit: 100 }),
        api.call<ChatGroupView>('chat.get', { id: group.id }).catch(() => null),
      ])
      const derivedUnread = metaGroup?.unread ? metaGroup.readSequence : group.unread ? group.readSequence : null
      const nextUnread = loadedInitial.current ? unreadAfterRef.current : derivedUnread
      const nextBefore = loadedInitial.current ? beforeRef.current : page.nextBefore
      mergeMessages(page.messages, nextBefore, nextUnread)
      if (!loadedInitial.current) {
        beforeRef.current = page.nextBefore
        unreadAfterRef.current = nextUnread
        setBefore(page.nextBefore)
        setUnreadAfter(nextUnread)
        loadedInitial.current = true
      }
      setLoadError('')
    } catch (cause) {
      setLoadError((cause as Error).message)
    } finally {
      setLoading(false)
    }
  }, [group.id, group.unread, group.readSequence, mergeMessages])

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = createRefreshQueue(async () => {
      if (!alive) return
      await fetchHistory()
    })
    void refresh()
    const off = api.onEvent((event) => {
      if (event.channel === 'client:connected') {
        void refresh()
        return
      }
      if (event.channel !== 'chat:changed' || event.payload.id !== group.id) return
      if (!timer) {
        timer = setTimeout(() => {
          timer = undefined
          void refresh()
        }, 40)
      }
    })
    return () => {
      alive = false
      off()
      clearTimeout(timer)
    }
  }, [group.id, fetchHistory])

  const loadOlder = useCallback(async () => {
    if (!before || older) return
    setOlder(true)
    following.current = false
    try {
      const page = await api.call<ChatHistory>('chat.history', { id: group.id, before, limit: 100 })
      mergeMessages(page.messages, page.nextBefore, unreadAfterRef.current)
      beforeRef.current = page.nextBefore
      setBefore(page.nextBefore)
      setLoadError('')
    } catch (cause) {
      setLoadError((cause as Error).message)
    } finally {
      setOlder(false)
    }
  }, [before, older, group.id, mergeMessages])

  const refreshFeed = async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await fetchHistory()
      if (view !== 'conversation') feedRef.current?.scrollTo({ top: 0, behavior: 'instant' })
    } finally {
      setRefreshing(false)
    }
  }

  const activeSessionsByCard = useMemo(() => new Map(sessions.map((s) => [s.cardId ?? s.id, s])), [sessions])

  const activeMessages = useMemo(
    () =>
      history.filter(
        (m) => !m.deletedAt && !messengerMeta.state.messages[messageKey(conversation, m.id)]?.hidden,
      ),
    [history, messengerMeta.state.messages, conversation],
  )

  const savedIds = useMemo(() => {
    const set = new Set<string>()
    for (const msg of activeMessages) {
      if (messengerMeta.state.messages[messageKey(conversation, msg.id)]?.saved) set.add(msg.id)
    }
    return set
  }, [activeMessages, messengerMeta.state.messages, conversation])

  const publishers = useMemo<PublisherItem[]>(() => {
    const counts = new Map<string, number>()
    for (const msg of activeMessages) {
      if (msg.author.kind === 'agent') counts.set(msg.author.employeeId, (counts.get(msg.author.employeeId) ?? 0) + 1)
    }
    return group.members.map((member) => {
      const card = store.sessions.find((c) => c.id === member.id && !c.deleting)
      const live = activeSessionsByCard.get(member.id)
      const working = Boolean((live?.busy || live?.acknowledging) && !live?.approvals?.length)
      return {
        id: member.id,
        title: card?.title ?? member.title,
        card,
        working,
        postCount: counts.get(member.id) ?? 0,
      }
    })
  }, [group.members, store.sessions, activeSessionsByCard, activeMessages])

  const workingPublishers = useMemo(() => publishers.filter((p) => p.working), [publishers])

  // Clean up any stale selectedMembers when publishers change
  useEffect(() => {
    if (selectedMembers.some((id) => !publishers.some((p) => p.id === id))) {
      const valid = selectedMembers.filter((id) => publishers.some((p) => p.id === id))
      setSelectedMembers(valid)
      messengerActions.rememberChannelView(feedKey, { sourceIds: valid })
    }
  }, [publishers, selectedMembers, feedKey, messengerActions])

  const visibleMessages = useMemo(() => {
    const selectedSet = selectedMembers.length ? new Set(selectedMembers) : null
    const needle = query.toLowerCase()
    return activeMessages.filter((msg) => {
      if (selectedSet) {
        if (msg.author.kind !== 'agent' || !selectedSet.has(msg.author.employeeId)) return false
      }
      if (savedOnly && !savedIds.has(msg.id)) return false
      if (needle) {
        const hay = `${msg.authorName} ${msg.text} ${(msg.attachments ?? []).map((a) => a.name).join(' ')}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
  }, [activeMessages, selectedMembers, savedOnly, savedIds, query])

  const newestFirstMessages = useMemo(
    () => [...visibleMessages].sort((a, b) => b.createdAt - a.createdAt || b.sequence - a.sequence),
    [visibleMessages],
  )

  const filtered = Boolean(query || savedOnly)
  const hasFeedContent = visibleMessages.length > 0
  const newestMessage = activeMessages.at(-1)
  const firstUnreadId =
    unreadAfter === null
      ? undefined
      : visibleMessages.find((m) => m.sequence > Math.max(unreadAfter, group.readSequence) && m.author.kind === 'agent')?.id

  const fitHeader = useCallback((measuredHeight?: number) => {
    const node = headerRef.current
    if (!node) return
    const height = measuredHeight !== undefined && measuredHeight > 0 ? Math.round(measuredHeight) : node.offsetHeight
    if (lastHeaderHeight.current === height) return
    lastHeaderHeight.current = height
    node.parentElement?.style.setProperty('--channel-header-height', height + 'px')
  }, [])

  useLayoutEffect(() => {
    lastHeaderHeight.current = null
    fitHeader()
  }, [fitHeader, group.id, publishers.length, searching, loadError])

  useEffect(() => {
    const node = headerRef.current
    if (!node) return
    const observer = new ResizeObserver((entries) => {
      const blockSize = entries[0]?.borderBoxSize?.[0]?.blockSize
      fitHeader(typeof blockSize === 'number' ? blockSize : undefined)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [fitHeader])

  const readingKey = conversation + '/' + view + '/' + JSON.stringify([...selectedMembers].sort())
  const savedReading = useMemo(() => readingPosition(readingKey), [readingKey, viewActivationEpoch])
  const readingItems = view === 'conversation' ? visibleMessages : newestFirstMessages

  const readingMemory = useReadingPosition({
    identity: !filtered ? readingKey : undefined,
    initial: savedReading,
    ready: viewSurfaceVisible && !loading,
    items: readingItems,
    root: feedRef,
    viewport: view === 'conversation' ? viewportRef : view === 'posts' ? postsViewportRef : undefined,
    skip: messengerUI.jump?.conversation === conversation,
    activationEpoch: viewActivationEpoch,
    anchor: view === 'conversation' ? 'bottom' : 'top',
    itemSelector: view === 'board' ? '[data-news-id]' : '[data-chat-item]',
    itemAttr: view === 'board' ? 'newsId' : 'chatItem',
    monotonic: view !== 'board',
    onRestore: (value) => {
      if (view === 'conversation') {
        positioned.current = true
        following.current = value
        setAway(!value)
      }
    },
  })

  const bottomJumpCancelRef = useRef<(() => void) | null>(null)
  const cancelBottomJump = useCallback(() => {
    bottomJumpCancelRef.current?.()
    bottomJumpCancelRef.current = null
  }, [])
  useEffect(() => cancelBottomJump, [cancelBottomJump])
  const olderLoadingRef = useRef(false)
  olderLoadingRef.current = older || loading

  const takeReadingControl = useCallback(() => {
    cancelBottomJump()
    readingMemory.cancelRestore()
    if (view === 'conversation') positioned.current = true
  }, [cancelBottomJump, readingMemory, view])

  const zoom = usePostsZoom(feedRef, hasFeedContent, feedKey + ':' + view, currentZoomScale, {
    maxBaseWidth: view === 'conversation' ? 740 : view === 'posts' ? 760 : undefined,
    onSave: (scale) => messengerActions.rememberChannelView(feedKey, { viewScales: { [view]: scale } }),
    onStart: () => {
      if (feedRef.current?.querySelector('[data-chat-item], [data-news-id]')) {
        takeReadingControl()
        following.current = false
      }
    },
    onEnd: () => {
      const area = feedRef.current
      if (!area) return
      const gap = Math.max(0, area.scrollHeight - area.clientHeight) - area.scrollTop
      if (view === 'conversation' && positioned.current) {
        following.current = gap < 5
      }
      setAway(gap > 80)
      readingMemory.remember()
    },
  })

  const syncAway = useCallback(() => {
    const el = feedRef.current
    if (!el) {
      setAway(false)
      return
    }
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    const gap = maxScroll - el.scrollTop
    if (viewRef.current === 'conversation' && positioned.current && !jumping.current) {
      following.current = gap < 5
    }
    setAway(gap > 80)
  }, [])

  const latest = useCallback(() => {
    following.current = true
    setAway(false)
    const el = feedRef.current
    if (!el) return
    if (viewportRef.current?.managed) {
      viewportRef.current.scrollToEnd()
      requestAnimationFrame(() => {
        if (following.current && feedRef.current && viewRef.current === 'conversation') {
          viewportRef.current?.scrollToEnd()
          feedRef.current.scrollTop = feedRef.current.scrollHeight
        }
      })
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: 'instant' })
    }
  }, [])

  const acknowledgeLatest = useCallback(
    async (passive = false) => {
      const last = loadedHistory.current.at(-1)
      if (last) {
        const result = await api.call<{ acknowledged: boolean }>('chat.acknowledge', {
          id: group.id,
          messageId: last.id,
        })
        if (!result.acknowledged) {
          if (passive) return
          throw Error(uiText('Activate this window before marking messages as read.'))
        }
      }
      await messengerActions.conversations([conversation], { unread: false })
      unreadAfterRef.current = null
      setUnreadAfter(null)
    },
    [group.id, conversation, messengerActions],
  )

  const bottomReadError = useReadAtBottom(
    feedRef,
    group.id + ':' + view + ':' + selectedMembers.join(','),
    view === 'conversation' &&
      !loading &&
      !filtered &&
      !searching &&
      !detailMessageId &&
      !editing &&
      !groupInfoOpen &&
      !options &&
      !messengerUI.library &&
      !messengerUI.forward &&
      !jumping.current &&
      Boolean(group.unread || messengerMeta.state.conversations[conversation]?.unread),
    acknowledgeLatest,
  )

  useVisibleReceipt(
    feedRef,
    newestMessage && group.unread
      ? {
          key: group.id + ':' + newestMessage.id,
          selector: `[data-group-read="${newestMessage.id}"]`,
          command: 'chat.acknowledge',
          args: { id: group.id, messageId: newestMessage.id },
        }
      : undefined,
    viewSurfaceVisible && messengerMeta.ready && !readingMemory.restoring && !editing && !groupInfoOpen && !detailMessageId && !messengerUI.library,
    group.id,
  )

  useLayoutEffect(() => {
    if (
      !viewSurfaceVisible ||
      view !== 'conversation' ||
      loading ||
      readingMemory.restoring ||
      jumping.current ||
      messengerUI.jump?.conversation === conversation
    )
      return
    if (!positioned.current) {
      latest()
      positioned.current = true
    } else if (following.current) {
      latest()
    }
  }, [viewSurfaceVisible, view, loading, visibleMessages.length, readingMemory.restoring, latest, messengerUI.jump, conversation])

  useEffect(() => {
    const el = feedRef.current
    if (!el) return
    const check = () => {
      if (
        view === 'conversation' &&
        positioned.current &&
        following.current &&
        !jumping.current &&
        !readingMemory.restoring
      ) {
        latest()
      } else {
        syncAway()
      }
    }
    const observer = new ResizeObserver(check)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [view, hasFeedContent, latest, syncAway, readingMemory.restoring])

  useEffect(() => {
    if (!viewSurfaceVisible) return
    if (!hasFeedContent) {
      setAway(false)
      return
    }
    const raf = requestAnimationFrame(() => syncAway())
    return () => cancelAnimationFrame(raf)
  }, [viewSurfaceVisible, view, hasFeedContent, visibleMessages.length, loading, syncAway])

  useLayoutEffect(() => {
    if (!viewSurfaceVisible) {
      jumpHighlightCleanupRef.current?.()
      jumpHighlightCleanupRef.current = null
      setDetailMessageId(null)
      setOptions(null)
      setEditing(false)
      setGroupInfoOpen(null)
      setPeekEmployeeId(null)
    }
  }, [viewSurfaceVisible])

  const chooseMembers = useCallback(
    (ids: string[], previous = previousMembers) => {
      readingMemory.rememberNow()
      setSelectedMembers(ids)
      setPreviousMembers(previous)
      setDetailMessageId(null)
      following.current = viewRef.current === 'conversation'
      positioned.current = false
      messengerActions.rememberChannelView(feedKey, {
        view: viewRef.current,
        sourceIds: ids,
        previousSourceIds: previous,
      })
    },
    [feedKey, messengerActions, previousMembers, readingMemory],
  )

  const toggleAllMembers = useCallback(() => {
    if (selectedMembers.length) {
      chooseMembers([], selectedMembers)
    } else {
      chooseMembers(previousMembers.filter((id) => publishers.some((p) => p.id === id)))
    }
  }, [selectedMembers, previousMembers, publishers, chooseMembers])

  const filterToSingleAuthor = useCallback(
    (employeeId: string) => {
      if (selectedMembers.length === 1 && selectedMembers[0] === employeeId) {
        chooseMembers([], [employeeId])
      } else {
        chooseMembers([employeeId], selectedMembers)
      }
    },
    [selectedMembers, chooseMembers],
  )

  const changeView = useCallback(
    (next: ChannelFeedView) => {
      if (next === viewRef.current) return
      cancelBottomJump()
      readingMemory.rememberNow()
      viewRef.current = next
      following.current = next === 'conversation'
      positioned.current = false
      setView(next)
      setAway(false)
      messengerActions.rememberChannelView(feedKey, {
        view: next,
        sourceIds: selectedMembers,
        previousSourceIds: previousMembers,
      })
    },
    [feedKey, messengerActions, previousMembers, readingMemory, selectedMembers],
  )

  useLayoutEffect(() => {
    const el = feedRef.current
    if (!el || view === 'conversation' || filtered || jumping.current || messengerUI.jump?.conversation === conversation) return
    if (!readingPosition(readingKey)) el.scrollTop = 0
  }, [view, readingKey, filtered, conversation, messengerUI.jump])

  const prevScopeRef = useRef<{ view: ChannelFeedView; members: string } | null>(null)
  useLayoutEffect(() => {
    const membersKey = selectedMembers.join(',')
    const prev = prevScopeRef.current
    prevScopeRef.current = { view, members: membersKey }
    if (!prev || (prev.view === view && prev.members === membersKey)) return
    const node = feedRef.current
    if (!node) return
    const anim = playMessageMotion(node, [{ opacity: 0.78 }, { opacity: 1 }], 95)
    return () => anim?.cancel()
  }, [view, selectedMembers])

  // Record Hub navigation location & Cmd+K actions
  useEffect(() => {
    if (!viewSurfaceVisible) return
    recordHubHistoryLocation({
      kind: 'chat',
      conversation,
      title: group.name,
    })
  }, [viewSurfaceVisible, conversation, group.name])

  useEffect(() => {
    if (!viewSurfaceVisible) return
    const sourceKey = 'bot-channel:' + group.id
    return registerHubContextActions(sourceKey, [
      {
        id: sourceKey + ':saved',
        title: savedOnly ? (isZh ? `显示「${group.name}」全部发布` : `Show all posts in ${group.name}`) : isZh ? `筛选「${group.name}」已收藏内容` : `Show saved posts in ${group.name}`,
        icon: 'bookmark',
        badge: 'Channels',
        keywords: 'saved bookmark channel 收藏 频道',
        run: () => setSavedOnly((v) => !v),
      },
      {
        id: sourceKey + ':view',
        title: view === 'board' ? (isZh ? `切换「${group.name}」为频道流视图` : `Switch ${group.name} to Channel view`) : isZh ? `切换「${group.name}」为看板视图` : `Switch ${group.name} to Board view`,
        icon: 'layout',
        badge: 'Channels',
        keywords: 'board channel posts view 看板 视图',
        run: () => changeView(view === 'board' ? 'conversation' : 'board'),
      },
      {
        id: sourceKey + ':settings',
        title: isZh ? `管理「${group.name}」发布员与设置` : `Manage ${group.name} publishers & settings`,
        icon: 'settings-gear',
        badge: 'Channels',
        keywords: 'manage publishers channel settings 管理 发布员 设置',
        run: () => setEditing(true),
      },
    ])
  }, [viewSurfaceVisible, group.id, group.name, savedOnly, view, isZh, changeView])

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      const el = sectionRef.current
      if (!viewSurfaceVisibleRef.current || !el || !el.isConnected || el.closest('[hidden], [inert], [data-view-frozen="true"]')) return
      if (isImeComposing(event)) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f' && !hasVisibleModalDialog()) {
        event.preventDefault()
        setSearching(true)
        searchInput.current?.focus()
      }
    }
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  const applyJumpHighlight = useCallback((node: HTMLElement, body: string, quote?: MessageQuote) => {
    jumpHighlightCleanupRef.current?.()
    node.dataset.messageJump = 'true'
    node.dataset.replyHighlight = 'true'
    const stopQuote = quote && node.querySelector('[data-quote-text]') ? highlightQuote(node, body, quote) : () => {}
    const timer = setTimeout(() => {
      if (node.isConnected) {
        delete node.dataset.messageJump
        delete node.dataset.replyHighlight
      }
      stopQuote()
      if (jumpHighlightCleanupRef.current === cleanup) jumpHighlightCleanupRef.current = null
    }, 2400)
    const cleanup = () => {
      clearTimeout(timer)
      stopQuote()
      if (node.isConnected) {
        delete node.dataset.messageJump
        delete node.dataset.replyHighlight
      }
    }
    jumpHighlightCleanupRef.current = cleanup
  }, [])

  const scrollFeedNodeToCenter = useCallback((node: HTMLElement) => {
    const area = feedRef.current
    if (!area || !node.isConnected) return
    const areaRect = area.getBoundingClientRect()
    const nodeRect = node.getBoundingClientRect()
    const scale = area.offsetHeight ? areaRect.height / area.offsetHeight : 1
    const headerOverlap = headerRef.current
      ? Math.max(0, headerRef.current.getBoundingClientRect().bottom - areaRect.top)
      : 0
    const visibleHeight = Math.max(80, areaRect.height - headerOverlap)
    const targetTop = areaRect.top + headerOverlap + Math.max(16, (visibleHeight - nodeRect.height) / 2)
    const delta = (nodeRect.top - targetTop) / scale
    const maxScroll = Math.max(0, area.scrollHeight - area.clientHeight)
    area.scrollTop = Math.min(maxScroll, Math.max(0, area.scrollTop + delta))
  }, [])

  const locateInCurrentView = useCallback(
    async (messageId: string, quote?: MessageQuote) => {
      // Preserve current view mode (Board / Posts / Channel) and never open the detail modal.
      setDetailMessageId(null)
      readingMemory.cancelRestore()
      const waitFrames = (count = 2) =>
        new Promise<void>((resolve) => {
          const step = (left: number) => {
            if (left <= 0) resolve()
            else requestAnimationFrame(() => step(left - 1))
          }
          step(count)
        })

      // Load older pages if the message isn't in loaded history yet.
      let pagesLoaded = 0
      while (!loadedHistory.current.some((m) => m.id === messageId) && beforeRef.current && pagesLoaded < 6) {
        const prevCount = loadedHistory.current.length
        pagesLoaded++
        await loadOlder()
        await waitFrames(1)
        if (loadedHistory.current.length <= prevCount) break
      }

      const targetMsg = loadedHistory.current.find((m) => m.id === messageId)
      let filterCleared = false
      if (savedOnly && !savedIds.has(messageId)) {
        setSavedOnly(false)
        filterCleared = true
      }
      if (query && !visibleMessages.some((m) => m.id === messageId)) {
        setInput('')
        setQuery('')
        filterCleared = true
      }
      if (
        selectedMembers.length > 0 &&
        targetMsg &&
        !(targetMsg.author.kind === 'agent' && selectedMembers.includes(targetMsg.author.employeeId))
      ) {
        chooseMembers([])
        filterCleared = true
      }

      following.current = false
      jumping.current = true
      try {
        await waitFrames(filterCleared ? 3 : 2)
        const activeView = viewRef.current
        let node: HTMLElement | null = null
        if (activeView === 'board') {
          node = feedRef.current?.querySelector<HTMLElement>(`[data-news-id="${CSS.escape(messageId)}"]`) ?? null
          if (node) {
            scrollFeedNodeToCenter(node)
            await waitFrames(2)
            if (node.isConnected) scrollFeedNodeToCenter(node)
          }
        } else if (activeView === 'posts') {
          const virtualized = Boolean(
            postsViewportRef.current?.managed && newestFirstMessages.length > BOT_CHANNEL_VIRTUALIZE_THRESHOLD,
          )
          node = virtualized
            ? await postsViewportRef.current!.scrollToMessage(messageId, { block: 'center' })
            : (feedRef.current?.querySelector<HTMLElement>(`[data-chat-item="${CSS.escape(messageId)}"]`) ?? null)
          if (node) scrollFeedNodeToCenter(node)
        } else {
          const virtualized = Boolean(
            viewportRef.current?.managed && visibleMessages.length > BOT_CHANNEL_VIRTUALIZE_THRESHOLD,
          )
          node = virtualized
            ? await viewportRef.current!.scrollToMessage(messageId, { block: 'center' })
            : (feedRef.current?.querySelector<HTMLElement>(`[data-chat-item="${CSS.escape(messageId)}"]`) ?? null)
          if (node) scrollFeedNodeToCenter(node)
          positioned.current = true
        }

        if (node && node.isConnected) {
          applyJumpHighlight(node, targetMsg?.text ?? '', quote)
          if (feedRef.current) {
            const gap = Math.max(0, feedRef.current.scrollHeight - feedRef.current.clientHeight) - feedRef.current.scrollTop
            setAway(gap > 80)
          }
          readingMemory.remember()
        }
      } finally {
        jumping.current = false
      }
    },
    [
      readingMemory,
      loadOlder,
      savedOnly,
      savedIds,
      query,
      visibleMessages,
      newestFirstMessages.length,
      selectedMembers,
      chooseMembers,
      scrollFeedNodeToCenter,
      applyJumpHighlight,
    ],
  )

  const locateInStream = useCallback(
    async (messageId: string, quote?: MessageQuote) => {
      setDetailMessageId(null)
      setInput('')
      setQuery('')
      setSavedOnly(false)
      if (selectedMembers.length) chooseMembers([])
      if (viewRef.current !== 'conversation') changeView('conversation')
      await locateInCurrentView(messageId, quote)
    },
    [selectedMembers.length, chooseMembers, changeView, locateInCurrentView],
  )

  useChatTargetJump(conversation, feedRef)
  useLayoutEffect(() => {
    if (!viewSurfaceVisible || loading) return
    const target = messengerUI.jump
    if (target?.conversation !== conversation) return
    if (!isSurfaceNodeActive(sectionRef.current)) return
    let cancelled = false
    void locateInCurrentView(target.id, target.quote).then(() => {
      if (!cancelled) messengerActions.setJump((prev) => (prev === target ? null : prev))
    })
    return () => {
      cancelled = true
    }
  }, [messengerUI.jump, conversation, viewSurfaceVisible, loading, locateInCurrentView, messengerActions])

  const withdrawMessage = useCallback(
    async (message: ChatMessage) => {
      try {
        const updated = await api.call<ChatMessage>('chat.delete', { id: group.id, messageId: message.id })
        mergeMessages([updated], beforeRef.current, unreadAfterRef.current)
      } catch (cause) {
        setLoadError((cause as Error).message)
      }
    },
    [group.id, mergeMessages],
  )

  const galleryImages = useMemo(
    () =>
      activeMessages.flatMap((message) =>
        messageGalleryItems(
          { group: group.id, messageId: message.id },
          allMessageImagePaths(message),
          message.text,
          Object.fromEntries(
            (message.attachments ?? []).filter((file) => file.kind === 'image').map((file) => [file.path, file.name]),
          ),
          message.layout,
        ),
      ),
    [activeMessages, group.id],
  )
  const galleryValue = useMemo(() => ({ images: galleryImages, history: { conversation } }), [galleryImages, conversation])

  const quoteMessages = useMemo(
    () =>
      visibleMessages.map((m) => ({
        id: m.id,
        source: m.text,
        authorName: m.author.kind === 'operator' ? uiText('You') : m.authorName,
      })),
    [visibleMessages],
  )

  const handleQuote = useCallback(
    (id: string, quote: MessageQuote) => {
      const msg = activeMessages.find((m) => m.id === id)
      if (!msg) return
      messengerActions.setReplyTarget({
        conversation,
        id,
        quote,
        text: quote.text || msg.text,
        images: msg.attachments?.length ?? 0,
      })
    },
    [activeMessages, conversation, messengerActions],
  )

  const handlePublisherAvatarClick = useCallback(
    (employeeId: string, working: boolean) => {
      if (working) {
        setPeekEmployeeId((cur) => (cur === employeeId ? null : employeeId))
      } else if (store.sessions.some((c) => c.id === employeeId && !c.deleting)) {
        onPrivate(employeeId)
      }
    },
    [store.sessions, onPrivate],
  )

  const activeSinglePublisher =
    selectedMembers.length === 1 ? publishers.find((p) => p.id === selectedMembers[0]) : undefined
  const detailMessage = detailMessageId ? activeMessages.find((m) => m.id === detailMessageId) ?? null : null
  const totalPosts = activeMessages.length
  const shownPosts = visibleMessages.length
  const jumpUnread = useMemo(() => {
    if (!group.unread) return 0
    const floor = Math.max(unreadAfter ?? 0, group.readSequence)
    return activeMessages.filter((m) => m.sequence > floor && m.author.kind === 'agent').length
  }, [group.unread, group.readSequence, unreadAfter, activeMessages])
  const showJump =
    hasFeedContent &&
    (view === 'conversation'
      ? away || (!filtered && (jumpUnread > 0 || group.unread) && !following.current)
      : away)
  const jumpToBottom = useCallback(() => {
    if (view === 'conversation') {
      latest()
      void acknowledgeLatest(true).catch(() => {})
      return
    }
    const el = feedRef.current
    if (!el) return
    cancelBottomJump()
    const needsSettle =
      view === 'posts' &&
      ((postsViewportRef.current?.managed && newestFirstMessages.length > BOT_CHANNEL_VIRTUALIZE_THRESHOLD) ||
        olderLoadingRef.current)
    if (needsSettle) {
      let raf = 0
      let stopped = false
      let stable = 0
      let lastHeight = -1
      const started = performance.now()
      const stop = () => {
        if (stopped) return
        stopped = true
        if (raf) cancelAnimationFrame(raf)
        if (bottomJumpCancelRef.current === stop) bottomJumpCancelRef.current = null
      }
      bottomJumpCancelRef.current = stop
      const step = () => {
        raf = 0
        if (stopped || !feedRef.current || viewRef.current !== 'posts') {
          stop()
          return
        }
        const area = feedRef.current
        if (postsViewportRef.current?.managed) postsViewportRef.current.scrollToEnd()
        area.scrollTop = area.scrollHeight
        const maxScroll = Math.max(0, area.scrollHeight - area.clientHeight)
        const gap = maxScroll - area.scrollTop
        if (gap <= 2 && !olderLoadingRef.current && area.scrollHeight === lastHeight) {
          stable++
        } else {
          stable = 0
          lastHeight = area.scrollHeight
        }
        if (stable >= 5 || performance.now() - started > 1800) {
          stop()
          syncAway()
          return
        }
        raf = requestAnimationFrame(step)
      }
      setAway(false)
      step()
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      setAway(false)
    }
  }, [view, latest, acknowledgeLatest, newestFirstMessages.length, cancelBottomJump, syncAway])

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
              store={store}
              conversation={conversation}
              isNewest={message.id === newestMessage?.id}
              onFilterAuthor={filterToSingleAuthor}
              onPrivate={onPrivate}
              onWithdraw={withdrawMessage}
            />
          </div>
        </Fragment>
      )
    },
    [visibleMessages, firstUnreadId, group, store, conversation, newestMessage?.id, filterToSingleAuthor, onPrivate, withdrawMessage],
  )

  const renderPostsEntry = useCallback(
    (message: ChatMessage) => (
      <div className="channel-posts-item" data-chat-item={message.id} key={message.id}>
        <BotChannelMessageCard
          postMode
          message={message}
          group={group}
          store={store}
          conversation={conversation}
          isNewest={message.id === newestMessage?.id}
          onFilterAuthor={filterToSingleAuthor}
          onPrivate={onPrivate}
          onWithdraw={withdrawMessage}
        />
      </div>
    ),
    [group, store, conversation, newestMessage?.id, filterToSingleAuthor, onPrivate, withdrawMessage],
  )

  return (
    <section
      ref={sectionRef}
      className="message-conversation channel-conversation bot-channel-conversation"
      data-channel-triage-root="true"
      data-channel-id={group.id}
      data-bot-channel-id={group.id}
      data-feed-view={view}
      aria-label={uiText('Channel {0}', [group.name])}
    >
      <FloatingScrollDate scrollRef={feedRef} active={view === 'conversation'} className="is-channel" />

      <div
        ref={headerRef}
        className="channel-reader-header"
        onPointerDownCapture={(event) =>
          handleTelegramRipplePointerDown(event, '.channel-view-switch > button, .message-thread-actions button')
        }
        onClickCapture={(event) =>
          handleTelegramRippleClick(event, '.channel-view-switch > button, .message-thread-actions button')
        }
      >
        <header className="message-thread-header">
          <div className="channel-header-left">
            <button className="message-back" aria-label={uiText('Back to conversations')} onClick={onBack}>
              <Icon name="arrow-left" />
            </button>
            <div className="message-person channel-person">
              <button
                type="button"
                className="channel-header-avatar bot-channel-header-avatar"
                aria-label={uiText('Channel information')}
                onClick={() => {
                  if (activeSinglePublisher?.card) onPrivate(activeSinglePublisher.id)
                  else setGroupInfoOpen('overview')
                }}
              >
                {activeSinglePublisher ? (
                  <span className="bot-channel-header-portrait">
                    <EmployeePortrait
                      employeeId={activeSinglePublisher.id}
                      avatar={activeSinglePublisher.card?.avatar ?? (activeSinglePublisher.card?.engine === 'codex' ? 'robot' : 'cat')}
                      color={activeSinglePublisher.card?.color}
                    />
                  </span>
                ) : (
                  <GroupAvatar group={group} store={store} />
                )}
              </button>
              <div className="channel-identity-copy">
                <div className="channel-identity-line">
                  <strong>{activeSinglePublisher ? activeSinglePublisher.title : group.name}</strong>
                  {activeSinglePublisher?.card && (
                    <EmployeeHostBadge employee={activeSinglePublisher.card} hosts={hosts} size="xs" />
                  )}
                  {group.storage?.kind === 'remote' && (
                    <span
                      className="channel-header-host-pill"
                      title={group.storage.directory || remoteHostName || uiText('Cloud host')}
                    >
                      <Icon name="server" />
                      <span>{remoteHostName || uiText('Cloud host')}</span>
                    </span>
                  )}
                </div>
                <small className="channel-header-subtitle">
                  <span>
                    {activeSinglePublisher
                      ? group.name
                      : uiText(publishers.length === 1 ? '{0} publisher' : '{0} publishers', [publishers.length])}
                  </span>
                  {shownPosts > 0 && (
                    <>
                      <b>·</b>
                      <span>{uiText(shownPosts === 1 ? '{0} post' : '{0} posts', [shownPosts])}</span>
                    </>
                  )}
                  {workingPublishers.length > 0 && (
                    <>
                      <b>·</b>
                      <button
                        type="button"
                        className="bot-channel-header-working"
                        onClick={() => setPeekEmployeeId(workingPublishers[0].id)}
                        title={uiText('Inspect live progress')}
                      >
                        <span className="bot-channel-chip-working" aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span>
                          {workingPublishers.length === 1
                            ? uiText('{0} working', [1])
                            : uiText('{0} working', [workingPublishers.length])}
                        </span>
                      </button>
                    </>
                  )}
                </small>
              </div>
            </div>
          </div>

          <ChannelViewSwitch value={view} onChange={changeView} />

          <div className="channel-header-right">
            {view === 'board' && <BoardColumnsControl value={boardColumns} onChange={changeBoardColumns} />}
            <div className="message-thread-actions">
              <button
                aria-label={uiText('Search channel')}
                aria-pressed={searching}
                title={uiText('Search channel')}
                onClick={() => (searching ? closeSearch() : setSearching(true))}
              >
                <Icon name="search" />
              </button>
              <button
                aria-label={uiText('Saved articles')}
                aria-pressed={savedOnly}
                title={uiText('Saved articles')}
                onClick={() => {
                  const next = !savedOnly
                  setSavedOnly(next)
                  following.current = !next
                  if (next && feedRef.current) feedRef.current.scrollTop = 0
                }}
              >
                <Icon name="bookmark" />
              </button>
              <button
                ref={optionsButton}
                aria-label={uiText('Channel options')}
                title={uiText('Channel options')}
                aria-haspopup="menu"
                aria-expanded={!!options}
                onClick={(event) => {
                  const box = event.currentTarget.getBoundingClientRect()
                  setOptions(options ? null : { x: box.right - 256, y: box.bottom + 8 })
                }}
              >
                <Icon name={refreshing ? 'loading' : 'settings-gear'} />
              </button>
            </div>
          </div>
        </header>

        {publishers.length > 0 && (
          <BotChannelPublisherTabs
            publishers={publishers}
            values={selectedMembers}
            onChange={(ids) => chooseMembers(ids)}
            onAll={toggleAllMembers}
            onAvatarClick={handlePublisherAvatarClick}
          />
        )}

        {searching && (
          <label className="channel-feed-search">
            <Icon name="search" />
            <input
              ref={searchInput}
              value={input}
              aria-label={uiText('Search channel posts')}
              placeholder={uiText('Search posts…')}
              onChange={(event) => {
                const val = event.target.value
                setInput(val)
                following.current = !val.trim()
                if (val.trim() && feedRef.current) feedRef.current.scrollTop = 0
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !isImeComposing(event)) closeSearch()
              }}
            />
            <button aria-label={uiText('Close search')} onClick={closeSearch}>
              <Icon name="close" />
            </button>
          </label>
        )}

        {(loadError || bottomReadError.error) && (
          <p className="channel-inline-error" role="alert">
            <span>{uiText(loadError || bottomReadError.error)}</span>
            <button onClick={() => void fetchHistory()}>{uiText('Retry')}</button>
          </p>
        )}

        <div ref={progressTrack} className="reading-progress-track" aria-hidden="true">
          <span ref={progressFill} className="reading-progress-fill" />
        </div>
      </div>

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
          onPointerDown={takeReadingControl}
          onTouchMove={(event) => {
            if (event.touches.length === 1) takeReadingControl()
          }}
          onKeyDown={(event) => {
            if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) {
              takeReadingControl()
              if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) following.current = false
              else if (event.key === 'End') following.current = true
            }
          }}
          onWheel={(event) => {
            if (event.ctrlKey) return
            if (event.deltaY) {
              takeReadingControl()
              if (view === 'conversation' && event.deltaY < 0) {
                following.current = false
                if ((feedRef.current?.scrollTop ?? Infinity) < 120 && before && !older) void loadOlder()
              }
            }
          }}
          onScroll={() => {
            if (scrollRaf.current) return
            scrollRaf.current = requestAnimationFrame(() => {
              scrollRaf.current = 0
              const el = feedRef.current
              if (!el) return
              const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
              if (progressTrack.current && progressFill.current) {
                const active = maxScroll > 120 && el.scrollTop > 10
                progressTrack.current.dataset.active = active ? 'true' : 'false'
                if (active) progressFill.current.style.transform = `scaleX(${Math.min(1, Math.max(0, el.scrollTop / maxScroll))})`
              }
              if (el.dataset.channelZooming) return
              const gap = maxScroll - el.scrollTop
              if (view === 'conversation') {
                if (positioned.current && !jumping.current) following.current = gap < 5
                setAway(gap > 80)
                readingMemory.remember()
                if (el.scrollTop < 120 && before && !older) void loadOlder()
              } else {
                setAway(gap > 80)
                readingMemory.remember()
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
                    avatar={activeSinglePublisher.card?.avatar ?? (activeSinglePublisher.card?.engine === 'codex' ? 'robot' : 'cat')}
                    color={activeSinglePublisher.card?.color}
                    large
                  />
                </span>
              ) : (
                <GroupAvatar group={group} store={store} large />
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
                <button
                  type="button"
                  onClick={() => {
                    setInput('')
                    setQuery('')
                    setSavedOnly(false)
                    if (selectedMembers.length) chooseMembers([])
                  }}
                >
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
                    <button
                      className="channel-load-more"
                      disabled={loading || older}
                      onClick={() => void loadOlder()}
                    >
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
                      contentScale={zoom.value}
                      renderAllBelow={BOT_CHANNEL_VIRTUALIZE_THRESHOLD}
                      following={() => false}
                      onProgrammaticScroll={() => {}}
                      renderItem={renderPostsEntry}
                    />
                    <div className="channel-posts-sentinel">
                      {older ? (
                        <span>{uiText('Loading…')}</span>
                      ) : before ? (
                        <button type="button" onClick={() => void loadOlder()}>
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
                      store={store}
                      conversation={conversation}
                      savedIds={savedIds}
                      columns={boardColumns}
                      onOpen={(msg) => setDetailMessageId(msg.id)}
                      onFilterAuthor={filterToSingleAuthor}
                    />
                    {before && (
                      <button
                        className="channel-load-more"
                        disabled={loading || older}
                        onClick={() => void loadOlder()}
                      >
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
                    contentScale={zoom.value}
                    renderAllBelow={BOT_CHANNEL_VIRTUALIZE_THRESHOLD}
                    following={() => following.current}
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
        enabled={
          surfaceVisible &&
          view !== 'board' &&
          !detailMessageId &&
          !editing &&
          !groupInfoOpen &&
          !options &&
          !peekEmployeeId &&
          !messengerUI.library &&
          !messengerUI.forward &&
          !messengerUI.replyTarget
        }
        onQuote={handleQuote}
      />

      <button
        ref={zoom.indicator}
        hidden
        type="button"
        className="channel-zoom-indicator"
        title={uiText('Reset posts size')}
        onClick={() => zoom.change(1)}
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
          onClick={jumpToBottom}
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
            <button
              onClick={() => {
                setInput('')
                setQuery('')
                setSavedOnly(false)
                following.current = true
              }}
            >
              <Icon name="arrow-left" />
              {uiText('Back to channel conversation')}
            </button>
          </div>
        )}
      </div>

      {viewSurfaceVisible && detailMessage && (
        <MessageGalleryContext.Provider value={galleryValue}>
          <BotChannelPostDetailModal
            message={detailMessage}
            group={group}
            store={store}
            conversation={conversation}
            onClose={() => setDetailMessageId(null)}
            onLocateInStream={() => void locateInStream(detailMessage.id)}
            onFilterAuthor={filterToSingleAuthor}
            onPrivate={onPrivate}
            onWithdraw={withdrawMessage}
          />
        </MessageGalleryContext.Provider>
      )}

      {viewSurfaceVisible && options && (
        <MessageMenu
          anchor={options}
          trigger={optionsButton.current}
          label={uiText('Channel options')}
          className="channel-options-menu"
          onClose={() => setOptions(null)}
        >
          <span className="messenger-menu-label">{group.name}</span>
          {view !== 'conversation' && (
            <button
              role="menuitem"
              disabled={refreshing}
              onClick={() => {
                setOptions(null)
                void refreshFeed()
              }}
            >
              <Icon name="refresh" />
              {uiText(view === 'board' ? 'Refresh board' : 'Refresh posts')}
            </button>
          )}
          <button
            role="menuitemcheckbox"
            aria-checked={savedOnly}
            onClick={() => {
              setOptions(null)
              setSavedOnly((v) => !v)
              following.current = true
            }}
          >
            <Icon name="bookmark" />
            {uiText('Saved articles')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setOptions(null)
              messengerActions.setLibrary({ conversation, filter: 'files' })
            }}
          >
            <Icon name="file-text" />
            {uiText('Shared media, files and links')}
          </button>
          {workingPublishers.length > 0 && (
            <button
              role="menuitem"
              onClick={() => {
                setOptions(null)
                setPeekEmployeeId(workingPublishers[0].id)
              }}
            >
              <Icon name="pulse" />
              {isZh ? `查看工作进度 (${workingPublishers.length})` : `Live progress (${workingPublishers.length})`}
            </button>
          )}
          <div className="channel-posts-zoom" role="group" aria-label={uiText('Posts size')}>
            <span>{uiText('Posts size')}</span>
            <button aria-label={uiText('Zoom out posts')} disabled={zoom.value <= 0.5} onClick={() => zoom.change(zoom.value - 0.1)}>
              <Icon name="zoom-out" />
            </button>
            <button aria-label={uiText('Reset posts size')} title={uiText('Pinch to resize posts')} onClick={() => zoom.change(1)}>
              {Math.round(zoom.value * 100)}%
            </button>
            <button aria-label={uiText('Zoom in posts')} disabled={zoom.value >= 2} onClick={() => zoom.change(zoom.value + 0.1)}>
              <Icon name="zoom-in" />
            </button>
          </div>
          <hr />
          <button
            role="menuitem"
            onClick={() => {
              setOptions(null)
              setEditing(true)
            }}
          >
            <Icon name="settings-gear" />
            {uiText('Manage channel')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setOptions(null)
              setMigrating(true)
            }}
          >
            <Icon name="arrow-swap" />
            {uiText('Migrate storage…')}
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setOptions(null)
              setGroupInfoOpen('overview')
            }}
          >
            <Icon name="info" />
            {uiText('Channel info')}
          </button>
        </MessageMenu>
      )}

      {viewSurfaceVisible && peekEmployeeId && (
        <AgentLivePeekDrawer
          employeeId={peekEmployeeId}
          employees={store.sessions}
          sessions={sessions}
          groupMembers={group.memberIds}
          onSelectEmployee={setPeekEmployeeId}
          onOpenPrivate={onPrivate}
          onOpenWorkbench={(id) => void api.call('view.open', { kind: 'conversation', employee: id })}
          onClose={() => setPeekEmployeeId(null)}
        />
      )}

      {viewSurfaceVisible && groupInfoOpen && (
        <GroupHub
          group={group}
          store={store}
          initialTab={groupInfoOpen}
          onClose={() => setGroupInfoOpen(null)}
          onManage={() => setEditing(true)}
          onPrivate={onPrivate}
          onTopic={() => {}}
        />
      )}

      {viewSurfaceVisible && editing && (
        <GroupEditor group={group} store={store} onClose={() => setEditing(false)} onSaved={() => setEditing(false)} />
      )}

      {viewSurfaceVisible && migrating && (
        <Suspense fallback={null}>
          <StorageMigrationModal
            entityKind="bot-channel"
            entityId={group.id}
            entityName={group.name}
            expectedRevision={group.revision}
            current={{
              kind: group.storage?.kind ?? 'local',
              hostId: group.storage?.hostId,
              hostName: remoteHostName,
              directory: group.storage?.directory ?? '',
            }}
            onClose={() => setMigrating(false)}
            onMigrated={() => {
              void fetchHistory()
            }}
          />
        </Suspense>
      )}
    </section>
  )
})
