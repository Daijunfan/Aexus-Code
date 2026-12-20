import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, powerMonitor, protocol, shell } from 'electron'
import { presentationForView } from '../shared/preferences'
import { ElectronNativeWebHost } from './bot-bridge/electron-host'
import { setNativeWebHost } from './bot-bridge/native-host'
import { activeWindow, computeStoreChangedFlags, isAllowedMainWindowNavigation, registerAgentsMediaProtocol, registerDesktopIpc } from './electron/ipc'
import { createElectronTrayManager } from './electron/tray'
import { renderVisualHtmlToPng } from './electron/visual-render'
import { setExternalOpener } from './external'
import { closeMediaClient } from './media'
import { offscreenRenderPool } from './offscreen-render-pool'
import { attachPluginDesktop } from './plugins/desktop'
import { closePluginWindows } from './plugins/windows'
import { getView, setView } from './presentation'
import { startRuntimeAsync, wakeRuntime, type StopRuntime } from './runtime'
import { getPreferences, readStoreReadOnly } from './store'
import { askRenderer, rendererReady, setPrimaryWindow, setRendererReady } from './ui'
import { setVisualHtmlRenderer } from './visual-capture'

protocol.registerSchemesAsPrivileged([{ scheme: 'agents-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }])

const REMOTE_WEB_URL = process.env.AEXUS_BOT_WEB_URL
if (REMOTE_WEB_URL) {
  const url = new URL(REMOTE_WEB_URL)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw Error('Remote desktop requires an HTTPS server origin (loopback HTTP is allowed)')
  }
}

const HEADLESS = process.env.AEXUS_BOT_HEADLESS === '1'
const OFFSCREEN = process.env.AEXUS_BOT_OFFSCREEN === '1'
const HIDDEN = OFFSCREEN || process.env.AEXUS_BOT_HIDDEN === '1'
const BACKGROUND_START = process.env.AEXUS_BOT_BACKGROUND_START === '1'

if ((HEADLESS || HIDDEN) && process.platform === 'darwin') app.setActivationPolicy('prohibited')
// Keep the existing Electron profile when the product display name changes.
app.setPath('userData', process.env.AEXUS_BOT_HOME ? join(process.env.AEXUS_BOT_HOME, 'electron') : join(app.getPath('appData'), 'Aexus'))
if (!HEADLESS && !HIDDEN) {
  const gotSingleInstanceLock = app.requestSingleInstanceLock({ backgroundStart: BACKGROUND_START })
  if (!gotSingleInstanceLock) app.exit(0)
}

const RENDERER_HTML_PATH = join(__dirname, '../renderer/index.html')
const LOCAL_RENDERER_FILE_URL = pathToFileURL(RENDERER_HTML_PATH).href

let mainWindow: BrowserWindow | undefined
let pluginDesktop: ReturnType<typeof attachPluginDesktop> | undefined
let mediaProtocol: ReturnType<typeof registerAgentsMediaProtocol> | undefined
let nativeWebHost: ElectronNativeWebHost | undefined
let postWakeRetryTimer: ReturnType<typeof setTimeout> | undefined
let quitting = false, preparingQuit = false, backgrounded = false, stoppingHost = false
let suppressInitialShow = BACKGROUND_START

function quitCompletely(): void {
  stoppingHost = true
  app.quit()
}

function restoreFromBackground(openSchedules = false): void {
  if (HEADLESS || quitting || preparingQuit || (HIDDEN && !backgrounded)) return
  suppressInitialShow = false
  if (backgrounded) {
    backgrounded = false
    if (process.platform === 'darwin' && !HIDDEN) app.setActivationPolicy('regular')
  }
  if (openSchedules) {
    try { setView({ kind: 'settings', settings: 'schedules' }) } catch {}
  }
  let created = false
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    created = true
  }
  if (!HIDDEN) {
    if (process.platform === 'darwin') app.show()
    if (!created) {
      mainWindow?.show()
      mainWindow?.focus()
    }
  }
  trayManager.syncBackgroundTray()
}

const trayManager = createElectronTrayManager({
  headless: HEADLESS,
  hidden: HIDDEN,
  remoteWebUrl: REMOTE_WEB_URL,
  isBackgrounded: () => backgrounded,
  restoreFromBackground,
  quitCompletely,
})

function resolveWindowBackgroundColor(): string {
  try {
    const prefs = readStoreReadOnly().preferences ?? getPreferences()
    const viewKind = presentationForView(getView())
    const theme = prefs.viewAppearance?.[viewKind]?.theme ?? prefs.theme ?? 'white'
    if (theme === 'black') return '#08090b'
    if (theme === 'space') return '#202126'
    if (theme === 'midnight') return '#121c2d'
    if (theme === 'sage') return '#192426'
    if (theme === 'light') return '#f0f2f5'
    return '#ffffff'
  } catch {
    return '#ffffff'
  }
}

app.on('web-contents-created', (_event, contents) => {
  contents.on('will-prevent-unload', (event) => { if (quitting) event.preventDefault() })
})
setPrimaryWindow(() => mainWindow)

const desktopIpc = registerDesktopIpc({
  getMainWindow: () => mainWindow,
  rendererHtmlPath: RENDERER_HTML_PATH,
  remoteWebUrl: REMOTE_WEB_URL,
  electronRendererUrl: process.env.ELECTRON_RENDERER_URL,
})

let lastAppliedWindowBg = ''

function createWindow(): void {
  const initialBg = REMOTE_WEB_URL ? '#ffffff' : resolveWindowBackgroundColor()
  lastAppliedWindowBg = initialBg
  const savedBounds = trayManager.consumeBackgroundWindowBounds()
  const win = new BrowserWindow({
    width: Number(process.env.AEXUS_BOT_WIDTH) || 1168,
    height: Number(process.env.AEXUS_BOT_HEIGHT) || 1096,
    ...savedBounds,
    minWidth: 720,
    minHeight: 600,
    show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 20 },
    backgroundColor: initialBg,
    webPreferences: {
      preload: join(__dirname, REMOTE_WEB_URL ? '../preload/web.js' : '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      offscreen: OFFSCREEN,
      v8CacheOptions: 'code',
      backgroundThrottling: !(HIDDEN || OFFSCREEN),
    },
  })
  mainWindow = win
  let revealed = false
  const revealWhenReady = () => {
    if (revealed || HIDDEN || suppressInitialShow || preparingQuit || quitting || win.isDestroyed()) return
    revealed = true
    if (process.platform === 'darwin') app.show()
    win.show()
    win.focus()
  }
  if (!HIDDEN && !suppressInitialShow) {
    win.once('ready-to-show', revealWhenReady)
    const fallbackReveal = setTimeout(revealWhenReady, 1500)
    fallbackReveal.unref?.()
    win.once('closed', () => clearTimeout(fallbackReveal))
  }
  const visibility = () => {
    if (!win.isDestroyed()) {
      win.webContents.send('api:event', {
        channel: 'desktop:visibility',
        payload: { active: activeWindow(win), visible: win.isVisible() && !win.isMinimized() },
      })
    }
  }
  win.on('show', visibility).on('hide', () => { visibility(); void nativeWebHost?.detachView() }).on('focus', visibility).on('blur', visibility).on('minimize', visibility).on('restore', visibility)
  win.webContents.on('focus', visibility).on('blur', visibility)
  const mediaClient = 'desktop-media-' + win.webContents.id
  win.webContents.on('destroyed', () => closeMediaClient(mediaClient))
  win.on('closed', () => { void nativeWebHost?.detachView(); mainWindow = undefined })
  // Page zoom is a persisted Core preference, separate from canvas navigation.
  const resolvePageZoom = (raw: unknown): number =>
    typeof raw === 'number' && Number.isFinite(raw) ? Math.min(1.5, Math.max(0.75, raw)) : 1
  win.webContents.on('did-finish-load', () => {
    revealWhenReady()
    visibility()
    win.webContents.setZoomFactor(REMOTE_WEB_URL ? 1 : resolvePageZoom(getPreferences().pageZoom))
    void win.webContents.setVisualZoomLevelLimits(1, 1)
  })
  win.webContents.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) setRendererReady(win.webContents, false) })
  win.webContents.on('render-process-gone', () => setRendererReady(win.webContents, false))
  win.webContents.setWindowOpenHandler(({ url }) => { if (REMOTE_WEB_URL && /^https?:\/\//.test(url)) void shell.openExternal(url); return { action: 'deny' } })
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedMainWindowNavigation(url, { remoteWebUrl: REMOTE_WEB_URL, electronRendererUrl: process.env.ELECTRON_RENDERER_URL, localRendererFileUrl: LOCAL_RENDERER_FILE_URL })) {
      event.preventDefault()
    }
  })
  let closing = false
  win.on('close', (event) => {
    if (preparingQuit && !quitting) { event.preventDefault(); return }
    if (quitting || closing || !rendererReady(win.webContents)) return
    event.preventDefault()
    void askRenderer('flush', {}, 12000).then(() => { closing = true; win.close() }).catch((error) => console.error('Workspace save:', error.message))
  })
  if (REMOTE_WEB_URL) void win.loadURL(REMOTE_WEB_URL)
  else if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(RENDERER_HTML_PATH)
}

