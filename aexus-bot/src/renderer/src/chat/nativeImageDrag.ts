import type { FileLocation } from '../../../shared/transfers'
import type { NativeImageDragPrepareRequest, NativeImageDragRequest } from '../../../shared/native-drag'
import { api } from '../api'
import { bytesToBase64 } from '../utils/base64'

const MAX_PREPARED_CACHE = 48
const PREPARED_TTL_MS = 10 * 60 * 1000
const MAX_COMPAT_CANVAS_PIXELS = 4096 * 4096
const MAX_COMPAT_PNG_DATA_URL_LEN = 26 * 1024 * 1024
const MAX_INLINE_DATA_URL_LEN = 34 * 1024 * 1024
const ICON_MAX_PX = 192 // 2x Retina -> max 96 pt floating drag preview
const OUTBOUND_DRAG_SAFETY_MS = 15_000
const CLICK_SUPPRESS_MS = 900

type PreparedCacheEntry = {
  token?: string
  compatiblePngDataUrl?: string
  expiresAt: number
  pending?: Promise<void>
}

const preparedCache = new Map<string, PreparedCacheEntry>()
const iconCache = new WeakMap<HTMLImageElement, { src: string; dataUrl: string }>()

let outboundDragActive = false
let outboundDragTimer: number | null = null
let suppressClickUntil = 0

function clearOutboundTimer(): void {
  if (outboundDragTimer !== null) {
    window.clearTimeout(outboundDragTimer)
    outboundDragTimer = null
  }
}

function armOutboundTimer(): void {
  clearOutboundTimer()
  outboundDragTimer = window.setTimeout(() => {
    outboundDragActive = false
    outboundDragTimer = null
  }, OUTBOUND_DRAG_SAFETY_MS)
}

/** True while the user is dragging an image out of this window via native OS file drag. */
export function isOutboundImageDragActive(): boolean {
  return outboundDragActive
}

export function markOutboundImageDragStart(): void {
  outboundDragActive = true
  suppressClickUntil = performance.now() + CLICK_SUPPRESS_MS
  armOutboundTimer()
}

export function markOutboundImageDragEnd(): void {
  outboundDragActive = false
  clearOutboundTimer()
}

/** Serialize lightweight metadata attributes onto a content `<img>` for native OS drag-out. */
export function imageDragAttrs(options: {
  name?: string
  location?: FileLocation
  enabled?: boolean
}): {
  draggable?: boolean
  'data-drag-image'?: 'true'
  'data-drag-image-name'?: string
  'data-drag-image-location'?: string
} {
  if (options.enabled === false) {
    return { draggable: false }
  }
  const attrs: {
    draggable?: boolean
    'data-drag-image'?: 'true'
    'data-drag-image-name'?: string
    'data-drag-image-location'?: string
  } = {
    draggable: true,
    'data-drag-image': 'true',
  }
  if (options.name) attrs['data-drag-image-name'] = options.name
  if (options.location && !options.location.local) {
    attrs['data-drag-image-location'] = JSON.stringify(options.location)
  }
  return attrs
}

function parseLocation(img: HTMLImageElement): FileLocation | undefined {
  const raw = img.dataset.dragImageLocation
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as FileLocation
    if (parsed && typeof parsed === 'object' && !parsed.local && typeof parsed.path === 'string' && parsed.path) {
      return parsed
    }
  } catch {
    // ignore malformed attribute
  }
  return undefined
}

function inferImageName(img: HTMLImageElement, location?: FileLocation): string {
  const explicit = img.dataset.dragImageName?.trim()
  if (explicit) return explicit
  if (location?.path) {
    const leaf = location.path.split(/[\\/]/).at(-1)?.trim()
    if (leaf && !leaf.startsWith('nm_')) return leaf
  }
  const alt = img.getAttribute('alt')?.trim()
  if (alt && alt.length <= 120) return alt
  const src = img.currentSrc || img.src || ''
  if (/^https?:\/\//i.test(src)) {
    try {
      const leaf = decodeURIComponent(new URL(src).pathname.split('/').at(-1) || '').trim()
      if (leaf) return leaf
    } catch {
      // ignore invalid URL
    }
  }
  return 'image'
}

