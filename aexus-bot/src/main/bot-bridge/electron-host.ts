import { session, type BrowserWindow } from 'electron'
import {
  getAuthStatus,
  getCookies,
  importCookies,
  openAuthWindow,
  reloadProviderViews,
} from './electron-host-auth'
import {
  clearViewNetworkTracking,
  closeAllWebSocketsOnView,
  detachDebuggerSync,
  executeInSubframes,
  fetchBinaryInSession,
  fetchInSession,
  installNetworkTap,
  openWebSocketInView,
  streamFetchInSession,
} from './electron-host-fetch'
import {
  assertValidNavigationUrl,
  attachNavigationGuard,
  buildCleanUserAgent,
  isAllowedOAuthPopupUrl,
  PROXY_REFRESH_INTERVAL_MS,
  stripElectronFromClientHints,
  type ConfiguredSession,
  type ElectronHostContext,
  type ManagedView,
} from './electron-host-policy'
import {
  attachView,
  clickInView,
  destroyView,
  detachView,
  downloadChatDocument,
  ensureView,
  executeChatDom,
  executeInView,
  navigateView,
  pressKeyInView,
  reapplyBoundsForZoom,
  replaceFocusedTextInView,
  setBounds,
  setViewFocusEmulation,
} from './electron-host-views'
import type {
  NativeActiveViewState,
  NativeAttachViewOptions,
  NativeAuthStatus,
  NativeBinaryFetchResponse,
  NativeCookie,
  NativeFetchInit,
  NativeFetchResponse,
  NativeImportCookie,
  NativeNetworkTapEvent,
  NativeNetworkTapFilter,
  NativeStreamResponseMeta,
  NativeViewBounds,
  NativeViewHandle,
  NativeWebHost,
  NativeWebSocketCallbacks,
  NativeWebSocketHandle,
  NativeWebSocketOptions,
} from './native-host'
import { buildElectronProxyConfig, detectSystemProxyAsync } from './proxy-env'

export { assertValidNavigationUrl, attachNavigationGuard, isAllowedOAuthPopupUrl }

export type ElectronNativeWebHostOptions = {
  getMainWindow: () => BrowserWindow | undefined
  isHiddenMode: () => boolean
  getPreloadPath?: () => string | undefined
}

export class ElectronNativeWebHost implements NativeWebHost {
  private readonly getMainWindow: () => BrowserWindow | undefined
  private readonly isHiddenMode: () => boolean
  private readonly getPreloadPath?: () => string | undefined

  private readonly sessions = new Map<string, ConfiguredSession>()
  private readonly views = new Map<string, ManagedView>()
  private readonly pendingViews = new Map<string, Promise<NativeViewHandle>>()
  private readonly authWindows = new Map<string, BrowserWindow>()
  private readonly openPopups = new Set<BrowserWindow>()
  private readonly authChangeListeners = new Set<(providerId: string) => void>()
  private activeView: NativeActiveViewState | null = null
  private lastRawBounds: NativeViewBounds | null = null
  private attachSeq = 0
  private disposed = false
  private readonly ctx: ElectronHostContext

  constructor(options: ElectronNativeWebHostOptions) {
    this.getMainWindow = options.getMainWindow
    this.isHiddenMode = options.isHiddenMode
    this.getPreloadPath = options.getPreloadPath

    const self = this
    this.ctx = {
      sessions: this.sessions,
      views: this.views,
      pendingViews: this.pendingViews,
      authWindows: this.authWindows,
      openPopups: this.openPopups,
      get activeView() {
        return self.activeView
      },
      set activeView(next: NativeActiveViewState | null) {
        self.activeView = next
      },
      get lastRawBounds() {
        return self.lastRawBounds
      },
      set lastRawBounds(next: NativeViewBounds | null) {
        self.lastRawBounds = next
      },
      get attachSeq() {
        return self.attachSeq
      },
      set attachSeq(next: number) {
        self.attachSeq = next
      },
      get disposed() {
        return self.disposed
      },
      getMainWindow: () => self.getMainWindow(),
      isHiddenMode: () => self.isHiddenMode(),
      getPreloadPath: () => self.getPreloadPath?.(),
      getPartitionName: (providerId: string) => self.getPartitionName(providerId),
      getConfiguredSession: (providerId: string) => self.getConfiguredSession(providerId),
      configurePopupPolicy: (wc: Electron.WebContents, partition: string, cleanUserAgent: string) =>
        self.configurePopupPolicy(wc, partition, cleanUserAgent),
      emitAuthChange: (providerId: string) => self.emitAuthChange(providerId),
      reloadProviderViews: (providerId: string) => self.reloadProviderViews(providerId),
      destroyView: (key: string) => self.destroyView(key),
    }
  }

  onAuthChange(listener: (providerId: string) => void): () => void {
    this.authChangeListeners.add(listener)
    return () => {
      this.authChangeListeners.delete(listener)
    }
  }

