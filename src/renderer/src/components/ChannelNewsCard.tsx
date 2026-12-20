import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChannelPost, ChannelStorage, ChannelView } from '../../../shared/channels'
import type { HubContextSource, HubPostSynthesis } from '../../../shared/hub-agent'
import type { StoredSession } from '../../../shared/types'
import { api } from '../api'
import { emitAmbientFeedback } from '../chat/ambientFeedback'
import { askBotWithContext } from '../chat/askBotWithContext'
import { MessageImageViewer } from '../chat/MessageImageViewer'
import { useMessageOwner, useMessageRowState } from '../chat/MessageViewport'
import { useMessageCopy } from '../chat/useMessageCopy'
import { interfaceLanguage, translate as uiText, useI18n } from '../i18n'
import { openChannelFolderInLibrary } from '../library/openChannelInLibrary'
import { useEmployeesMap } from '../state/appStore'
import { stripDuplicateLeadingHeading, titleDuplicatesBodyStart } from './channel-post-model'
import { channelPlatform, formatChannelAuthor, parseXAuthor } from './ChannelAvatar'
import {
  ChannelEditorialLayout,
  ChannelXTweetLayout,
  type ChannelCardSharedProps,
} from './ChannelNewsCardLayouts'
import { ChannelPostActions, type OpenChannelActionsMenu } from './ChannelPostActions'
import {
  buildChannelGalleryItems,
  ChannelAuthorAvatarNode,
  ChannelPhotoGrid,
  extractYouTubeDuration,
  filterChannelPostPhotos,
  formatChannelRelativeTime,
  readChannelImage,
} from './channels/ChannelNewsMedia'
import { HubBotPopover, setCachedPostSynthesis, usePostSynthesis } from './HubBotDispatcher'
import { useMessengerActions } from './useMessenger'

export { ChannelAvatar, avatarInitials, channelPlatform, formatChannelAuthor, parseXAuthor } from './ChannelAvatar'
export { ChannelImage, readChannelImage } from './channels/ChannelNewsMedia'

function resolveSafeExternalHref(rawHref: string | undefined): string | null {
  if (!rawHref) return null
  const trimmed = rawHref.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') return null
    return trimmed
  } catch {
    return null
  }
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
  sessions: propSessions,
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
  const employeesMap = useEmployeesMap()
  const sessions = useMemo(
    () => propSessions ?? Array.from(employeesMap.values()),
    [propSessions, employeesMap],
  )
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

  const photos = useMemo(() => filterChannelPostPhotos(post), [post])
  const items = useMemo(() => buildChannelGalleryItems(post, photos), [post, photos])
  const xAuthor = post.plugin === 'x' ? parseXAuthor(post.authorName || post.sourceName, post.authorUrl) : null
  const author = xAuthor ? xAuthor.displayName : formatChannelAuthor(post.plugin, post.authorName || post.sourceName)
  const identity = post.sourceAvatar ?? sourceAvatar
  const relative = formatChannelRelativeTime(post.publishedAt, isZh)
  const handle =
    post.plugin === 'x'
      ? xAuthor?.handle
      : post.authorUrl?.match(
          post.plugin === 'youtube' ? /youtube\.com\/@([^/?#]+)/ : /(?:x\.com|twitter\.com)\/@?([^/?#]+)/,
        )?.[1]
  const showHandle = Boolean(handle && author.toLowerCase() !== ('@' + handle).toLowerCase())
  const community =
    post.plugin === 'reddit' && post.sourceName ? formatChannelAuthor('reddit', post.sourceName) : undefined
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
    const safeUrl = resolveSafeExternalHref(post.url)
    if (!safeUrl) return
    setError('')
    try {
      await api.openExternal(safeUrl)
    } catch (cause) {
      if (alive.current) setError((cause as Error).message)
    }
  }

  const avatarNode = <ChannelAuthorAvatarNode post={post} author={author} identity={identity} />
  const photoGrid = (
    <ChannelPhotoGrid
      post={post}
      photos={photos}
      fullContent={fullContent}
      postMode={postMode}
      isYouTube={isYouTube}
      youtubeDuration={youtubeDuration}
      downloadingMedia={downloadingMedia}
      savedMedia={savedMedia}
      imagesRef={images}
      buttonsRef={buttons}
      onOpenGallery={(index) => setGallery({ index, mediaIds })}
      onDownloadMedia={(mediaId) => void downloadMediaToFolder(mediaId)}
    />
  )

  const sharedProps: ChannelCardSharedProps = {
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
    askBotBtnRef,
    onAuthor,
    onChanged,
    onOpenMenu: (button) => openMenuRef.current?.(button),
    onExpand: () => void expand(),
    onDismissSynthesis: (id) => {
      setDismissedSynthesisId(id)
      if (cachedSynthesis?.id === id) {
        setCachedPostSynthesis(post.id, null)
      }
    },
    onOpenBotPopover: openBotPopover,
    onToggleBookmark: () => void toggleBookmark(),
    onCopyText: () => void copyTweetText(),
    onOpenOriginal: () => void openOriginalPost(),
  }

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
        <ChannelXTweetLayout {...sharedProps} threadConnectBottom={threadConnectBottom} />
      ) : (
        <ChannelEditorialLayout {...sharedProps} telegram={telegram} />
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
                    messengerActions.prepareReply(
                      to,
                      { conversation: reply.conversation, id: reply.id },
                      textOnly ?? true,
                    )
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