function isEligibleImage(node: EventTarget | null): HTMLImageElement | null {
  if (!(node instanceof Element)) return null
  const img = node instanceof HTMLImageElement ? node : node.closest<HTMLImageElement>('img')
  if (!img) return null
  if (img.getAttribute('draggable') === 'false' || img.draggable === false) return null
  if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null
  const src = img.currentSrc || img.src
  if (!src) return null
  if (
    img.closest(
      '[data-no-native-drag], [data-file], .message-file-thumb, .audio-queue-item, .shared-file-cover, .channel-profile-picture, .group-sticker-tile, .attachment-pill',
    ) ||
    img.matches('.library-file-thumb-img, .brand-symbol, .chats-draft-thumbnail, .bot-channel-board-thumb')
  ) {
    return null
  }
  if (img.dataset.dragImage === 'true') return img
  // Skip tiny decorative icons and user/channel/provider avatars unless explicitly opted in.
  if (img.naturalWidth < 24 || img.naturalHeight < 24) return null
  if (img.closest('.avatar, [class*="avatar"], .icon, [role="menuitem"]')) return null
  return img
}

function buildRoundedDragIconDataUrl(img: HTMLImageElement): string | undefined {
  const src = img.currentSrc || img.src
  if (!src || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return undefined
  const cached = iconCache.get(img)
  if (cached && cached.src === src) return cached.dataUrl

  try {
    const scale = Math.min(1, ICON_MAX_PX / Math.max(img.naturalWidth, img.naturalHeight))
    const w = Math.max(24, Math.round(img.naturalWidth * scale))
    const h = Math.max(24, Math.round(img.naturalHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined

    const radius = Math.min(14, Math.max(6, Math.round(Math.min(w, h) * 0.08)))
    ctx.save()
    ctx.beginPath()
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(0, 0, w, h, radius)
    } else {
      ctx.rect(0, 0, w, h)
    }
    ctx.clip()
    ctx.drawImage(img, 0, 0, w, h)
    ctx.restore()

    // Subtle hairline border so light-colored paper posters stay visible against light app backgrounds.
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.22)'
    ctx.lineWidth = 2
    ctx.beginPath()
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(1, 1, w - 2, h - 2, Math.max(2, radius - 1))
    } else {
      ctx.rect(1, 1, w - 2, h - 2)
    }
    ctx.stroke()

    const dataUrl = canvas.toDataURL('image/png')
    if (dataUrl.startsWith('data:image/png;base64,')) {
      iconCache.set(img, { src, dataUrl })
      return dataUrl
    }
  } catch {
    // Cross-origin tainted canvas — main process will build icon from staged file or fallback.
  }
  return undefined
}

function isAnimatedWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false
  if (
    bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50
  ) {
    return false
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 12
  const limit = Math.min(bytes.length, 4096)
  while (pos + 8 <= limit) {
    const isAnim =
      bytes[pos] === 0x41 && bytes[pos + 1] === 0x4e && bytes[pos + 2] === 0x49 && bytes[pos + 3] === 0x4d
    if (isAnim) return true
    const isVp8x =
      bytes[pos] === 0x56 && bytes[pos + 1] === 0x50 && bytes[pos + 2] === 0x38 && bytes[pos + 3] === 0x58
    if (isVp8x && pos + 8 < bytes.length && (bytes[pos + 8] & 0x02) !== 0) return true
    const chunkLen = view.getUint32(pos + 4, true)
    const step = 8 + chunkLen + (chunkLen & 1)
    if (step <= 8 || pos + step > limit) break
    pos += step
  }
  return false
}

function looksLikeCompatTranscodeSource(src: string, name: string, location?: FileLocation): boolean {
  if (/^data:image\/(?:webp|avif|svg\+xml)(?:[;,])/i.test(src)) return true
  if (/\.(?:webp|avif|svg)$/i.test(name)) return true
  if (location?.path && /\.(?:webp|avif|svg)$/i.test(location.path)) return true
  return false
}