  private emitAuthChange(providerId: string): void {
    for (const listener of this.authChangeListeners) {
      try {
        listener(providerId)
      } catch {
        // Best-effort auth listener notification.
      }
    }
  }

  isAvailable(): boolean {
    return !this.disposed
  }

  getPartitionName(providerId: string): string {
    const id = String(providerId || '').trim().toLowerCase()
    if (id === 'chatgpt' || id === 'dots') return 'persist:chats-chatgpt'
    if (id === 'grok') return 'persist:chats-grok'
    if (id === 'grokbot') return 'persist:chats-grokbot'
    if (id === 'gemini') return 'persist:chats-gemini'
    const safe = id.replace(/[^a-z0-9_-]/g, '_') || 'default'
    return `persist:chats-${safe}`
  }

  private async getConfiguredSession(providerId: string): Promise<ConfiguredSession> {
    if (this.disposed) throw new Error('ElectronNativeWebHost is disposed')
    const partition = this.getPartitionName(providerId)
    let entry = this.sessions.get(partition)
    const now = Date.now()

    if (!entry) {
      const sess = session.fromPartition(partition)
      const cleanUserAgent = buildCleanUserAgent(sess.getUserAgent())
      sess.setUserAgent(cleanUserAgent)
      entry = {
        session: sess,
        cleanUserAgent,
        proxyAppliedAt: 0,
        proxyActive: false,
        lastProxySignature: null,
        headerHygieneInstalled: false,
      }
      if (sess.webRequest && typeof sess.webRequest.onBeforeSendHeaders === 'function') {
        sess.webRequest.onBeforeSendHeaders((details, callback) => {
          const headers = { ...details.requestHeaders }
          let hasAcceptLang = false
          for (const key of Object.keys(headers)) {
            const lower = key.toLowerCase()
            if (lower === 'user-agent' && typeof headers[key] === 'string' && /electron|aexus/i.test(headers[key])) {
              headers[key] = cleanUserAgent
            } else if (
              (lower === 'sec-ch-ua' || lower === 'sec-ch-ua-full-version-list') &&
              typeof headers[key] === 'string' &&
              /electron|aexus/i.test(headers[key])
            ) {
              headers[key] = stripElectronFromClientHints(headers[key])
            } else if (lower === 'accept-language') {
              hasAcceptLang = true
            }
          }
          if (!hasAcceptLang) {
            headers['Accept-Language'] = 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7'
          }
          callback({ requestHeaders: headers })
        })
        entry.headerHygieneInstalled = true
      }
      this.sessions.set(partition, entry)
    }

    if (now - entry.proxyAppliedAt >= PROXY_REFRESH_INTERVAL_MS) {
      const proxyInfo = await detectSystemProxyAsync()
      const proxyCfg = buildElectronProxyConfig(proxyInfo)
      const nextSig = JSON.stringify(proxyCfg)
      entry.proxyActive = proxyInfo.active
      entry.proxyAppliedAt = Date.now()
      if (nextSig !== entry.lastProxySignature) {
        entry.lastProxySignature = nextSig
        try {
          await entry.session.setProxy(proxyCfg)
        } catch {
          // Best-effort proxy sync.
        }
      }
    }

    return entry
  }

  private configurePopupPolicy(wc: Electron.WebContents, partition: string, cleanUserAgent: string): void {
    wc.setWindowOpenHandler(({ url }) => {
      if (this.isHiddenMode() || this.disposed) {
        return { action: 'deny' }
      }
      if (!isAllowedOAuthPopupUrl(url)) {
        return { action: 'deny' }
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          show: true,
          autoHideMenuBar: true,
          webPreferences: {
            partition,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: false,
          },
        },
      }
    })

