import { formatMessageClock, formatMessageDateTime, formatShortMonthDay } from '../message-time'
import { imageDragAttrs } from '../chat/nativeImageDrag'
import { ChannelDocument } from './ChannelDocument'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Bookmark, Bot, Check, Copy, ExternalLink, MoreHorizontal, Play } from 'lucide-react'
import { RichMessageText } from '../chat/RichMessageText'
import { useMessageCopy } from '../chat/useMessageCopy'
import type { ChannelPost, ChannelStorage, ChannelView } from '../../../shared/channels'
import type { HubContextSource, HubPostSynthesis } from '../../../shared/hub-agent'
import type { GalleryImage } from '../../../shared/messenger'
import type { StoredSession } from '../../../shared/types'
import { api } from '../api'
import { MessageImageViewer } from '../chat/MessageImageViewer'
import { interfaceLanguage, interfaceLocale, translate as uiText, useI18n } from '../i18n'
import { openChannelFolderInLibrary } from '../library/openChannelInLibrary'
import { Icon } from './Icon'
import { ChannelPostActions, type OpenChannelActionsMenu } from './ChannelPostActions'
import { useMessengerActions } from './useMessenger'
import { useMessageOwner, useMessageRowState } from '../chat/MessageViewport'
import { emitAmbientFeedback } from '../chat/ambientFeedback'
import { askBotWithContext } from '../chat/askBotWithContext'
import { HubBotPopover, setCachedPostSynthesis, usePostSynthesis } from './HubBotDispatcher'
import { InlineBotSynthesisCard } from './InlineBotSynthesisCard'
import { ProvenancePill } from './ProvenancePill'
import { ChannelAvatar, avatarInitials, cachedChannelImage, channelPlatform, formatChannelAuthor, invalidateChannelImageCache, parseXAuthor } from './ChannelAvatar'
import { stripDuplicateLeadingHeading, titleDuplicatesBodyStart } from './channel-post-model'
import { CHANNEL_MEDIA_INVALIDATE_EVENT } from './StorageMigrationModal'
export { ChannelAvatar, avatarInitials, channelPlatform, formatChannelAuthor, parseXAuthor } from './ChannelAvatar'

function formatDurationSeconds(totalSeconds: number): string | null {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return null
  const secs = Math.floor(totalSeconds)
  const h = Math.floor(secs / 3600)
  const m = Math.floor((secs % 3600) / 60)
  const s = secs % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

function parseIsoDuration(iso: string): string | null {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso.trim())
  if (!match) return null
  const h = Number(match[1] ?? 0)
  const m = Number(match[2] ?? 0)
  const s = Number(match[3] ?? 0)
  return formatDurationSeconds(h * 3600 + m * 60 + s)
}

function extractYouTubeDuration(post: ChannelPost): string | null {
  if (post.plugin !== 'youtube') return null
  const meta = post as ChannelPost & {
    duration?: string | number
    durationSeconds?: number
    videoDuration?: string
    youtube?: { duration?: string | number; durationSeconds?: number }
  }
  const candidates: Array<string | number | undefined> = [
    meta.youtube?.durationSeconds,
    meta.youtube?.duration,
    meta.durationSeconds,
    meta.duration,
    meta.videoDuration,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'number') {
      const formatted = formatDurationSeconds(candidate)
      if (formatted) return formatted
    } else if (typeof candidate === 'string' && candidate.trim()) {
      const trimmed = candidate.trim()
      if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(trimmed)) return trimmed
      const iso = parseIsoDuration(trimmed)
      if (iso) return iso
      if (/^\d+$/.test(trimmed)) {
        const formatted = formatDurationSeconds(Number(trimmed))
        if (formatted) return formatted
      }
    }
  }
  const text = `${post.title ?? ''}\n${post.body ?? ''}`
  const labeledMatch = /(?:duration|length|runtime|时长)\s*[:：]\s*(\d{1,2}:\d{2}(?::\d{2})?|PT(?:\d+H)?(?:\d+M)?(?:\d+S)?)/i.exec(text)
  if (labeledMatch) {
    return /^\d/.test(labeledMatch[1]) ? labeledMatch[1] : parseIsoDuration(labeledMatch[1])
  }
  const bracketMatch = /[\[(](\d{1,2}:\d{2}(?::\d{2})?)[\])]/.exec(post.title ?? '')
  if (bracketMatch) return bracketMatch[1]
  return null
}