function isAnimatedWebpDataUrl(dataUrl: string): boolean {
  if (!/^data:image\/webp;base64,/i.test(dataUrl)) return false
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return false
  try {
    // First 64 base64 chars decode to 48 bytes, covering RIFF + WEBP + VP8X feature flags.
    const head = atob(dataUrl.slice(comma + 1, comma + 1 + 128))
    const bytes = new Uint8Array(head.length)
    for (let i = 0; i < head.length; i++) bytes[i] = head.charCodeAt(i)
    return isAnimatedWebp(bytes)
  } catch {
    return false
  }
}

function encodeImageElementToPngDataUrlSync(img: HTMLImageElement): string | undefined {
  if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return undefined
  if (img.naturalWidth * img.naturalHeight > MAX_COMPAT_CANVAS_PIXELS) return undefined
  try {
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    ctx.drawImage(img, 0, 0)
    const out = canvas.toDataURL('image/png')
    if (out.startsWith('data:image/png;base64,') && out.length <= MAX_COMPAT_PNG_DATA_URL_LEN) {
      return out
    }
  } catch {
    // Tainted cross-origin image; ignore.
  }
  return undefined
}

async function encodeImageElementToPngDataUrlAsync(img: HTMLImageElement): Promise<string | undefined> {
  if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return undefined
  if (img.naturalWidth * img.naturalHeight > MAX_COMPAT_CANVAS_PIXELS) return undefined
  try {
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    ctx.drawImage(img, 0, 0)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'))
    if (!blob || blob.size > 20 * 1024 * 1024) return undefined
    const buf = new Uint8Array(await blob.arrayBuffer())
    return `data:image/png;base64,${bytesToBase64(buf)}`
  } catch {
    return undefined
  }
}

function cacheKeyFor(img: HTMLImageElement, location?: FileLocation, name?: string): string {
  const src = img.currentSrc || img.src || ''
  if (location) return `loc:${JSON.stringify(location)}|${name ?? ''}`
  if (src.length <= 256) return `src:${src}|${name ?? ''}`
  // Fast fingerprint for large inline data: URLs without hashing megabytes on every pointerdown.
  return `data:${src.length}:${src.slice(0, 64)}:${src.slice(src.length >> 1, (src.length >> 1) + 48)}:${src.slice(-48)}|${name ?? ''}`
}

function prunePreparedCache(): void {
  const ts = Date.now()
  for (const [k, v] of preparedCache) {
    if (v.expiresAt <= ts && !v.pending) preparedCache.delete(k)
  }
  while (preparedCache.size > MAX_PREPARED_CACHE) {
    const oldest = preparedCache.keys().next().value
    if (!oldest) break
    preparedCache.delete(oldest)
  }
}

