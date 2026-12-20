import { join } from 'node:path'
import { type BrowserWindow, shell } from 'electron'
import { ElectronNativeWebHost } from '../bot-bridge/electron-host'
import { setNativeWebHost } from '../bot-bridge/native-host'
import { setExternalOpener } from '../external'
import { offscreenRenderPool } from '../offscreen-render-pool'
import { attachPluginDesktop } from '../plugins/desktop'
import { closePluginWindows } from '../plugins/windows'
import { startRuntimeAsync, wakeRuntime, type StopRuntime } from '../runtime'
import { askRenderer, rendererReady, resetUiBridge, setPrimaryWindow } from '../ui'
import { setVisualHtmlRenderer } from '../visual-capture'
import { computeStoreChangedFlags, registerAgentsMediaProtocol, registerDesktopIpc } from './ipc'
import { renderVisualHtmlToPng } from './visual-render'

export type EmbeddedBotHostOptions = {
  getWindow: () => BrowserWindow | undefined
  isHiddenMode?: () => boolean
  preloadPath?: string
  pluginPreloadPath?: string
  rendererHtmlPath?: string
  electronRendererUrl?: string
  remoteWebUrl?: string
  ipcChannelPrefix?: string
  isTrustedSender?: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean
  isAllowedMediaInitiator?: (origin: string | undefined) => boolean
  onEvent?: (channel: string, payload: unknown) => void
}

export type EmbeddedBotHost = {
  start(): Promise<void>
  attachWindow(win: BrowserWindow | undefined): void
  detachNativeViews(): Promise<void>
  flush(timeoutMs?: number): Promise<void>
  wake(): void
  reapplyNativeViewBounds(): void
  stop(saved?: () => void): Promise<void>
}