const numberFormatCache = new Map<string, Intl.NumberFormat>()
function formatCompactViews(views: number) {
  const locale = interfaceLocale()
  let fmt = numberFormatCache.get(locale)
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 })
    numberFormatCache.set(locale, fmt)
  }
  return fmt.format(views)
}

const channelImageListeners = new Map<Element, (visible: boolean) => void>()
let channelImageObserver: IntersectionObserver | undefined
function watchChannelImage(element: Element, update: (visible: boolean) => void) {
  channelImageObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) channelImageListeners.get(entry.target)?.(entry.isIntersecting)
    },
    { rootMargin: '240px' },
  )
  channelImageListeners.set(element, update)
  channelImageObserver.observe(element)
  return () => {
    channelImageObserver?.unobserve(element)
    channelImageListeners.delete(element)
    if (!channelImageListeners.size) {
      channelImageObserver?.disconnect()
      channelImageObserver = undefined
    }
  }
}

export async function readChannelImage(channelId: string, postId: string, mediaId: string, maxEdge?: number) {
  return cachedChannelImage(channelId + ':' + postId + ':' + mediaId + ':' + (maxEdge ?? 0), () =>
    api.call<{ data: string; mimeType: string }>('channel.image', {
      channelId,
      postId,
      mediaId,
      ...(maxEdge ? { maxEdge } : {}),
    }),
  )
}

/**
 * Lazy-loads published local media when entering the viewport, and retains its bounded LRU `src`
 * across scroll-out/scroll-in so fast 120Hz scrolling never flashes placeholder icons or re-runs fade animations.
 */
export function ChannelImage({
  channelId,
  postId,
  mediaId,
  alt,
  onReady,
  onRelease,
  fallback,
  maxEdge = 1280,
  noDrag = false,
}: {
  channelId: string
  postId: string
  mediaId: string
  alt: string
  onReady?: (src: string) => void
  onRelease?: () => void
  fallback?: ReactNode
  maxEdge?: number
  noDrag?: boolean
}) {
  const imageKey = `${channelId}:${postId}:${mediaId}:${maxEdge}`
  const box = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [image, setImage] = useState<{ key: string; src: string; failed: boolean }>({
    key: imageKey,
    src: '',
    failed: false,
  })
  const ready = useRef(onReady)
  const release = useRef(onRelease)
  ready.current = onReady
  release.current = onRelease

  const currentSrc = image.key === imageKey ? image.src : ''
  const currentFailed = image.key === imageKey && image.failed

  useEffect(() => {
    const el = box.current
    if (!el) return
    return watchChannelImage(el, (isIntersecting) => {
      setVisible((prev) => prev || isIntersecting)
    })
  }, [])

  useEffect(() => {
    const offEvent = api.onEvent((event) => {
      if (
        event.channel === 'client:connected' ||
        event.channel === 'hosts:changed' ||
        (event.channel === 'channel:changed' &&
          (!event.payload.channelIds?.length || event.payload.channelIds.includes(channelId)))
      ) {
        setImage((prev) => {
          if (prev.key === imageKey && prev.failed) {
            setAttempt((n) => n + 1)
            return { key: imageKey, src: '', failed: false }
          }
          return prev
        })
      }
    })
    const onInvalidate = (ev: Event) => {
      const detail = (ev as CustomEvent<{ entityId?: string }>).detail
      if (!detail?.entityId || detail.entityId === channelId) {
        invalidateChannelImageCache(channelId)
        setImage({ key: imageKey, src: '', failed: false })
        setAttempt((n) => n + 1)
      }
    }
    window.addEventListener(CHANNEL_MEDIA_INVALIDATE_EVENT, onInvalidate)
    return () => {
      offEvent()
      window.removeEventListener(CHANNEL_MEDIA_INVALIDATE_EVENT, onInvalidate)
    }
  }, [imageKey, channelId])

  useEffect(() => {
    return () => {
      release.current?.()
    }
  }, [imageKey])

  useEffect(() => {
    if (image.key !== imageKey) {
      setImage({ key: imageKey, src: '', failed: false })
    }
    if (!visible) return
    if (image.key === imageKey && (image.src || image.failed)) return
    let alive = true
    void readChannelImage(channelId, postId, mediaId, maxEdge)
      .then((value) => {
        if (alive) {
          setImage({ key: imageKey, src: value, failed: false })
          ready.current?.(value)
        }
      })
      .catch(() => {
        if (alive) setImage({ key: imageKey, src: '', failed: true })
      })
    return () => {
      alive = false
    }
  }, [imageKey, channelId, postId, mediaId, maxEdge, visible, attempt, image.key, image.src, image.failed])

  const state = currentSrc ? 'ready' : currentFailed ? 'error' : visible ? 'loading' : 'idle'

  if (currentFailed && fallback !== undefined) {
    return <>{fallback}</>
  }

  return (
    <span
      ref={box}
      className={'channel-local-image' + (currentFailed ? ' unavailable' : '')}
      data-state={state}
      aria-busy={state === 'loading' || undefined}
    >
      {currentSrc ? (
        <img
          src={currentSrc}
          alt={alt}
          decoding="async"
          {...imageDragAttrs({
            name: alt || mediaId,
            location: { channel: channelId, path: `${postId}/${mediaId}` },
            enabled: !noDrag,
          })}
          onError={() => {
            invalidateChannelImageCache(channelId)
            release.current?.()
            setImage({ key: imageKey, src: '', failed: true })
          }}
        />
      ) : currentFailed ? (
        <button
          type="button"
          className="channel-image-retry"
          aria-label={uiText('Retry loading image')}
          title={uiText('Retry loading image')}
          onClick={(event) => {
            event.stopPropagation()
            invalidateChannelImageCache(channelId)
            setImage({ key: imageKey, src: '', failed: false })
            setAttempt((n) => n + 1)
          }}
        >
          <Icon name="warning" />
          {maxEdge > 96 && <span>{uiText('Retry')}</span>}
        </button>
      ) : (
        <Icon name="file-media" />
      )}
    </span>
  )
}