let stop: StopRuntime | undefined
let runtimeStartupPromise: Promise<void> | undefined

app.whenReady().then(async () => {
  if (stoppingHost || preparingQuit || quitting) return
  if (HEADLESS || HIDDEN) void app.dock?.hide()
  else setExternalOpener((url) => shell.openExternal(url))
  if (!HEADLESS) trayManager.installApplicationMenu()
  if (REMOTE_WEB_URL) {
    if (HEADLESS) throw Error('Remote Web desktop cannot be headless; use agents serve on the server')
    createWindow()
    return
  }
  mediaProtocol = registerAgentsMediaProtocol({ getMainWindow: () => mainWindow, electronRendererUrl: process.env.ELECTRON_RENDERER_URL })
  setVisualHtmlRenderer(renderVisualHtmlToPng)
  nativeWebHost = new ElectronNativeWebHost({
    getMainWindow: () => mainWindow,
    isHiddenMode: () => HEADLESS || HIDDEN || (BACKGROUND_START && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible())) || backgrounded || preparingQuit || quitting,
    getPreloadPath: () => join(__dirname, '../preload/native-webview.js'),
  })
  setNativeWebHost(nativeWebHost)
  const pendingStartup = (async () => {
    const stopFn = await startRuntimeAsync((channel, payload) => {
      const { isStoreChanged, prefsChanged, appearanceChanged } = computeStoreChangedFlags(channel, payload)
      if (isStoreChanged) {
        if (prefsChanged) trayManager.syncBackgroundPersistence(false)
      } else if (channel === 'schedule:changed' || channel === 'schedule:run') {
        trayManager.syncBackgroundTray()
      }
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        if (channel === 'view:changed' || (isStoreChanged && appearanceChanged)) {
          const nextBg = resolveWindowBackgroundColor()
          if (nextBg !== lastAppliedWindowBg) { lastAppliedWindowBg = nextBg; mainWindow.setBackgroundColor(nextBg) }
        }
        if (isStoreChanged && prefsChanged) {
          const rawZoom = (readStoreReadOnly().preferences ?? getPreferences()).pageZoom
          const zoom = typeof rawZoom === 'number' && Number.isFinite(rawZoom) ? Math.min(1.5, Math.max(0.75, rawZoom)) : 1
          if (Math.abs(mainWindow.webContents.getZoomFactor() - zoom) > 0.001) {
            mainWindow.webContents.setZoomFactor(zoom)
            nativeWebHost?.reapplyBoundsForZoom()
          }
        }
        const ipcPayload = isStoreChanged
          ? { revision: payload?.revision, changes: payload?.changes, ...(payload?.resync ? { resync: true } : {}) }
          : channel === 'session:message' || channel === 'session:codex' || channel === 'session:agent' || channel === 'session:context-event'
            ? { sessionId: payload?.sessionId, cardId: payload?.cardId }
            : payload
        mainWindow.webContents.send('api:event', { channel, payload: ipcPayload })
      }
    })
    if (stoppingHost || preparingQuit || quitting) {
      await stopFn()
      return
    }
    stop = stopFn
  })()
  runtimeStartupPromise = pendingStartup
  try {
    await pendingStartup
  } finally {
    if (runtimeStartupPromise === pendingStartup) runtimeStartupPromise = undefined
  }
  if (!stop || stoppingHost || preparingQuit || quitting) return
  trayManager.syncBackgroundPersistence(true)
  trayManager.acquireAppSuspensionBlocker()
  const onSystemWake = () => {
    trayManager.acquireAppSuspensionBlocker()
    wakeRuntime()
    trayManager.syncBackgroundTray()
    // macOS Wi-Fi & SSH interfaces often finish reconnecting 3–8s after lid open; follow up once cleanly.
    if (postWakeRetryTimer) clearTimeout(postWakeRetryTimer)
    postWakeRetryTimer = setTimeout(() => {
      postWakeRetryTimer = undefined
      if (!quitting && !stoppingHost) {
        trayManager.acquireAppSuspensionBlocker()
        wakeRuntime()
        trayManager.syncBackgroundTray()
      }
    }, 8000)
    postWakeRetryTimer.unref?.()
  }
  powerMonitor.on('resume', onSystemWake)
  powerMonitor.on('unlock-screen', onSystemWake)
  powerMonitor.on('shutdown', () => { stoppingHost = true })
  if (!HEADLESS) {
    pluginDesktop = attachPluginDesktop(() => mainWindow, () => HIDDEN || backgrounded || preparingQuit, join(__dirname, '../preload/plugin.js'))
    createWindow()
  }
  app.on('second-instance', (_event, _argv, _cwd, additionalData) => {
    const bg = Boolean((additionalData as { backgroundStart?: boolean } | undefined)?.backgroundStart)
    if (!bg) restoreFromBackground(false)
  })
  app.on('activate', () => restoreFromBackground(false))
}).catch((error) => {
  console.error('App startup failed:', error)
  stoppingHost = true
  process.exitCode = 1
  app.quit()
})

