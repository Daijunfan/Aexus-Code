import { app, Menu, nativeImage, powerSaveBlocker, Tray } from 'electron'
import { isUsingIsolatedTestAppHome, syncBackgroundLaunchAgent } from '../background-agent'
import { getSchedulerStatusSummary } from '../scheduler/service'
import { getPreferences, readStoreReadOnly } from '../store'

export type ElectronTrayManagerOptions = {
  headless: boolean
  hidden: boolean
  remoteWebUrl?: string
  isBackgrounded: () => boolean
  restoreFromBackground: (openSchedules: boolean) => void
  quitCompletely: () => void
}

function createRetinaTrayIcon(): Electron.NativeImage {
  // 36x36 @2x Retina monochrome template icon (ring + center core) that adapts to macOS light/dark menu bars.
  const size = 36
  const buf = Buffer.alloc(size * size * 4, 0)
  const cx = (size - 1) / 2
  const cy = (size - 1) / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - cx
      const dy = y - cy
      const r = Math.hypot(dx, dy)
      // Outer ring (r in 10.5..14.0) + inner core dot (r <= 4.4)
      const ringAlpha = Math.max(0, Math.min(1, 1.8 - Math.abs(r - 12.2)))
      const dotAlpha = Math.max(0, Math.min(1, 4.8 - r))
      const alpha = Math.round(Math.max(ringAlpha, dotAlpha) * 255)
      const offset = (y * size + x) * 4
      buf[offset] = 0
      buf[offset + 1] = 0
      buf[offset + 2] = 0
      buf[offset + 3] = alpha
    }
  }
  const img = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 })
  if (process.platform === 'darwin') img.setTemplateImage(true)
  return img
}