export const ChannelNewsCard = memo(function ChannelNewsCard({
  post,
  onAuthor,
  onChanged,
  onReveal,
  onReply,
  sourceAvatar,
  channelStorage,
  album,
  fullContent = false,
  postMode = false,
  chatItemId,
  channelName,
  inPlatformChannel = false,
  threadConnectTop = false,
  threadConnectBottom = false,
  unread,
  synthesis: propSynthesis,
  sessions,
}: {
  post: ChannelPost
  postMode?: boolean
  fullContent?: boolean
  album?: ChannelPost[]
  onAuthor: (sourceId: string) => void
  onChanged: (post: ChannelPost | null) => void
  onReveal?: () => void
  onReply?: () => void
  sourceAvatar?: ChannelView['avatar']
  channelStorage?: ChannelStorage
  chatItemId?: string
  channelName?: string
  inPlatformChannel?: boolean
  threadConnectTop?: boolean
  threadConnectBottom?: boolean
  unread?: boolean
  synthesis?: HubPostSynthesis
  sessions?: readonly StoredSession[]
}) {
  useI18n()
  const isZh = interfaceLanguage() === 'zh-CN'
  const entries = album ?? [post]
  const documents = entries.flatMap((entry) => (entry.files ?? []).map((file) => ({ post: entry, file })))
  const telegram =
    entries
      .slice()
      .reverse()
      .find((entry) => entry.telegram?.reactions?.length)?.telegram ?? entries.at(-1)?.telegram

  const articleRef = useRef<HTMLElement>(null)
  const askBotBtnRef = useRef<HTMLButtonElement>(null)
  const openMenuRef = useRef<OpenChannelActionsMenu | null>(null)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useMessageRowState('channel-expanded', false)
  const [gallery, setGallery] = useState<{ index: number; mediaIds: string } | null>(null)
  const images = useRef(new Map<string, string>())
  const buttons = useRef(new Map<string, HTMLButtonElement>())
  const alive = useRef(true)

  const [botPopoverAnchor, setBotPopoverAnchor] = useState<DOMRect | null>(null)
  const [botPopoverOpen, setBotPopoverOpen] = useState(false)
  const [dismissedSynthesisId, setDismissedSynthesisId] = useState<string | null>(null)

  const [downloadingMedia, setDownloadingMedia] = useState<Record<string, boolean>>({})
  const [savedMedia, setSavedMedia] = useState<Record<string, boolean>>({})
  const [savingBookmark, setSavingBookmark] = useState(false)
  const [copiedTweet, setCopiedTweet] = useState(false)
  const copyTimerRef = useRef<number | null>(null)
  const clipboard = useMessageCopy('')

  const cachedSynthesis = usePostSynthesis(post.id)
  const activeSynthesis = cachedSynthesis ?? propSynthesis

  const messengerActions = useMessengerActions()
  useMessageOwner(!!gallery)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  const registerOpenMenu = useCallback((fn: OpenChannelActionsMenu | null) => {
    openMenuRef.current = fn
  }, [])

  const resolveCompletePost = async () =>
    post.bodyTruncated ? api.call<ChannelPost>('channel.post', { id: post.id }) : post

  const toggleBookmark = async () => {
    if (savingBookmark) return
    setSavingBookmark(true)
    setError('')
    try {
      const nextSaved = !post.saved
      const value = await api.call<ChannelPost | { id: string; saved: false; expired: true }>('channel.save', {
        id: post.id,
        saved: nextSaved,
      })
      if (alive.current) {
        onChanged('expired' in value ? null : value)
        emitAmbientFeedback({
          icon: 'bookmark',
          tone: nextSaved ? 'success' : 'info',
          label: uiText(nextSaved ? 'Saved article' : 'Remove from saved'),
        })
      }
    } catch (cause) {
      if (alive.current) setError((cause as Error).message)
    } finally {
      if (alive.current) setSavingBookmark(false)
    }
  }

  const openBotPopover = useCallback(() => {
    const rect = askBotBtnRef.current?.getBoundingClientRect() ?? articleRef.current?.getBoundingClientRect() ?? null
    setBotPopoverAnchor(rect)
    setBotPopoverOpen(true)
  }, [])

  const downloadMediaToFolder = async (mediaId: string) => {
    if (downloadingMedia[mediaId]) return
    setDownloadingMedia((prev) => ({ ...prev, [mediaId]: true }))
    setError('')
    try {
      await api.call('channel.download', { id: post.id, mediaId })
      if (alive.current) {
        setSavedMedia((prev) => ({ ...prev, [mediaId]: true }))
        emitAmbientFeedback({
          icon: 'check',
          tone: 'success',
          label: uiText('Saved image to channel folder'),
          action: { label: uiText('Open in Library'), onClick: () => void openChannelFolderInLibrary(post.channelId) },
        })
      }
    } catch (cause) {
      if (alive.current) setError((cause as Error).message)
    } finally {
      if (alive.current) setDownloadingMedia((prev) => ({ ...prev, [mediaId]: false }))
    }
  }

  const photos = post.media.filter(
    (media) =>
      media.id !== post.avatarMediaId &&
      !post.files?.some((file) => file.thumbnailMediaId === media.id) &&
      media.mimeType.startsWith('image/'),
  )
  const items: GalleryImage[] = photos.map((media) => ({
    path: media.id + '/' + media.name,
    messageId: post.id,
    caption: post.title || post.body,
  }))
  const xAuthor = post.plugin === 'x' ? parseXAuthor(post.authorName || post.sourceName, post.authorUrl) : null
  const author = xAuthor ? xAuthor.displayName : formatChannelAuthor(post.plugin, post.authorName || post.sourceName)
  const identity = post.sourceAvatar ?? sourceAvatar
  const age = Math.max(0, Math.floor((Date.now() - post.publishedAt) / 60000))
  const relative =
    age < 1
      ? isZh
        ? '刚刚'
        : uiText('now')
      : age < 60
        ? isZh
          ? `${age}分钟前`
          : `${age}m`
        : age < 1440
          ? isZh
            ? `${Math.floor(age / 60)}小时前`
            : `${Math.floor(age / 60)}h`
          : age < 1440 * 7
            ? isZh
              ? `${Math.floor(age / 1440)}天前`
              : `${Math.floor(age / 1440)}d`
            : formatShortMonthDay(post.publishedAt)
  const handle =
    post.plugin === 'x'
      ? xAuthor?.handle
      : post.authorUrl?.match(
          post.plugin === 'youtube' ? /youtube\.com\/@([^/?#]+)/ : /(?:x\.com|twitter\.com)\/@?([^/?#]+)/,
        )?.[1]
  const showHandle = Boolean(handle && author.toLowerCase() !== ('@' + handle).toLowerCase())
  const community = post.plugin === 'reddit' && post.sourceName ? formatChannelAuthor('reddit', post.sourceName) : undefined
  const showCommunity = !!community && community.toLowerCase() !== author.toLowerCase()
  const mediaIds = JSON.stringify(photos.map((media) => media.id))
  const galleryPhoto = gallery?.mediaIds === mediaIds ? photos[gallery.index] : undefined

  useEffect(() => {
    setGallery((current) => (current && current.mediaIds !== mediaIds ? null : current))
  }, [mediaIds])

  const expand = async () => {
    if (expanded) {
      const cardEl = articleRef.current
      const scroller = cardEl?.closest<HTMLElement>('.channel-feed, .channel-post-detail-scroll, .transcript')
      const scrolledAbove =
        cardEl && scroller ? cardEl.getBoundingClientRect().top < scroller.getBoundingClientRect().top : false
      setExpanded(false)
      if (scrolledAbove && cardEl) {
        requestAnimationFrame(() => {
          cardEl.scrollIntoView({ block: 'start', behavior: 'instant' })
        })
      }
      return
    }
    if (!post.bodyTruncated) {
      setExpanded(true)
      return
    }
    try {
      const value = await api.call<ChannelPost>('channel.post', { id: post.id })
      if (alive.current) {
        onChanged(value)
        setExpanded(true)
        setError('')
      }
    } catch (cause) {
      if (alive.current) setError((cause as Error).message)
    }
  }

  const isPureDocumentPost =
    documents.length > 0 &&
    !photos.length &&
    !post.body.trim() &&
    (!post.title?.trim() || documents.some((item) => item.file.name === post.title?.trim()))
  const hasImages = photos.length > 0

  const isXTweet = post.plugin === 'x' && !isPureDocumentPost
  const isYouTube = post.plugin === 'youtube'
  const isReddit = post.plugin === 'reddit'
  const youtubeDuration = useMemo(() => extractYouTubeDuration(post), [post])
  const platformDisplayName = channelPlatform(post.plugin)
  const externalActionLabel = isYouTube
    ? isZh
      ? '在 YouTube 观看'
      : 'Watch on YouTube'
    : isZh
      ? `在 ${platformDisplayName} 查看`
      : `Open on ${platformDisplayName}`
  const hasProvenance = Boolean(post.saved)
  const visibleSynthesis =
    activeSynthesis && activeSynthesis.id !== dismissedSynthesisId ? activeSynthesis : undefined
  const trimmedTitle = post.title?.trim() ?? ''
  const trimmedBody = post.body?.trim() ?? ''
  const strippedBody = useMemo(
    () => stripDuplicateLeadingHeading(post.body, trimmedTitle),
    [post.body, trimmedTitle],
  )
  const hadLeadingHeading = strippedBody !== post.body
  const isPlaceholderTitle =
    Boolean(trimmedTitle && trimmedBody) &&
    /^(?:new\s+(?:article|post|tweet)|untitled|新新闻)$/i.test(trimmedTitle)
  const titleDuplicatesBody = !hadLeadingHeading && titleDuplicatesBodyStart(trimmedTitle, trimmedBody)
  const showHeading =
    Boolean(trimmedTitle) &&
    !(post.files?.length === 1 && post.files[0].name === post.title) &&
    !titleDuplicatesBody &&
    !isPlaceholderTitle
  const displayBody = showHeading ? strippedBody : post.body

  const hubSource = useMemo<HubContextSource>(
    () => ({
      kind: 'channel-post',
      channelId: post.channelId,
      postId: post.id,
      title: trimmedTitle || author,
      text: [showHeading ? trimmedTitle : '', displayBody, post.url].filter(Boolean).join('\n\n').trim(),
      excerpt: (displayBody || trimmedTitle || '').slice(0, 420),
      entityRef: {
        kind: 'chat',
        conversation: 'channel:' + post.channelId,
        channelId: post.channelId,
        sourceId: post.sourceId,
        messageId: post.id,
        title: trimmedTitle || author,
      },
    }),
    [post.channelId, post.id, post.url, post.sourceId, trimmedTitle, showHeading, displayBody, author],
  )

  const copyTweetText = async () => {
    setError('')
    try {
      const value = await resolveCompletePost()
      const t = value.title?.trim() ?? ''
      const b = value.body?.trim() ?? ''
      const stripped = stripDuplicateLeadingHeading(b, t).trim()
      const content =
        stripped !== b
          ? [t, stripped].filter(Boolean).join('\n\n')
          : titleDuplicatesBodyStart(t, b)
            ? b
            : [t, b].filter(Boolean).join('\n\n') || value.url || ''
      if (!content || !(await clipboard.copy(content))) throw Error('Could not copy')
      if (alive.current) {
        setCopiedTweet(true)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => {
          if (alive.current) setCopiedTweet(false)
        }, 1600)
        emitAmbientFeedback({ icon: 'check', tone: 'success', label: uiText('Copied to clipboard') })
      }
    } catch (cause) {
      if (alive.current) setError((cause as Error).message)
    }
  }

  const openOriginalPost = async () => {
    if (!post.url) return
    setError('')
    try {
      await api.call('external.open', { url: post.url })
    } catch (cause) {
      if (alive.current) setError((cause as Error).message)
    }
  }

  const avatarNode = (
    <span className="channel-author-avatar">
      {post.plugin !== 'telegram' && post.avatarMediaId ? (
        <ChannelImage
          channelId={post.channelId}
          postId={post.id}
          mediaId={post.avatarMediaId}
          alt=""
          maxEdge={96}
          noDrag
          fallback={
            <ChannelAvatar
              social
              kind={post.plugin}
              avatar={identity?.sourceId === post.sourceId ? identity : undefined}
              name={author}
            />
          }
        />
      ) : (
        <ChannelAvatar
          social
          kind={post.plugin}
          avatar={identity?.sourceId === post.sourceId ? identity : undefined}
          name={author}
        />
      )}
    </span>
  )

  const photoGrid = hasImages && (
    <div className="channel-news-images" data-count={Math.min(photos.length, 4)}>
      {(fullContent ? photos : photos.slice(0, 4)).map((media, index) => (
        <div key={media.id} className="channel-news-image-tile">
          <button
            type="button"
            className="channel-news-image-open"
            ref={(element) => {
              if (element) buttons.current.set(media.id, element)
              else buttons.current.delete(media.id)
            }}
            aria-label={uiText('Preview {0}', [media.name])}
            onClick={() => setGallery({ index, mediaIds })}
          >
            <ChannelImage
              channelId={post.channelId}
              postId={post.id}
              mediaId={media.id}
              alt={media.name}
              maxEdge={postMode && post.plugin === 'youtube' ? 960 : 1280}
              onReady={(src) => images.current.set(media.id, src)}
              onRelease={() => images.current.delete(media.id)}
            />
            {isYouTube && index === 0 && (
              <>
                <span className="youtube-play-overlay" aria-hidden="true">
                  <span className="youtube-play-circle">
                    <Play size={22} fill="currentColor" strokeWidth={1.5} />
                  </span>
                </span>
                <span className="youtube-video-badge" aria-hidden="true">
                  {youtubeDuration ?? 'YouTube'}
                </span>
              </>
            )}
            {!fullContent && index === 3 && photos.length > 4 && (
              <span className="channel-image-more">+{photos.length - 4}</span>
            )}
          </button>
          <button
            type="button"
            className={'channel-photo-download' + (savedMedia[media.id] ? ' is-saved' : '')}
            data-photo-download={media.id}
            disabled={!!downloadingMedia[media.id]}
            aria-label={uiText(savedMedia[media.id] ? 'Open in Library' : 'Save image to channel folder')}
            title={uiText(savedMedia[media.id] ? 'Open channel folder in Library' : 'Save image to channel folder')}
            onClick={(event) => {
              event.stopPropagation()
              if (savedMedia[media.id]) void openChannelFolderInLibrary(post.channelId)
              else void downloadMediaToFolder(media.id)
            }}
          >
            <Icon name={downloadingMedia[media.id] ? 'loading' : savedMedia[media.id] ? 'folder-library' : 'cloud-download'} />
          </button>
        </div>
      ))}
    </div>
  )

  return (
    <article
      ref={articleRef}
      className={
        'channel-news-card is-editorial' +
        (isXTweet ? ' is-x-tweet' : '') +
        (isXTweet && threadConnectTop ? ' is-thread-cont' : '') +
        (isXTweet && threadConnectBottom ? ' is-thread-head' : '') +
        (documents.length ? ' telegram-document-message' : '')
      }
      data-platform={post.plugin}
      data-telegram-album={post.telegram?.groupId}
      data-news-id={post.id}
      data-channel-id={post.channelId}
      data-chat-item={chatItemId}
      data-has-images={hasImages ? 'true' : undefined}
      data-unread={unread ? 'true' : undefined}
      style={{ position: 'relative' }}
    >
      {isXTweet ? (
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
            <header className="x-tweet-header">
              <button
                type="button"
                className="channel-author x-tweet-author"
                aria-label={uiText('Author information {0}', [author])}
                onClick={() => onAuthor(post.sourceId)}
              >
                <strong className="x-tweet-name">{author}</strong>
                {showHandle && <span className="x-tweet-handle">@{handle}</span>}
                <span className="x-tweet-dot" aria-hidden="true">·</span>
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
                {unread && <span className="x-tweet-unread-dot" aria-label={isZh ? '未读' : 'Unread'} title={isZh ? '未读' : 'Unread'} />}
                <button
                  type="button"
                  className="x-tweet-more-btn"
                  data-channel-more={post.id}
                  aria-haspopup="menu"
                  aria-label={uiText('Article actions')}
                  title={uiText('Article actions')}
                  onClick={(event) => {
                    event.stopPropagation()
                    openMenuRef.current?.(event.currentTarget)
                  }}
                >
                  <MoreHorizontal size={16} />
                </button>
              </span>
            </header>

            {showHeading && <h2 className="x-tweet-title">{post.title}</h2>}
            {!!documents.length && (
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
            )}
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
                  <button className="channel-read-more x-tweet-read-more" aria-expanded={expanded} onClick={() => void expand()}>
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
                onDismiss={() => {
                  setDismissedSynthesisId(visibleSynthesis.id)
                  if (cachedSynthesis?.id === visibleSynthesis.id) {
                    setCachedPostSynthesis(post.id, null)
                  }
                }}
              />
            )}

            <div
              className="x-tweet-actions"
              role="toolbar"
              aria-label={isZh ? '推文操作' : 'Post actions'}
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
                  openBotPopover()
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
                title={isZh ? (post.saved ? '取消收藏 (S)' : '收藏推文 (S)') : post.saved ? 'Remove bookmark (S)' : 'Save (S)'}
                onClick={(event) => {
                  event.stopPropagation()
                  void toggleBookmark()
                }}
              >
                <Bookmark size={15} fill={post.saved ? 'currentColor' : 'none'} />
                <span>{post.saved ? (isZh ? '已收藏' : 'Saved') : isZh ? '收藏' : 'Save'}</span>
              </button>
              <button
                type="button"
                className={'x-tweet-action-btn' + (copiedTweet ? ' is-copied' : '')}
                aria-label={isZh ? '复制内容' : 'Copy text'}
                title={isZh ? '复制推文内容' : 'Copy post text'}
                onClick={(event) => {
                  event.stopPropagation()
                  void copyTweetText()
                }}
              >
                {copiedTweet ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedTweet ? (isZh ? '已复制' : 'Copied') : isZh ? '复制' : 'Copy'}</span>
              </button>
              {post.url && (
                <button
                  type="button"
                  className="x-tweet-action-btn is-link"
                  aria-label={isZh ? '在 X 查看原文' : 'Open on X'}
                  title={post.url}
                  onClick={(event) => {
                    event.stopPropagation()
                    void openOriginalPost()
                  }}
                >
                  <ExternalLink size={14} />
                  <span>{isZh ? '原文' : 'X'}</span>
                </button>
              )}
            </div>

            {error && (
              <p className="channel-inline-error" role="alert">
                {uiText(error)}
              </p>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Clean resting editorial header */}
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
                      <time dateTime={new Date(post.publishedAt).toISOString()} title={formatMessageDateTime(post.publishedAt, true)}>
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
                    <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      {author}
                    </strong>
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
                      <time dateTime={new Date(post.publishedAt).toISOString()} title={formatMessageDateTime(post.publishedAt, true)}>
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
                    openMenuRef.current?.(event.currentTarget)
                  }}
                >
                  <MoreHorizontal size={16} />
                </button>
              )}
            </span>
          </header>

          {fullContent && photoGrid}
          {showHeading && <h2>{post.title}</h2>}
          {!!documents.length && (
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
          )}
          {displayBody && (
            <>
              <RichMessageText
                quoteText
                className={'channel-news-body' + (!fullContent && !expanded && displayBody.length > 700 ? ' collapsed' : '')}
                text={displayBody}
                images={false}
              />
              {!fullContent && displayBody.length > 700 && (
                <button className="channel-read-more" aria-expanded={expanded} onClick={() => void expand()}>
                  {uiText(expanded ? 'Show less' : 'Read more')}
                  <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
                </button>
              )}
            </>
          )}
          {!fullContent && photoGrid}
          {post.plugin === 'telegram' && (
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
          )}

          {/* Resting-state Bot Summary Strip or expanded InlineBotSynthesisCard */}
          {visibleSynthesis && (
            <InlineBotSynthesisCard
              synthesis={visibleSynthesis}
              post={post}
              defaultCollapsed={visibleSynthesis.status === 'done' && !cachedSynthesis}
              onDismiss={() => {
                setDismissedSynthesisId(visibleSynthesis.id)
                if (cachedSynthesis?.id === visibleSynthesis.id) {
                  setCachedPostSynthesis(post.id, null)
                }
              }}
            />
          )}

          {/* Already-transferred items show clickable ProvenancePill badges */}
          {hasProvenance && (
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
          )}

          {!isPureDocumentPost && (
            <div
              className="channel-card-actions x-tweet-actions"
              role="toolbar"
              aria-label={isZh ? '文章操作' : 'Post actions'}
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
                  openBotPopover()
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
                title={isZh ? (post.saved ? '取消收藏 (S)' : '收藏文章 (S)') : post.saved ? 'Remove bookmark (S)' : 'Save (S)'}
                onClick={(event) => {
                  event.stopPropagation()
                  void toggleBookmark()
                }}
              >
                <Bookmark size={15} fill={post.saved ? 'currentColor' : 'none'} />
                <span>{post.saved ? (isZh ? '已收藏' : 'Saved') : isZh ? '收藏' : 'Save'}</span>
              </button>
              <button
                type="button"
                className={'x-tweet-action-btn' + (copiedTweet ? ' is-copied' : '')}
                aria-label={isZh ? '复制内容' : 'Copy text'}
                title={isZh ? '复制文章内容' : 'Copy post text'}
                onClick={(event) => {
                  event.stopPropagation()
                  void copyTweetText()
                }}
              >
                {copiedTweet ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedTweet ? (isZh ? '已复制' : 'Copied') : isZh ? '复制' : 'Copy'}</span>
              </button>
              {post.url && (
                <button
                  type="button"
                  className={'x-tweet-action-btn is-link' + (isYouTube ? ' is-youtube-watch' : '')}
                  aria-label={externalActionLabel}
                  title={post.url}
                  onClick={(event) => {
                    event.stopPropagation()
                    void openOriginalPost()
                  }}
                >
                  {isYouTube ? <Play size={13} fill="currentColor" /> : <ExternalLink size={14} />}
                  <span>{externalActionLabel}</span>
                </button>
              )}
            </div>
          )}

          {error && (
            <p className="channel-inline-error" role="alert">
              {uiText(error)}
            </p>
          )}
        </>
      )}

      {botPopoverOpen && (
        <HubBotPopover
          source={hubSource}
          anchorRect={botPopoverAnchor}
          sessions={sessions}
          onClose={() => setBotPopoverOpen(false)}
          onDispatched={() => {
            setDismissedSynthesisId(null)
          }}
          onDirectChat={(employeeId, prompt) => {
            void askBotWithContext({
              title: trimmedTitle || author,
              text: [showHeading ? trimmedTitle : '', displayBody].filter(Boolean).join('\n\n').trim(),
              url: post.url || undefined,
              preferredEmployeeId: employeeId,
              prompt,
              writeBack: 'direct-chat',
              sessions,
              sourceRef: hubSource.entityRef,
              channelPost: post,
              origin: {
                label: channelName || platformDisplayName,
                onReturn: () => void api.call('view.open', { kind: 'news', channelId: post.channelId }),
              },
              prepareReply: messengerActions?.prepareReply
                ? (to, reply, textOnly) =>
                    messengerActions.prepareReply(to, { conversation: reply.conversation, id: reply.id }, textOnly ?? true)
                : undefined,
            })
          }}
        />
      )}

      <ChannelPostActions
        post={post}
        onChanged={onChanged}
        onAuthor={onAuthor}
        onReply={onReply}
        onReveal={onReveal}
        onRegisterOpenMenu={registerOpenMenu}
      />
      {gallery && galleryPhoto && (
        <MessageImageViewer
          items={items}
          initialIndex={gallery.index}
          initialSrc={images.current.get(galleryPhoto.id) ?? ''}
          readImage={(item) => readChannelImage(post.channelId, post.id, item.path.split('/')[0])}
          onSaveToChannel={(item) => downloadMediaToFolder(item.path.split('/')[0])}
          onOpenLibrary={() => void openChannelFolderInLibrary(post.channelId)}
          origin={(item) => buttons.current.get(item.path.split('/')[0]) ?? null}
          onClose={() => setGallery(null)}
        />
      )}
    </article>
  )
})
