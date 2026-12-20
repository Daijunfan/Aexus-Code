import { randomUUID } from 'node:crypto'
import { promises as fsPromises } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, type BrowserWindow, dialog, ipcMain, nativeImage, protocol, shell } from 'electron'
import { APP_HOME, type Request, type Response } from '../../shared/protocol'
import { SnapshotEncoder, snapshotCommand } from '../../shared/snapshot-wire'
import { operatorContext, withCaller } from '../authorization'
import { fileEndpoint } from '../domains/shared-helpers'
import { openExternalUrl } from '../external'
import { setFileOpener, setFileRevealer } from '../file-reveal'
import { assertSafeScreenshotPath, writeFileNoFollow } from '../fs/path-guard'
import { mediaAvailable } from '../media'
import { mediaResponse } from '../media-response'
import { createNativeFileDragManager } from '../native-file-drag'
import { getView } from '../presentation'
import { applicationRoot } from '../resources'
import { handleRequest, setUiHandler, setViewGuard } from '../server'
import { askRenderer, rendererReady, resolveUiRequest, setRendererReady, setUiRequestChannel } from '../ui'
import { downloadChunk, downloadInfo } from '../uploads'

const INSTANT_VIEW_KINDS = new Set(['library', 'messages', 'news', 'settings'])

export function activeWindow(win: BrowserWindow | undefined): boolean {
  return (
    !!win &&
    !win.isDestroyed() &&
    win.isVisible() &&
    win.isFocused() &&
    !win.isMinimized() &&
    win.webContents.isFocused()
  )
}

function normalizeUrlPathname(pathname: string): string {
  if (!pathname) return '/'
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.replace(/\/+$/, '') || '/'
  return pathname
}

/**
 * Validates main-window `will-navigate` targets using normalized WHATWG `URL` comparison (`R2-SEC-08`):
 * - In `remoteWebUrl` mode, enforces identical protocol, origin, and normalized root/pathname (rejecting `file://` and arbitrary external origins while tolerating trailing `/` normalization on root URLs).
 * - In local mode, permits `electronRendererUrl` (when configured in dev) or the exact `localRendererFileUrl` (`file://`), rejecting arbitrary `http(s)://` or other `file://` targets.
 */
export function isAllowedMainWindowNavigation(
  targetUrl: string,
  options: {
    remoteWebUrl?: string
    electronRendererUrl?: string
    localRendererFileUrl: string
  },
): boolean {
  if (typeof targetUrl !== 'string' || !targetUrl) return false
  let parsedTarget: URL
  try {
    parsedTarget = new URL(targetUrl)
  } catch {
    return false
  }
  if (parsedTarget.username || parsedTarget.password) return false

  if (options.remoteWebUrl) {
    let expectedRemote: URL
    try {
      expectedRemote = new URL(options.remoteWebUrl)
    } catch {
      return false
    }
    if (parsedTarget.protocol === 'file:' || parsedTarget.protocol !== expectedRemote.protocol) {
      return false
    }
    if (parsedTarget.origin !== expectedRemote.origin) return false
    return normalizeUrlPathname(parsedTarget.pathname) === normalizeUrlPathname(expectedRemote.pathname)
  }

  if (options.electronRendererUrl) {
    let expectedDev: URL
    try {
      expectedDev = new URL(options.electronRendererUrl)
    } catch {
      return false
    }
    if (parsedTarget.protocol !== expectedDev.protocol) return false
    if (parsedTarget.origin !== expectedDev.origin) return false
    return normalizeUrlPathname(parsedTarget.pathname) === normalizeUrlPathname(expectedDev.pathname)
  }

  let expectedFile: URL
  try {
    expectedFile = new URL(options.localRendererFileUrl)
  } catch {
    return false
  }
  if (parsedTarget.protocol !== 'file:' || expectedFile.protocol !== 'file:') return false
  return parsedTarget.origin === expectedFile.origin && parsedTarget.pathname === expectedFile.pathname
}