function warmImageForDrag(img: HTMLImageElement): void {
  if (!api.prepareImageDrag) return
  const location = parseLocation(img)
  const name = inferImageName(img, location)
  const src = img.currentSrc || img.src || ''
  const key = cacheKeyFor(img, location, name)

  // Always warm the tiny rounded Retina drag icon while the user's button is going down.
  buildRoundedDragIconDataUrl(img)

  const existing = preparedCache.get(key)
  if (existing && (existing.pending || (existing.token && existing.expiresAt > Date.now()))) {
    return
  }

  prunePreparedCache()
  const entry: PreparedCacheEntry = { expiresAt: Date.now() + PREPARED_TTL_MS }
  const work = (async () => {
    try {
      const req: NativeImageDragPrepareRequest = { name }
      if (location) {
        req.location = location
        if (looksLikeCompatTranscodeSource(src, name, location) && !isAnimatedWebpDataUrl(src)) {
          const compat = await encodeImageElementToPngDataUrlAsync(img)
          if (compat) {
            req.compatiblePngDataUrl = compat
            entry.compatiblePngDataUrl = compat
          }
        }
        // Try tiny location-only IPC first (zero base64 copy for local channel/workspace images).
        const fast = await api.prepareImageDrag!(req)
        if (fast?.ok && fast.token) {
          entry.token = fast.token
          entry.expiresAt = Date.now() + PREPARED_TTL_MS
          return
        }
        // Fallback for remote cloud-host workspaces, virtual @bot/ files, or blob:/http: previews.
        if (src.startsWith('data:image/') && src.length <= MAX_INLINE_DATA_URL_LEN) {
          const fallback = await api.prepareImageDrag!({
            name,
            dataUrl: src,
            ...(entry.compatiblePngDataUrl ? { compatiblePngDataUrl: entry.compatiblePngDataUrl } : {}),
          })
          if (fallback?.ok && fallback.token) {
            entry.token = fallback.token
            entry.expiresAt = Date.now() + PREPARED_TTL_MS
          }
          return
        }
        // Clear location so blob:/http: fallback branch below handles it cleanly.
        delete req.location
      }
      if (src.startsWith('data:image/') && src.length <= MAX_INLINE_DATA_URL_LEN) {
        if (/^data:image\/svg\+xml,(?!;base64)/i.test(src) || (/^data:image\/svg\+xml;/i.test(src) && !/;base64,/i.test(src))) {
          const svgPng = await encodeImageElementToPngDataUrlAsync(img)
          if (svgPng) {
            req.dataUrl = svgPng
            entry.compatiblePngDataUrl = svgPng
          }
        } else {
          req.dataUrl = src
          if (looksLikeCompatTranscodeSource(src, name) && !isAnimatedWebpDataUrl(src)) {
            const compat = await encodeImageElementToPngDataUrlAsync(img)
            if (compat) {
              req.compatiblePngDataUrl = compat
              entry.compatiblePngDataUrl = compat
            }
          }
        }
      } else if (src.startsWith('blob:') || /^https?:\/\//i.test(src)) {
        try {
          const resp = await fetch(src)
          if (resp.ok) {
            const blob = await resp.blob()
            if (blob.size > 0 && blob.size <= 25 * 1024 * 1024) {
              const bytes = new Uint8Array(await blob.arrayBuffer())
              const mime = blob.type.startsWith('image/') ? blob.type : 'image/png'
              req.dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`
              const needsCompat =
                (/^image\/(?:webp|avif|svg\+xml)$/i.test(mime) || looksLikeCompatTranscodeSource(src, name)) &&
                !isAnimatedWebp(bytes)
              if (needsCompat) {
                const compat = await encodeImageElementToPngDataUrlAsync(img)
                if (compat) {
                  req.compatiblePngDataUrl = compat
                  entry.compatiblePngDataUrl = compat
                }
              }
            }
          }
        } catch {
          // Cross-origin fetch blocked; fall back to decoded canvas PNG below.
        }
        if (!req.dataUrl) {
          const fallbackPng = await encodeImageElementToPngDataUrlAsync(img)
          if (fallbackPng) {
            req.dataUrl = fallbackPng
            entry.compatiblePngDataUrl = fallbackPng
          }
        }
      }

      if (!req.location && !req.dataUrl && !req.compatiblePngDataUrl) return
      const res = await api.prepareImageDrag!(req)
      if (res?.ok && res.token) {
        entry.token = res.token
        entry.expiresAt = Date.now() + PREPARED_TTL_MS
      }
    } catch {
      // Non-fatal; dragstart still has synchronous fallback paths.
    } finally {
      entry.pending = undefined
    }
  })()

  entry.pending = work
  preparedCache.set(key, entry)
}

/**
 * Install global capture-phase listeners enabling native OS file drag-out
 * (QQ, WeChat, Telegram, Finder, Mail, Notes, browsers, etc.) for content images
 * in Electron desktop mode. Safe no-op in Web mode.
 */
export function installGlobalNativeImageDrag(): () => void {
  if (api.mode === 'web' || typeof api.startImageDrag !== 'function') {
    return () => {}
  }

  const onPointerDown = (event: PointerEvent) => {
    // Any fresh primary press clears post-drag click suppression and stale outbound flag.
    suppressClickUntil = 0
    if (outboundDragActive) markOutboundImageDragEnd()
    if (event.button !== 0 || event.pointerType === 'touch') return
    const img = isEligibleImage(event.target)
    if (img) warmImageForDrag(img)
  }

  const onDragStart = (event: DragEvent) => {
    const img = isEligibleImage(event.target)
    if (!img) return
    const location = parseLocation(img)
    const name = inferImageName(img, location)
    const src = img.currentSrc || img.src || ''
    const key = cacheKeyFor(img, location, name)
    const prepared = preparedCache.get(key)
    const token = prepared?.token && prepared.expiresAt > Date.now() ? prepared.token : undefined

    const payload: NativeImageDragRequest = { name }
    if (token) {
      payload.token = token
    } else {
      if (location) payload.location = location
      if (src.startsWith('data:image/') && /;base64,/i.test(src.slice(0, 80)) && src.length <= MAX_INLINE_DATA_URL_LEN) {
        payload.dataUrl = src
      } else if (!location || location.asset) {
        // Ultra-fast drag on a blob:/http:/UTF-8 SVG or async-validated { asset } image before prepare settled.
        const syncPng = prepared?.compatiblePngDataUrl ?? encodeImageElementToPngDataUrlSync(img)
        if (syncPng) payload.dataUrl = syncPng
      }
      if (looksLikeCompatTranscodeSource(src, name, location) && !isAnimatedWebpDataUrl(src)) {
        const compat = prepared?.compatiblePngDataUrl ?? encodeImageElementToPngDataUrlSync(img)
        if (compat) payload.compatiblePngDataUrl = compat
      }
    }

    if (!payload.token && !payload.location && !payload.dataUrl && !payload.compatiblePngDataUrl) {
      // Nothing synchronous available (e.g. uncached tainted cross-origin image); keep browser default.
      return
    }

    const iconDataUrl = buildRoundedDragIconDataUrl(img)
    if (iconDataUrl) payload.iconDataUrl = iconDataUrl

    event.preventDefault()
    event.stopPropagation()
    markOutboundImageDragStart()
    api.startImageDrag!(payload)
  }

  const onClickCapture = (event: MouseEvent) => {
    // Chromium emits a synthetic click after dragstart.preventDefault() when mouseup stays over the button/image.
    if (suppressClickUntil > 0 && performance.now() <= suppressClickUntil) {
      suppressClickUntil = 0
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') suppressClickUntil = 0
  }

  const onDragEndCapture = () => {
    if (outboundDragActive) markOutboundImageDragEnd()
  }

  const onDropBubble = () => {
    if (outboundDragActive) markOutboundImageDragEnd()
  }

  const onPointerMove = (event: PointerEvent) => {
    if (outboundDragActive && event.buttons === 0) {
      markOutboundImageDragEnd()
    }
  }

  const onWindowBlur = () => {
    if (outboundDragActive) markOutboundImageDragEnd()
  }

  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('dragstart', onDragStart, true)
  document.addEventListener('click', onClickCapture, true)
  document.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('dragend', onDragEndCapture, true)
  window.addEventListener('drop', onDropBubble, false)
  window.addEventListener('pointermove', onPointerMove, true)
  window.addEventListener('blur', onWindowBlur)
  const offDragEnd = api.onImageDragEnd?.(() => {
    // Clear active outbound state once main's native startDrag reports failure immediately.
    // On macOS, a failed startDrag never fires DOM dragend.
    suppressClickUntil = 0
    markOutboundImageDragEnd()
  })

  return () => {
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('dragstart', onDragStart, true)
    document.removeEventListener('click', onClickCapture, true)
    document.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('dragend', onDragEndCapture, true)
    window.removeEventListener('drop', onDropBubble, false)
    window.removeEventListener('pointermove', onPointerMove, true)
    window.removeEventListener('blur', onWindowBlur)
    offDragEnd?.()
    markOutboundImageDragEnd()
    suppressClickUntil = 0
  }
}
