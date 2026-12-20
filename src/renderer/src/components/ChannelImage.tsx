import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ChannelPost } from '../../../shared/channels'
import { api } from '../api'
import { imageDragAttrs } from '../chat/nativeImageDrag'
import { interfaceLocale, translate as uiText } from '../i18n'
import { formatShortMonthDay } from '../message-time'
import { cachedChannelImage, invalidateChannelImageCache } from './ChannelAvatar'
import { Icon } from './Icon'
import { CHANNEL_MEDIA_INVALIDATE_EVENT } from './StorageMigrationModal'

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

export function extractYouTubeDuration(post: ChannelPost): string | null {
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
  const labeledMatch =
    /(?:duration|length|runtime|时长)\s*[:：]\s*(\d{1,2}:\d{2}(?::\d{2})?|PT(?:\d+H)?(?:\d+M)?(?:\d+S)?)/i.exec(
      text,
    )
  if (labeledMatch) {
    return /^\d/.test(labeledMatch[1]) ? labeledMatch[1] : parseIsoDuration(labeledMatch[1])
  }
  const bracketMatch = /[\[(](\d{1,2}:\d{2}(?::\d{2})?)[\])]/.exec(post.title ?? '')
  if (bracketMatch) return bracketMatch[1]
  return null
}

const numberFormatCache = new Map<string, Intl.NumberFormat>()
export function formatCompactViews(views: number): string {
  const locale = interfaceLocale()
  let fmt = numberFormatCache.get(locale)
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 })
    numberFormatCache.set(locale, fmt)
  }
  return fmt.format(views)
}

export function formatChannelRelativeTime(publishedAt: number, isZh: boolean): string {
  const age = Math.max(0, Math.floor((Date.now() - publishedAt) / 60000))
  if (age < 1) return isZh ? '刚刚' : uiText('now')
  if (age < 60) return isZh ? `${age}分钟前` : `${age}m`
  if (age < 1440) return isZh ? `${Math.floor(age / 60)}小时前` : `${Math.floor(age / 60)}h`
  if (age < 1440 * 7) return isZh ? `${Math.floor(age / 1440)}天前` : `${Math.floor(age / 1440)}d`
  return formatShortMonthDay(publishedAt)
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

export async function readChannelImage(
  channelId: string,
  postId: string,
  mediaId: string,
  maxEdge?: number,
) {
  return cachedChannelImage(channelId + ':' + postId + ':' + mediaId + ':' + (maxEdge ?? 0), () =>
    api.call<{ data: string; mimeType: string }>('channel.image', {
      channelId,
      postId,
      mediaId,
      ...(maxEdge ? { maxEdge } : {}),
    }),
  )
}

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