/**
 * Validates untrusted `ui:response` IPC payloads before resolving pending UI queries (`R2-SEC-08`).
 */
export function dispatchUiResponsePayload(
  payload: unknown,
  resolve: (id: string, data: unknown, error?: string) => void = resolveUiRequest,
): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const record = payload as { id?: unknown; data?: unknown; error?: unknown }
  if (typeof record.id !== 'string' || !record.id) return false
  const errorStr =
    typeof record.error === 'string'
      ? record.error
      : record.error !== undefined && record.error !== null
        ? String(record.error)
        : undefined
  resolve(record.id, record.data, errorStr)
  return true
}

export function computeStoreChangedFlags(
  channel: string,
  payload: any,
): { isStoreChanged: boolean; prefsChanged: boolean; appearanceChanged: boolean } {
  if (channel !== 'store:changed') {
    return { isStoreChanged: false, prefsChanged: false, appearanceChanged: false }
  }
  const changedFields: string[] | undefined = payload?.changes?.fields
  const fullStoreResync = Boolean(payload?.resync || !payload?.changes || !Array.isArray(changedFields))
  const prefsChanged = fullStoreResync || changedFields!.includes('preferences')
  const appearanceChanged = prefsChanged || changedFields!.includes('viewAppearance')
  return { isStoreChanged: true, prefsChanged, appearanceChanged }
}

export type DesktopIpcOptions = {
  getMainWindow: () => BrowserWindow | undefined
  rendererHtmlPath: string
  remoteWebUrl?: string
  electronRendererUrl?: string
  isTrustedSender?: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean
  ipcChannelPrefix?: string
}