function formatTrayClock(iso: string, zh: boolean): string {
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return ''
  const clock = dt.toLocaleTimeString(zh ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const now = new Date()
  if (dt.toDateString() === now.toDateString()) return zh ? `今天 ${clock}` : `Today ${clock}`
  const tomorrow = new Date(now.getTime() + 86400000)
  if (dt.toDateString() === tomorrow.toDateString()) return zh ? `明天 ${clock}` : `Tomorrow ${clock}`
  return `${dt.getMonth() + 1}/${dt.getDate()} ${clock}`
}

export function createElectronTrayManager(options: ElectronTrayManagerOptions) {
  let backgroundTray: Tray | undefined
  let backgroundTrayRefreshTimer: ReturnType<typeof setInterval> | undefined
  let backgroundWindowBounds: Electron.Rectangle | undefined
  let lastSyncedKeepBg: boolean | undefined
  let appSuspensionBlockerId: number | undefined

  function buildTrayContextMenu(): Menu {
    const prefs = readStoreReadOnly().preferences ?? getPreferences()
    const zh = prefs.language === 'zh-CN'
    const summary = getSchedulerStatusSummary()
    const backgrounded = options.isBackgrounded()
    const statusLine = backgrounded
      ? zh
        ? 'Aexus Bot · 后台静默运行中'
        : 'Aexus Bot · Running in background'
      : zh
        ? 'Aexus Bot · 退出后保留后台任务已开启'
        : 'Aexus Bot · Background guard enabled'
    const schedLine =
      summary.runningCount > 0
        ? zh
          ? `正在执行 ${summary.runningCount} 个定时任务 · 共 ${summary.activeCount} 个已启用`
          : `Running ${summary.runningCount} scheduled · ${summary.activeCount} active`
        : summary.activeCount > 0 && summary.nextJob
          ? zh
            ? `${summary.activeCount} 个定时任务已启用 · 下一次 ${formatTrayClock(summary.nextJob.nextAt, true)}`
            : `${summary.activeCount} schedules active · Next ${formatTrayClock(summary.nextJob.nextAt, false)}`
          : summary.activeCount > 0
            ? zh
              ? `${summary.activeCount} 个定时任务已启用`
              : `${summary.activeCount} schedules active`
            : zh
              ? '暂无启用中的定时任务'
              : 'No active schedules'
    return Menu.buildFromTemplate([
      { label: statusLine, enabled: false },
      { label: schedLine, enabled: false },
      { type: 'separator' },
      {
        label: zh ? '打开 Aexus Bot' : 'Open Aexus Bot',
        click: () => options.restoreFromBackground(false),
      },
      {
        label: zh ? '管理定时任务…' : 'Manage Schedules…',
        click: () => options.restoreFromBackground(true),
      },
      { type: 'separator' },
      {
        label: zh ? '彻底退出（停止后台任务）' : 'Quit Completely (Stop Background Tasks)',
        click: () => options.quitCompletely(),
      },
    ])
  }

  function disposeBackgroundTray(): void {
    if (backgroundTrayRefreshTimer) {
      clearInterval(backgroundTrayRefreshTimer)
      backgroundTrayRefreshTimer = undefined
    }
    if (backgroundTray) {
      try {
        backgroundTray.destroy()
      } catch {}
      backgroundTray = undefined
    }
  }

  function syncBackgroundTray(): void {
    if (options.headless || options.hidden || isUsingIsolatedTestAppHome() || options.remoteWebUrl) {
      disposeBackgroundTray()
      return
    }
    const prefs = readStoreReadOnly().preferences ?? getPreferences()
    const backgrounded = options.isBackgrounded()
    const shouldShow = Boolean(prefs.keepBackgroundTasksRunning || backgrounded)
    if (!shouldShow) {
      disposeBackgroundTray()
      return
    }
    try {
      if (!backgroundTray) {
        backgroundTray = new Tray(createRetinaTrayIcon())
        backgroundTray.on('double-click', () => options.restoreFromBackground(false))
      }
      if (!backgroundTrayRefreshTimer) {
        // Keep "Today / Tomorrow HH:mm" countdown fresh across midnight and schedule ticks.
        backgroundTrayRefreshTimer = setInterval(() => {
          if (backgroundTray) syncBackgroundTray()
        }, 60_000)
        backgroundTrayRefreshTimer.unref?.()
      }
      const zh = prefs.language === 'zh-CN'
      backgroundTray.setToolTip(
        backgrounded
          ? zh
            ? 'Aexus Bot（后台运行定时任务中）'
            : 'Aexus Bot (Running background schedules)'
          : zh
            ? 'Aexus Bot（退出后保留后台任务）'
            : 'Aexus Bot (Background tasks enabled)',
      )
      backgroundTray.setContextMenu(buildTrayContextMenu())
    } catch (error) {
      console.error('[Tray]', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Native application menu handles Cmd/Ctrl+Q quit, standard Edit commands, and
   * omits Chromium View zoomIn/zoomOut/resetZoom accelerators so renderer canvas
   * and Core pageZoom receive Cmd/Ctrl + +/-/0 directly with ZERO `before-input-event`
   * synchronous IPC round-trips on normal typing keystrokes.
   */
  function installApplicationMenu(): void {
    const isMac = process.platform === 'darwin'
    const prefs = (() => {
      try {
        return readStoreReadOnly().preferences ?? getPreferences()
      } catch {
        return getPreferences()
      }
    })()
    const zh = prefs.language === 'zh-CN'
    const keepBg = Boolean(prefs.keepBackgroundTasksRunning)
    const template: Electron.MenuItemConstructorOptions[] = [
      ...(isMac
        ? [
            {
              label: app.name,
              submenu: [
                { role: 'about' as const },
                { type: 'separator' as const },
                { role: 'services' as const },
                { type: 'separator' as const },
                { role: 'hide' as const },
                { role: 'hideOthers' as const },
                { role: 'unhide' as const },
                { type: 'separator' as const },
                {
                  label: keepBg
                    ? zh
                      ? '退出界面（后台继续运行任务）'
                      : `Quit ${app.name} (Keep Background Tasks)`
                    : `Quit ${app.name}`,
                  accelerator: 'CommandOrControl+Q',
                  click: () => app.quit(),
                },
                ...(keepBg
                  ? [
                      {
                        label: zh ? '彻底退出（停止后台任务）' : 'Quit Completely (Stop Background Tasks)',
                        accelerator: 'Alt+CommandOrControl+Q',
                        click: () => options.quitCompletely(),
                      },
                    ]
                  : []),
              ],
            },
          ]
        : [
            {
              label: 'File',
              submenu: [
                {
                  label: keepBg ? (zh ? '退出界面（后台继续运行任务）' : 'Close to Background') : 'Quit',
                  accelerator: 'CommandOrControl+Q',
                  click: () => app.quit(),
                },
                ...(keepBg
                  ? [
                      {
                        label: zh ? '彻底退出（停止后台任务）' : 'Quit Completely (Stop Background Tasks)',
                        accelerator: 'Alt+CommandOrControl+Q',
                        click: () => options.quitCompletely(),
                      },
                    ]
                  : []),
              ],
            },
          ]),
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          ...(isMac
            ? [{ role: 'pasteAndMatchStyle' as const }, { role: 'selectAll' as const }]
            : [{ role: 'selectAll' as const }]),
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      {
        label: 'Window',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          { role: 'close' },
          ...(isMac ? [{ type: 'separator' as const }, { role: 'front' as const }] : []),
        ],
      },
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  }

  function syncBackgroundPersistence(force = false): void {
    const keepBg = Boolean((readStoreReadOnly().preferences ?? getPreferences()).keepBackgroundTasksRunning)
    if (force || lastSyncedKeepBg !== keepBg) {
      lastSyncedKeepBg = keepBg
      syncBackgroundLaunchAgent(keepBg)
      if (!options.headless) installApplicationMenu()
    }
    syncBackgroundTray()
  }

  function acquireAppSuspensionBlocker(): void {
    if (appSuspensionBlockerId !== undefined && powerSaveBlocker.isStarted(appSuspensionBlockerId)) return
    try {
      // Prevents macOS App Nap from freezing background scheduler timers while the Mac is awake;
      // still allows normal display sleep and system idle/lid sleep.
      appSuspensionBlockerId = powerSaveBlocker.start('prevent-app-suspension')
    } catch {
      appSuspensionBlockerId = undefined
    }
  }

  function releaseAppSuspensionBlocker(): void {
    if (appSuspensionBlockerId !== undefined && powerSaveBlocker.isStarted(appSuspensionBlockerId)) {
      try {
        powerSaveBlocker.stop(appSuspensionBlockerId)
      } catch {}
    }
    appSuspensionBlockerId = undefined
  }

  function saveBackgroundWindowBounds(bounds: Electron.Rectangle): void {
    backgroundWindowBounds = bounds
  }

  function consumeBackgroundWindowBounds(): Electron.Rectangle | undefined {
    const next = backgroundWindowBounds
    backgroundWindowBounds = undefined
    return next
  }

  return {
    installApplicationMenu,
    syncBackgroundTray,
    syncBackgroundPersistence,
    disposeBackgroundTray,
    acquireAppSuspensionBlocker,
    releaseAppSuspensionBlocker,
    saveBackgroundWindowBounds,
    consumeBackgroundWindowBounds,
  }
}