export function createEmbeddedBotHost(options: EmbeddedBotHostOptions): EmbeddedBotHost {
  let attachedOverride: BrowserWindow | undefined
  let hasWindowOverride = false
  const resolveWindow = (): BrowserWindow | undefined =>
    hasWindowOverride ? attachedOverride : options.getWindow()

  const prefix = options.ipcChannelPrefix ?? ''
  const eventChannel = `${prefix}api:event`
  const uiRequestChannel = `${prefix}ui:request`

  let desktopIpc: ReturnType<typeof registerDesktopIpc> | undefined
  let mediaProtocol: ReturnType<typeof registerAgentsMediaProtocol> | undefined
  let nativeWebHost: ElectronNativeWebHost | undefined
  let pluginDesktop: ReturnType<typeof attachPluginDesktop> | undefined
  let stopRuntimeFn: StopRuntime | undefined
  let startupPromise: Promise<void> | undefined
  let stopPromise: Promise<void> | undefined
  let started = false
  let stopping = false

  const cleanupResources = (disposePool: boolean): void => {
    nativeWebHost?.dispose()
    setNativeWebHost(null)
    nativeWebHost = undefined
    setVisualHtmlRenderer(null)
    if (disposePool) {
      offscreenRenderPool.dispose()
    }
    pluginDesktop?.dispose()
    pluginDesktop = undefined
    mediaProtocol?.dispose()
    mediaProtocol = undefined
    desktopIpc?.dispose()
    desktopIpc = undefined
    setExternalOpener(undefined as unknown as (url: string) => Promise<void>)
    resetUiBridge()
    attachedOverride = undefined
    hasWindowOverride = false
  }

  return {
    async start(): Promise<void> {
      if (stopPromise) {
        await stopPromise.catch(() => {})
      }
      if (started && !stopping) return
      if (startupPromise) return startupPromise

      stopping = false
      const pending = (async () => {
        setPrimaryWindow(resolveWindow)
        setExternalOpener(async (url) => {
          if (options.isHiddenMode?.()) return
          await shell.openExternal(url)
        })
        offscreenRenderPool.reopen()
        setVisualHtmlRenderer(renderVisualHtmlToPng)

        desktopIpc = registerDesktopIpc({
          getMainWindow: resolveWindow,
          rendererHtmlPath: options.rendererHtmlPath ?? join(__dirname, '../renderer/index.html'),
          remoteWebUrl: options.remoteWebUrl,
          electronRendererUrl: options.electronRendererUrl,
          isTrustedSender: options.isTrustedSender,
          ipcChannelPrefix: prefix,
        })

        mediaProtocol = registerAgentsMediaProtocol({
          getMainWindow: resolveWindow,
          electronRendererUrl: options.electronRendererUrl,
          isAllowedInitiator: options.isAllowedMediaInitiator,
        })

        nativeWebHost = new ElectronNativeWebHost({
          getMainWindow: resolveWindow,
          isHiddenMode: () => Boolean(options.isHiddenMode?.()),
          getPreloadPath: options.preloadPath ? () => options.preloadPath : undefined,
        })
        setNativeWebHost(nativeWebHost)

        if (options.pluginPreloadPath) {
          pluginDesktop = attachPluginDesktop(
            resolveWindow,
            () => Boolean(options.isHiddenMode?.()),
            options.pluginPreloadPath,
          )
        }

        try {
          const stopFn = await startRuntimeAsync((channel, payload) => {
            const { isStoreChanged } = computeStoreChangedFlags(channel, payload)
            const ipcPayload = isStoreChanged
              ? {
                  revision: payload?.revision,
                  changes: payload?.changes,
                  ...(payload?.resync ? { resync: true } : {}),
                }
              : channel === 'session:message' ||
                  channel === 'session:codex' ||
                  channel === 'session:agent' ||
                  channel === 'session:context-event'
                ? { sessionId: payload?.sessionId, cardId: payload?.cardId }
                : payload
            const win = resolveWindow()
            if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
              win.webContents.send(eventChannel, { channel, payload: ipcPayload })
            }
            options.onEvent?.(channel, ipcPayload)
          })

          if (stopping) {
            await stopFn()
            return
          }
          stopRuntimeFn = stopFn
          started = true
        } catch (error) {
          cleanupResources(false)
          throw error
        }
      })()

      startupPromise = pending
      try {
        await pending
      } finally {
        if (startupPromise === pending) {
          startupPromise = undefined
        }
      }
    },

    attachWindow(win: BrowserWindow | undefined): void {
      const previous = resolveWindow()
      hasWindowOverride = true
      attachedOverride = win
      if (!win || (previous && previous !== win)) {
        void nativeWebHost?.detachView().catch(() => {})
      }
    },

    async detachNativeViews(): Promise<void> {
      await nativeWebHost?.detachView()
    },

    async flush(timeoutMs = 12000): Promise<void> {
      const win = resolveWindow()
      if (
        win &&
        !win.isDestroyed() &&
        !win.webContents.isDestroyed() &&
        !win.webContents.isCrashed() &&
        rendererReady(win.webContents)
      ) {
        await askRenderer('flush', {}, timeoutMs, uiRequestChannel)
      }
    },

    wake(): void {
      wakeRuntime()
    },

    reapplyNativeViewBounds(): void {
      nativeWebHost?.reapplyBoundsForZoom()
    },

    async stop(saved?: () => void): Promise<void> {
      if (stopPromise) {
        await stopPromise
        saved?.()
        return
      }
      if (!started && !startupPromise) {
        saved?.()
        return
      }

      stopping = true
      const runStop = (async () => {
        if (startupPromise) {
          await startupPromise.catch(() => {})
        }
        await closePluginWindows().catch(() => {})
        pluginDesktop?.dispose()
        pluginDesktop = undefined
        try {
          if (stopRuntimeFn) {
            const currentStop = stopRuntimeFn
            stopRuntimeFn = undefined
            await currentStop(saved)
          } else {
            saved?.()
          }
        } finally {
          cleanupResources(true)
          started = false
          stopping = false
        }
      })()

      stopPromise = runStop
      try {
        await runStop
      } finally {
        if (stopPromise === runStop) {
          stopPromise = undefined
        }
      }
    },
  }
}