export function registerDesktopIpc(options: DesktopIpcOptions): { dispose: () => void } {
  const prefix = options.ipcChannelPrefix ?? ''
  const ch = (name: string) => `${prefix}${name}`
  const uiRequestCh = ch('ui:request')
  setUiRequestChannel(uiRequestCh)

  const localFileUrl = pathToFileURL(options.rendererHtmlPath).href
  const expectedRendererUrl = new URL(options.electronRendererUrl || localFileUrl)
  const expectedRendererOrigin = expectedRendererUrl.origin
  const expectedRendererPathname = expectedRendererUrl.pathname
  const remoteWebOrigin = options.remoteWebUrl ? new URL(options.remoteWebUrl).origin : null

  const trusted = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => {
    if (options.isTrustedSender) {
      return Boolean(options.isTrustedSender(event))
    }
    const contents = options.getMainWindow()?.webContents
    const frame = event.senderFrame
    if (!contents || contents !== event.sender || !frame || frame !== contents.mainFrame) return false
    try {
      const parsed = new URL(frame.url)
      return (
        parsed.origin === expectedRendererOrigin &&
        normalizeUrlPathname(parsed.pathname) === normalizeUrlPathname(expectedRendererPathname)
      )
    } catch {
      return false
    }
  }

  const remoteTrusted = (event: Electron.IpcMainEvent) => {
    const frame = event.senderFrame
    const win = options.getMainWindow()
    if (!remoteWebOrigin || event.sender !== win?.webContents || !frame || frame !== event.sender.mainFrame) {
      return false
    }
    try {
      return new URL(frame.url).origin === remoteWebOrigin
    } catch {
      return false
    }
  }

  const desktopSnapshots = new SnapshotEncoder(randomUUID)
  const snapshotPruneTimer = setInterval(() => desktopSnapshots.prune(), 30000)
  snapshotPruneTimer.unref?.()

  ipcMain.handle(
    ch('api:request'),
    async (
      event,
      request: Request & { snapshot?: { version: number; base?: string } },
    ): Promise<Response> => {
      try {
        if (!trusted(event)) throw new Error('Untrusted IPC sender')
        if (!request || typeof request !== 'object' || typeof request.cmd !== 'string') {
          throw new Error('Malformed IPC request')
        }
        const win = options.getMainWindow()
        // Desktop acknowledgements require the actual native window to be foregrounded.
        const data =
          ['session.acknowledge', 'chat.acknowledge', 'channel.acknowledge', 'direct.acknowledge'].includes(
            request.cmd,
          ) && !activeWindow(win)
            ? { acknowledged: false, reason: 'window-not-active' }
            : await handleRequest(request, {
                ...operatorContext(),
                ...(request.cmd.startsWith('messenger.media-')
                  ? { clientId: 'desktop-media-' + event.sender.id }
                  : {}),
              })
        return {
          ok: true,
          data:
            request.snapshot?.version === 1 && snapshotCommand(request.cmd)
              ? desktopSnapshots.encode(
                  String(event.sender.id),
                  request.cmd,
                  request.args,
                  data,
                  request.snapshot.base,
                )
              : data,
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...((error as { code?: string })?.code ? { code: (error as { code: string }).code } : {}),
        }
      }
    },
  )

  const onRendererReady = (event: Electron.IpcMainEvent) => {
    if (trusted(event) || remoteTrusted(event)) setRendererReady(event.sender, true)
  }
  ipcMain.on(ch('renderer:ready'), onRendererReady)

  const onUiResponse = (event: Electron.IpcMainEvent, a: unknown) => {
    if (trusted(event) || remoteTrusted(event)) {
      dispatchUiResponsePayload(a, resolveUiRequest)
    }
  }
  ipcMain.on(ch('ui:response'), onUiResponse)

  ipcMain.handle(ch('shell:openExternal'), async (event, url: string) => {
    if (!trusted(event)) throw new Error('Untrusted IPC sender')
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('Only web links are supported')
    await openExternalUrl(url)
  })

  const dragCacheUid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user'
  const nativeFileDrag = createNativeFileDragManager({
    cacheRoot: join(app.getPath('temp'), `aexus-bot-drag-${dragCacheUid}`),
    resolveEndpoint: (location) => withCaller(operatorContext(), () => fileEndpoint(location, false)),
    readEndpointBytes: async (endpoint, maxBytes) =>
      withCaller(operatorContext(), async () => {
        const info = await downloadInfo(endpoint)
        if (!Number.isFinite(info.bytes) || info.bytes <= 0 || info.bytes > maxBytes) {
          throw new Error('Image exceeds maximum drag size')
        }
        const chunks: Buffer[] = []
        let offset = 0
        while (offset < info.bytes) {
          const part = await downloadChunk(endpoint, offset, info.modifiedAt)
          const buf = Buffer.from(part.data, 'base64')
          if (!buf.length) break
          chunks.push(buf)
          offset += buf.length
          if (offset > maxBytes) throw new Error('Image exceeds maximum drag size')
        }
        return Buffer.concat(chunks)
      }),
    iconFactory: nativeImage,
  })

  ipcMain.handle(ch('desktop:prepare-image-drag'), async (event, request) => {
    if (!trusted(event)) throw new Error('Untrusted IPC sender')
    return nativeFileDrag.prepare(request)
  })

  const onStartImageDrag = (
    event: Electron.IpcMainEvent,
    request: Parameters<typeof nativeFileDrag.start>[1],
  ) => {
    if (!trusted(event)) return
    const result = nativeFileDrag.start(event.sender, request)
    // On macOS, beginDraggingSessionWithItems is non-blocking; only notify renderer immediately on failure.
    if (!result.ok && !event.sender.isDestroyed()) {
      event.sender.send(ch('desktop:image-drag-end'), result)
    }
  }
  ipcMain.on(ch('desktop:start-image-drag'), onStartImageDrag)

  setFileRevealer((file) => shell.showItemInFolder(file))
  setFileOpener((file) => shell.openPath(file))

  setViewGuard(async (nextKind) => {
    const win = options.getMainWindow()
    if (!win || !rendererReady(win.webContents)) return
    if (nextKind && INSTANT_VIEW_KINDS.has(nextKind)) {
      // Persistent main tabs (Library, Message, Mission) stay mounted and Settings
      // opens as a modal overlay; only guard if an unsaved employee form is open.
      const cur = getView()
      if (cur.kind !== 'employee' && cur.kind !== 'clone' && cur.kind !== 'plugin') return
      await askRenderer('flush', { nextKind }, 800, uiRequestCh).catch(() => {})
      return
    }
    await askRenderer('flush', { nextKind }, 12000, uiRequestCh)
  })

  setUiHandler(async (op, args) => {
    const win = options.getMainWindow()
    if (op === 'save-file') {
      if (!win) throw Error('A desktop window is required; CLI downloads must provide --path')
      const result = await dialog.showSaveDialog(win, {
        defaultPath: typeof args?.name === 'string' ? args.name : undefined,
      })
      return { path: result.canceled ? null : (result.filePath ?? null) }
    }
    if (op === 'choose-folder') {
      if (!win) throw new Error('选择文件夹需要桌面窗口；CLI 请直接传入路径')
      const result = await dialog.showOpenDialog(win, {
        title: '选择工作文件夹',
        defaultPath: typeof args?.path === 'string' ? args.path : undefined,
        properties: ['openDirectory', 'createDirectory'],
      })
      return { path: result.canceled ? null : (result.filePaths[0] ?? null) }
    }
    if (op === 'screenshot' && win) {
      const safePath = assertSafeScreenshotPath(args?.path, {
        appHome: process.env.AEXUS_BOT_HOME ? join(process.env.AEXUS_BOT_HOME) : APP_HOME,
        appRoot: applicationRoot(),
        isPackaged: app.isPackaged,
      })
      const contents = win.webContents
      const throttled = contents.getBackgroundThrottling()
      const css = args?.privacy
        ? await contents.insertCSS('.activity-bubble{visibility:hidden!important}')
        : undefined
      try {
        if (throttled) contents.setBackgroundThrottling(false)
        await contents.executeJavaScript(
          'Promise.all([...document.images].filter(i=>{const r=i.getBoundingClientRect();return i.complete&&i.naturalWidth>0&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth}).map(i=>i.decode().catch(()=>undefined)))',
        )
        // Wake an occluded compositor while export styling is still applied. Its
        // first capture can contain the preceding frame even after renderer rAF.
        await contents.capturePage(undefined, { stayHidden: true, stayAwake: true })
        contents.invalidate()
        await contents.executeJavaScript(
          'new Promise(resolve=>{requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(null)));setTimeout(()=>resolve(null),150)})',
        )
        const image = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true })
        await fsPromises.mkdir(dirname(safePath), { recursive: true })
        await writeFileNoFollow(safePath, image.toPNG(), 0o600)
        return { path: safePath, ...image.getSize(), privacy: !!args?.privacy }
      } finally {
        if (css) await contents.removeInsertedCSS(css)
        if (throttled) contents.setBackgroundThrottling(true)
      }
    }
    if ((op === 'drag' || op === 'wheel') && win) {
      if (op === 'wheel' && !args?.zoom) {
        const scrolled = await win.webContents.executeJavaScript(
          `(()=>{const el=document.querySelector(${JSON.stringify(String(args?.selector))});if(!el||el.scrollHeight<=el.clientHeight&&el.scrollWidth<=el.clientWidth)return false;el.scrollTop-=${Number(args?.dy ?? 0)};el.scrollLeft-=${Number(args?.dx ?? 0)};return true})()`,
        )
        if (scrolled) {
          await new Promise((resolve) => setTimeout(resolve, 200))
          return askRenderer('snapshot', {}, undefined, uiRequestCh)
        }
      }
      const rect = await askRenderer<{ x: number; y: number; width: number; height: number }>(
        'rect',
        {
          selector: args?.selector,
        },
        undefined,
        uiRequestCh,
      )
      const scale = win.webContents.getZoomFactor()
      const x = Math.round((rect.x + rect.width / 2) * scale)
      const y = Math.round((rect.y + rect.height / 2) * scale)
      win.webContents.sendInputEvent({ type: 'mouseMove', x, y })
      if (op === 'wheel') {
        win.webContents.sendInputEvent({
          type: 'mouseWheel',
          x,
          y,
          deltaX: Number(args?.dx ?? 0),
          deltaY: Number(args?.dy ?? 0),
          modifiers: args?.zoom ? ['control'] : [],
        })
      } else {
        win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
        for (let step = 1; step <= 12; step++) {
          win.webContents.sendInputEvent({
            type: 'mouseMove',
            x: Math.round(x + (Number(args?.dx) * step) / 12),
            y: Math.round(y + (Number(args?.dy) * step) / 12),
            button: 'left',
          })
          await new Promise((r) => setTimeout(r, 20))
        }
        win.webContents.sendInputEvent({
          type: 'mouseUp',
          x: x + Number(args?.dx),
          y: y + Number(args?.dy),
          button: 'left',
          clickCount: 1,
        })
      }
      await new Promise((r) => setTimeout(r, 400))
      return askRenderer('snapshot', {}, undefined, uiRequestCh)
    }
    return askRenderer(op, args, undefined, uiRequestCh)
  })

  let disposed = false
  return {
    dispose: () => {
      if (disposed) return
      disposed = true
      clearInterval(snapshotPruneTimer)
      nativeFileDrag.dispose()
      ipcMain.removeHandler(ch('api:request'))
      ipcMain.removeHandler(ch('shell:openExternal'))
      ipcMain.removeHandler(ch('desktop:prepare-image-drag'))
      ipcMain.removeListener(ch('renderer:ready'), onRendererReady)
      ipcMain.removeListener(ch('ui:response'), onUiResponse)
      ipcMain.removeListener(ch('desktop:start-image-drag'), onStartImageDrag)
      setViewGuard(async () => {})
      setUiHandler(async () => {
        throw new Error('no window is open')
      })
      setFileRevealer(undefined as unknown as (path: string) => void)
      setFileOpener(undefined as unknown as (path: string) => Promise<string> | string)
      setUiRequestChannel('ui:request')
    },
  }
}

