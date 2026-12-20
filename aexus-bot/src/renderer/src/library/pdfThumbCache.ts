export type ThumbEntry = {
  url: string
  isObjectUrl: boolean
}

export const DEFAULT_MAX_THUMB_ENTRIES = 48

function safeRevokeObjectUrl(url: string): void {
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function' && url.startsWith('blob:')) {
      URL.revokeObjectURL(url)
    }
  } catch {
    /* ignore revoke errors in detached contexts */
  }
}

/**
 * Bounded LRU thumbnail cache backed by Blob ObjectURLs.
 * Evicts least-recently-used pages and revokes their ObjectURLs so browsing
 * 1000+ page textbooks never leaks JS heap memory via unbounded Base64 strings.
 */
export class PdfThumbCache {
  private readonly maxEntries: number
  private readonly map = new Map<number, ThumbEntry>()

  constructor(maxEntries = DEFAULT_MAX_THUMB_ENTRIES) {
    this.maxEntries = Math.max(4, maxEntries)
  }

  get size(): number {
    return this.map.size
  }

  get(pageNumber: number): string | undefined {
    const entry = this.map.get(pageNumber)
    if (!entry) return undefined
    // Promote to most-recently-used
    this.map.delete(pageNumber)
    this.map.set(pageNumber, entry)
    return entry.url
  }

  has(pageNumber: number): boolean {
    return this.map.has(pageNumber)
  }

  set(pageNumber: number, url: string, isObjectUrl = url.startsWith('blob:')): void {
    const existing = this.map.get(pageNumber)
    if (existing) {
      if (existing.url !== url && existing.isObjectUrl) {
        safeRevokeObjectUrl(existing.url)
      }
      this.map.delete(pageNumber)
    }
    this.map.set(pageNumber, { url, isObjectUrl })
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      const evicted = this.map.get(oldestKey)
      this.map.delete(oldestKey)
      if (evicted?.isObjectUrl) {
        safeRevokeObjectUrl(evicted.url)
      }
    }
  }

  delete(pageNumber: number): void {
    const existing = this.map.get(pageNumber)
    if (!existing) return
    this.map.delete(pageNumber)
    if (existing.isObjectUrl) safeRevokeObjectUrl(existing.url)
  }

  clear(): void {
    for (const entry of this.map.values()) {
      if (entry.isObjectUrl) safeRevokeObjectUrl(entry.url)
    }
    this.map.clear()
  }
}

/**
 * Encode a thumbnail canvas as a JPEG Blob ObjectURL (off-heap storage) with a
 * graceful fallback to data URL when `toBlob` or `createObjectURL` is absent.
 */
export function canvasToThumbUrl(canvas: HTMLCanvasElement, quality = 0.72): Promise<ThumbEntry> {
  if (
    typeof canvas.toBlob === 'function' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    return new Promise<ThumbEntry>((resolve) => {
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve({ url: URL.createObjectURL(blob), isObjectUrl: true })
          } else {
            resolve({ url: canvas.toDataURL('image/jpeg', quality), isObjectUrl: false })
          }
        },
        'image/jpeg',
        quality,
      )
    })
  }
  return Promise.resolve({ url: canvas.toDataURL('image/jpeg', quality), isObjectUrl: false })
}