app.on('window-all-closed', () => {
  if (HEADLESS || preparingQuit || backgrounded || process.platform === 'darwin') return
  if (getPreferences().keepBackgroundTasksRunning && (!HIDDEN || process.env.AEXUS_BOT_ALLOW_HIDDEN_BACKGROUND_QUIT === '1')) return
  app.quit()
})

app.on('before-quit', (event) => {
  if (quitting) return
  event.preventDefault()
  if (preparingQuit) return
  preparingQuit = true
  // Only block keystrokes during active shutdown transaction; zero `before-input-event` listeners during normal typing!
  const quitInputEvent = 'before-input-event' as const
  const quitKeyBlocker = (inputEvent: Electron.Event, input: Electron.Input) => {
    if (preparingQuit && input.type === 'keyDown') inputEvent.preventDefault()
  }
  const guardedContents = new Set<Electron.WebContents>()
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      if (window.webContents.getBackgroundThrottling()) window.webContents.setBackgroundThrottling(false)
      if (!window.webContents.isDestroyed()) {
        window.webContents.on(quitInputEvent, quitKeyBlocker)
        guardedContents.add(window.webContents)
      }
    }
  }
  const visible = BrowserWindow.getAllWindows().filter((window) => window.isVisible())
  const saved = () => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.hide()
    if (process.platform === 'darwin') app.dock?.hide()
  }
  const feedback = (phase: 'saving' | 'backgrounding' | 'stopping' | 'blocked', message?: string) => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send('desktop:quit-state', { phase, message })
  }
  void (async () => {
    const alreadySilentBackground = backgrounded || (suppressInitialShow && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()))
    const allowBackgroundQuit = Boolean(
      stop && !HEADLESS && (!HIDDEN || process.env.AEXUS_BOT_ALLOW_HIDDEN_BACKGROUND_QUIT === '1') && !stoppingHost && !alreadySilentBackground && getPreferences().keepBackgroundTasksRunning,
    )
    feedback(allowBackgroundQuit ? 'backgrounding' : 'saving')
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() && !mainWindow.webContents.isCrashed() && rendererReady(mainWindow.webContents)) {
      if (allowBackgroundQuit) await askRenderer('flush', {}, 4000).catch(() => {})
      else await askRenderer('flush', {}, 12000)
    }
    if (allowBackgroundQuit && !stoppingHost) {
      await closePluginWindows().catch(() => {})
      if (!stoppingHost) {
        backgrounded = true
        suppressInitialShow = true
        trayManager.acquireAppSuspensionBlocker()
        await nativeWebHost?.detachView().catch(() => {})
        for (const contents of guardedContents) if (!contents.isDestroyed()) contents.removeListener(quitInputEvent, quitKeyBlocker)
        guardedContents.clear()
        if (mainWindow && !mainWindow.isDestroyed()) {
          trayManager.saveBackgroundWindowBounds(mainWindow.getNormalBounds())
          mainWindow.destroy()
        }
        if (process.platform === 'darwin' && !HIDDEN) app.setActivationPolicy('accessory')
        trayManager.syncBackgroundPersistence(true)
        preparingQuit = false
        return
      }
    }
    if (postWakeRetryTimer) { clearTimeout(postWakeRetryTimer); postWakeRetryTimer = undefined }
    feedback('stopping')
    trayManager.disposeBackgroundTray()
    if (runtimeStartupPromise) await runtimeStartupPromise.catch(() => {})
    if (stop) {
      const currentStop = stop
      stop = undefined
      await currentStop(saved)
    } else {
      saved()
    }
    nativeWebHost?.dispose()
    setNativeWebHost(null)
    nativeWebHost = undefined
    offscreenRenderPool.dispose()
    mediaProtocol?.dispose()
    mediaProtocol = undefined
    desktopIpc.dispose()
    trayManager.releaseAppSuspensionBlocker()
    pluginDesktop?.dispose()
    quitting = true
    app.quit()
    setTimeout(() => app.exit(0), 500).unref?.()
  })().catch((error) => {
    preparingQuit = false
    for (const contents of guardedContents) if (!contents.isDestroyed()) contents.removeListener(quitInputEvent, quitKeyBlocker)
    guardedContents.clear()
    if (process.platform === 'darwin' && !HEADLESS && !HIDDEN && !suppressInitialShow) void app.dock?.show()
    for (const window of visible) if (!window.isDestroyed() && !window.isVisible()) window.showInactive()
    feedback('blocked', error.message)
    console.error('Could not quit:', error.message)
  })
})

process.on('SIGTERM', () => {
  stoppingHost = true
  app.quit()
})