let activeMediaHandler: ((request: globalThis.Request) => Promise<globalThis.Response>) | null = null
let mediaProtocolRegistered = false

export function registerAgentsMediaProtocol(options: {
  getMainWindow: () => BrowserWindow | undefined
  electronRendererUrl?: string
  isAllowedInitiator?: (origin: string | undefined) => boolean
}): { dispose: () => void } {
  const expected = options.electronRendererUrl ? new URL(options.electronRendererUrl).origin : null
  const currentHandler = async (request: globalThis.Request): Promise<globalThis.Response> => {
    const initiator = (request as typeof request & Pick<Electron.ProtocolRequest, 'initiatorOrigin'>)
      .initiatorOrigin
    const url = new URL(request.url)
    const window = options.getMainWindow()
    const validInitiator = options.isAllowedInitiator
      ? Boolean(options.isAllowedInitiator(initiator))
      : !initiator || (expected ? initiator === expected : ['null', 'file://'].includes(initiator))
    if (!validInitiator) return new Response(null, { status: 403 })
    if (!window || window.isDestroyed()) return new Response(null, { status: 403 })
    if (url.host !== 'preview' || !/^\/[a-f0-9-]{36}$/.test(url.pathname)) {
      return new Response(null, { status: 403 })
    }
    const id = url.pathname.slice(1)
    const context = { ...operatorContext(), clientId: 'desktop-media-' + window.webContents.id }
    return mediaResponse(
      request,
      id,
      (cmd, args) => handleRequest({ cmd, args }, context),
      () => !window.isDestroyed() && mediaAvailable(id),
    )
  }

  activeMediaHandler = currentHandler
  if (!mediaProtocolRegistered) {
    protocol.handle('agents-media', (request) =>
      activeMediaHandler ? activeMediaHandler(request) : new Response(null, { status: 404 }),
    )
    mediaProtocolRegistered = true
  }

  return {
    dispose: () => {
      if (activeMediaHandler === currentHandler) {
        activeMediaHandler = null
      }
    },
  }
}
