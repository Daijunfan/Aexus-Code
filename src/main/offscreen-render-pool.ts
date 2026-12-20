import { BrowserWindow } from 'electron'

export type OffscreenRenderPoolStats = {
  active: number
  idle: number
  queued: number
  createdTotal: number
  reusedTotal: number
  maxConcurrent: number
}

type PooledWindow = {
  win: BrowserWindow
  idleTimer?: ReturnType<typeof setTimeout>
}

const DEFAULT_IDLE_TTL_MS = 45_000
const DEFAULT_MAX_CONCURRENT = Math.max(
  1,
  Math.min(4, Number.parseInt(process.env.AEXUS_BOT_MAX_RENDER_WORKERS || '2', 10) || 2),
)

/**
 * Only `about:blank` and inline `data:text/html` visual payloads are permitted for
 * page-initiated navigations/redirects inside offscreen visual render windows.
 * Rejects `http://`, `https://`, `file://`, `javascript:`, and arbitrary schemes.
 */
export function isAllowedOffscreenUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (trimmed === 'about:blank' || trimmed.startsWith('about:blank#')) return true
  if (/^data:text\/html(?:[;,]|$)/i.test(trimmed)) return true
  return false
}

/**
 * Bounded offscreen Chromium window pool + concurrency semaphore for PDF export
 * and HTML-to-PNG visual card rendering. Prevents spawning unbounded Chromium
 * renderer processes under concurrent multi-Agent load and avoids cold-start
 * overhead on back-to-back renders while auto-reclaiming idle processes.
 */
export class OffscreenRenderPool {
  private readonly maxConcurrent: number
  private readonly idleTtlMs: number
  private readonly idle: PooledWindow[] = []
  private readonly waiters: Array<() => void> = []
  private active = 0
  private createdTotal = 0
  private reusedTotal = 0
  private disposed = false

  constructor(maxConcurrent = DEFAULT_MAX_CONCURRENT, idleTtlMs = DEFAULT_IDLE_TTL_MS) {
    this.maxConcurrent = Math.max(1, maxConcurrent)
    this.idleTtlMs = Math.max(2_000, idleTtlMs)
  }

  getStats(): OffscreenRenderPoolStats {
    return {
      active: this.active,
      idle: this.idle.length,
      queued: this.waiters.length,
      createdTotal: this.createdTotal,
      reusedTotal: this.reusedTotal,
      maxConcurrent: this.maxConcurrent,
    }
  }

  stats(): OffscreenRenderPoolStats {
    return this.getStats()
  }

  private createWindow(width: number, height: number, backgroundColor: string): BrowserWindow {
    this.createdTotal += 1
    const win = new BrowserWindow({
      show: false,
      width,
      height,
      enableLargerThanScreen: true,
      useContentSize: true,
      backgroundColor,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    })
    win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
    win.webContents.on?.('will-navigate', (event, url) => {
      if (!isAllowedOffscreenUrl(url)) event.preventDefault()
    })
    win.webContents.on?.('will-redirect', (event, url) => {
      if (!isAllowedOffscreenUrl(url)) event.preventDefault()
    })
    win.webContents.on?.('will-frame-navigate', (details) => {
      if (!details.isMainFrame && !isAllowedOffscreenUrl(details.url)) {
        details.preventDefault()
      }
    })
    return win
  }

  private takeIdleWindow(): BrowserWindow | null {
    while (this.idle.length > 0) {
      const entry = this.idle.pop()!
      if (entry.idleTimer) clearTimeout(entry.idleTimer)
      if (!entry.win.isDestroyed() && !entry.win.webContents.isDestroyed() && !entry.win.webContents.isCrashed()) {
        this.reusedTotal += 1
        return entry.win
      }
      if (!entry.win.isDestroyed()) entry.win.destroy()
    }
    return null
  }

  private async acquireSlot(): Promise<void> {
    if (this.disposed) throw new Error('Offscreen render pool is disposed')
    if (this.active < this.maxConcurrent) {
      this.active += 1
      return
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve)
    })
    if (this.disposed) throw new Error('Offscreen render pool is disposed')
    this.active += 1
  }

  private releaseSlot(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.waiters.shift()
    if (next) next()
  }

  private async parkWindow(win: BrowserWindow): Promise<void> {
    if (
      this.disposed ||
      win.isDestroyed() ||
      win.webContents.isDestroyed() ||
      win.webContents.isCrashed() ||
      this.idle.length >= this.maxConcurrent
    ) {
      if (!win.isDestroyed()) win.destroy()
      return
    }
    try {
      await win.loadURL('about:blank')
      if (win.isDestroyed() || win.webContents.isDestroyed()) return
      win.webContents.setZoomFactor(1)
    } catch {
      if (!win.isDestroyed()) win.destroy()
      return
    }
    if (this.disposed || win.isDestroyed()) {
      if (!win.isDestroyed()) win.destroy()
      return
    }
    const entry: PooledWindow = { win }
    entry.idleTimer = setTimeout(() => {
      const idx = this.idle.indexOf(entry)
      if (idx >= 0) this.idle.splice(idx, 1)
      if (!win.isDestroyed()) win.destroy()
    }, this.idleTtlMs)
    entry.idleTimer.unref()
    this.idle.push(entry)
  }

  async run<T>(
    options: { width: number; height: number; backgroundColor?: string },
    task: (win: BrowserWindow) => Promise<T>,
  ): Promise<T> {
    await this.acquireSlot()
    let win: BrowserWindow | null = null
    let healthy = false
    try {
      const bg = options.backgroundColor ?? '#ffffff'
      win = this.takeIdleWindow()
      if (win) {
        try {
          win.setBackgroundColor(bg)
          win.setContentSize(options.width, options.height)
        } catch {
          if (!win.isDestroyed()) win.destroy()
          win = null
        }
      }
      if (!win) {
        win = this.createWindow(options.width, options.height, bg)
      }
      const result = await task(win)
      healthy = !win.isDestroyed() && !win.webContents.isDestroyed() && !win.webContents.isCrashed()
      return result
    } finally {
      if (win) {
        if (healthy) {
          await this.parkWindow(win).catch(() => {
            if (win && !win.isDestroyed()) win.destroy()
          })
        } else if (!win.isDestroyed()) {
          win.destroy()
        }
      }
      this.releaseSlot()
    }
  }

  reopen(): void {
    this.disposed = false
  }

  dispose(): void {
    this.disposed = true
    while (this.idle.length > 0) {
      const entry = this.idle.pop()!
      if (entry.idleTimer) clearTimeout(entry.idleTimer)
      if (!entry.win.isDestroyed()) entry.win.destroy()
    }
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()
      if (next) next()
    }
  }

  close(): void {
    this.dispose()
  }
}

export const offscreenRenderPool = new OffscreenRenderPool()