    wc.on('did-create-window', (childWindow) => {
      if (this.isHiddenMode() || this.disposed) {
        if (!childWindow.isDestroyed()) childWindow.destroy()
        return
      }
      this.openPopups.add(childWindow)
      if (!childWindow.webContents.isDestroyed()) {
        childWindow.webContents.setUserAgent(cleanUserAgent)
        attachNavigationGuard(childWindow.webContents, 'oauth')
        childWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      }
      childWindow.on('closed', () => {
        this.openPopups.delete(childWindow)
      })
    })
  }

  ensureView(key: string, providerId: string, url?: string): Promise<NativeViewHandle> {
    return ensureView(this.ctx, key, providerId, url)
  }

  destroyView(key: string): Promise<void> {
    return destroyView(this.ctx, key)
  }

  downloadChatDocument(key: string, name: string, click: () => Promise<void>): Promise<Uint8Array> {
    return downloadChatDocument(this.ctx, key, name, click)
  }

  executeChatDom<T>(key: string, script: string): Promise<T> {
    return executeChatDom<T>(this.ctx, key, script)
  }

  executeInView<T = unknown>(key: string, script: string): Promise<T> {
    return executeInView<T>(this.ctx, key, script)
  }

  executeInSubframes<T = unknown>(
    key: string,
    filter: { urlIncludes?: string; origin?: string },
    script: string,
  ): Promise<Array<{ url: string; result: T }>> {
    return executeInSubframes<T>(this.ctx, key, filter, script)
  }

  setViewFocusEmulation(key: string, enabled: boolean): Promise<void> {
    return setViewFocusEmulation(this.ctx, key, enabled)
  }

  replaceFocusedTextInView(
    key: string,
    text: string,
    selector?: string,
    opts?: { append?: boolean; skipClick?: boolean },
  ): Promise<void> {
    return replaceFocusedTextInView(this.ctx, key, text, selector, opts)
  }

  pressKeyInView(key: string, keyName: 'Enter' | 'Escape', selector?: string): Promise<void> {
    return pressKeyInView(this.ctx, key, keyName, selector)
  }

  clickInView(key: string, selector: string): Promise<boolean> {
    return clickInView(this.ctx, key, selector)
  }

  fetchInSession(providerId: string, url: string, init?: NativeFetchInit): Promise<NativeFetchResponse> {
    return fetchInSession(this.ctx, providerId, url, init)
  }

  fetchBinaryInSession(providerId: string, url: string, init?: NativeFetchInit): Promise<NativeBinaryFetchResponse> {
    return fetchBinaryInSession(this.ctx, providerId, url, init)
  }

  streamFetchInSession(
    providerId: string,
    url: string,
    init: NativeFetchInit | undefined,
    onChunk: (chunk: string | Uint8Array) => void,
    signal?: AbortSignal,
  ): Promise<NativeStreamResponseMeta> {
    return streamFetchInSession(this.ctx, providerId, url, init, onChunk, signal)
  }

  openWebSocketInView(
    key: string,
    url: string,
    options: NativeWebSocketOptions | undefined,
    callbacks: NativeWebSocketCallbacks,
  ): Promise<NativeWebSocketHandle> {
    return openWebSocketInView(this.ctx, key, url, options, callbacks)
  }

  installNetworkTap(
    key: string,
    filter: NativeNetworkTapFilter,
    onEvent: (event: NativeNetworkTapEvent) => void,
  ): Promise<() => void> {
    return installNetworkTap(this.ctx, key, filter, onEvent)
  }

  getCookies(providerId: string, url?: string): Promise<NativeCookie[]> {
    return getCookies(this.ctx, providerId, url)
  }

  importCookies(
    providerId: string,
    cookies: NativeImportCookie[],
  ): Promise<{ imported: number; skipped: number; failed: number; changed: number }> {
    return importCookies(this.ctx, providerId, cookies)
  }

  reloadProviderViews(providerId: string): Promise<number> {
    return reloadProviderViews(this.ctx, providerId)
  }

  getAuthStatus(providerId: string): Promise<NativeAuthStatus> {
    return getAuthStatus(this.ctx, providerId)
  }

  attachView(opts: NativeAttachViewOptions): Promise<NativeActiveViewState> {
    return attachView(this.ctx, opts)
  }

  setBounds(bounds: NativeViewBounds): Promise<NativeActiveViewState | null> {
    return setBounds(this.ctx, bounds)
  }

  reapplyBoundsForZoom(): void {
    reapplyBoundsForZoom(this.ctx)
  }

  detachView(key?: string): Promise<{ detached: boolean; key?: string }> {
    return detachView(this.ctx, key)
  }

  navigateView(key: string, url: string): Promise<{ key: string; url: string }> {
    return navigateView(this.ctx, key, url)
  }

  getActiveViewState(): NativeActiveViewState | null {
    return this.activeView ? { ...this.activeView } : null
  }

  openAuthWindow(
    providerId: string,
    url?: string,
  ): Promise<{ opened: boolean; providerId: string; url: string; auth?: NativeAuthStatus }> {
    return openAuthWindow(this.ctx, providerId, url)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.attachSeq += 1
    this.lastRawBounds = null

    const win = this.getMainWindow()
    this.pendingViews.clear()
    for (const entry of this.views.values()) {
      entry.taps.clear()
      closeAllWebSocketsOnView(entry, 1000, 'Host disposed')
      clearViewNetworkTracking(entry)
      if (entry.attached && win && !win.isDestroyed()) {
        try {
          win.contentView.removeChildView(entry.view)
        } catch {
          // Ignore teardown errors.
        }
      }
      entry.attached = false

      const wc = entry.view.webContents
      if (!wc.isDestroyed()) {
        detachDebuggerSync(entry)
        try {
          wc.close({ waitForBeforeUnload: false })
        } catch {
          // Ignore close errors during quit.
        }
      }
    }
    this.views.clear()
    this.activeView = null

    for (const authWin of this.authWindows.values()) {
      if (!authWin.isDestroyed()) {
        try {
          authWin.destroy()
        } catch {
          // Ignore destroy errors.
        }
      }
    }
    this.authWindows.clear()

    for (const popup of this.openPopups) {
      if (!popup.isDestroyed()) {
        try {
          popup.destroy()
        } catch {
          // Ignore destroy errors.
        }
      }
    }
    this.openPopups.clear()
  }
}
