import { memo, useEffect, useRef, useState } from 'react'
import { api } from '../../api'
import { readGalleryImage } from '../../chat/MessageImageViewer'
import { imageDragAttrs } from '../../chat/nativeImageDrag'
import { translate as uiText } from '../../i18n'
import { Icon } from '../Icon'
import { CHANNEL_MEDIA_INVALIDATE_EVENT } from '../StorageMigrationModal'

const MAX_COVER_IMAGE_CACHE = 120
export const coverImageCache = new Map<string, Promise<string>>()

export function loadCoverImage(groupId: string, path: string): Promise<string> {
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

// --- Singleton coverImageObserver (INTERFACE_CONTRACTS.md §4.8) ---
const coverObserverCallbacks = new WeakMap<Element, () => void>()
let coverImageObserverInstance: IntersectionObserver | null = null
let observedCoverElementCount = 0

export function getCoverImageObserverState(): { active: boolean; observedCount: number } {
  return {
    active: coverImageObserverInstance !== null,
    observedCount: observedCoverElementCount,
  }
}

export function observeCoverImageElement(element: Element, onVisible: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onVisible()
    return () => {}
  }
  if (!coverImageObserverInstance) {
    coverImageObserverInstance = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const cb = coverObserverCallbacks.get(entry.target)
          if (cb) {
            coverObserverCallbacks.delete(entry.target)
            coverImageObserverInstance?.unobserve(entry.target)
            observedCoverElementCount = Math.max(0, observedCoverElementCount - 1)
            cb()
            if (observedCoverElementCount === 0) {
              coverImageObserverInstance?.disconnect()
              coverImageObserverInstance = null
            }
          }
        }
      },
      { rootMargin: '200px' },
    )
  }
  const alreadyObserved = coverObserverCallbacks.has(element)
  coverObserverCallbacks.set(element, onVisible)
  if (!alreadyObserved) {
    observedCoverElementCount++
    coverImageObserverInstance.observe(element)
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    if (coverObserverCallbacks.has(element)) {
      coverObserverCallbacks.delete(element)
      coverImageObserverInstance?.unobserve(element)
      observedCoverElementCount = Math.max(0, observedCoverElementCount - 1)
      if (observedCoverElementCount === 0 && coverImageObserverInstance) {
        coverImageObserverInstance.disconnect()
        coverImageObserverInstance = null
      }
    }
  }
}

// --- Centralized module-level invalidation & retry event bus (zero per-card global listeners) ---
type CoverListener = {
  groupId: string
  onRetryFailed: () => void
  onInvalidate: () => void
}
const activeCoverListeners = new Set<CoverListener>()
let detachGlobalBus: (() => void) | null = null

function subscribeCoverBus(listener: CoverListener): () => void {
  activeCoverListeners.add(listener)
  if (activeCoverListeners.size === 1 && !detachGlobalBus) {
    const offApi = api.onEvent((event) => {
      if (event.channel === 'client:connected' || event.channel === 'hosts:changed') {
        for (const item of activeCoverListeners) item.onRetryFailed()
      } else if (event.channel === 'chat:changed' && event.payload?.id) {
        for (const item of activeCoverListeners) {
          if (item.groupId === event.payload.id) item.onRetryFailed()
        }
      }
    })
    const onWinInvalidate = (ev: Event) => {
      const detail = (ev as CustomEvent<{ entityId?: string }>).detail
      for (const item of activeCoverListeners) {
        if (!detail?.entityId || detail.entityId === item.groupId) {
          item.onInvalidate()
        }
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener(CHANNEL_MEDIA_INVALIDATE_EVENT, onWinInvalidate)
    }
    detachGlobalBus = () => {
      offApi()
      if (typeof window !== 'undefined') {
        window.removeEventListener(CHANNEL_MEDIA_INVALIDATE_EVENT, onWinInvalidate)
      }
    }
  }
  return () => {
    activeCoverListeners.delete(listener)
    if (activeCoverListeners.size === 0 && detachGlobalBus) {
      detachGlobalBus()
      detachGlobalBus = null
    }
  }
}

export const BotChannelCoverImage = memo(function BotChannelCoverImage({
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
    return observeCoverImageElement(el, () => setVisible(true))
  }, [groupId, path])

  useEffect(() => {
    return subscribeCoverBus({
      groupId,
      onRetryFailed: () => {
        coverImageCache.delete(`${groupId}\n${path}`)
        setFailed((prev) => {
          if (prev) setAttempt((n) => n + 1)
          return false
        })
      },
      onInvalidate: () => {
        coverImageCache.delete(`${groupId}\n${path}`)
        setSrc('')
        setFailed(false)
        setAttempt((n) => n + 1)
      },
    })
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
export { BotChannelCoverImage as BotCoverImage }
