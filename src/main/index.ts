import {mediaResponse} from './media-response'
import {setFileOpener,setFileRevealer} from './file-reveal'
import {closeMediaClient,mediaAvailable} from './media'
import {operatorContext,withCaller} from './authorization'
import {fileEndpoint} from './domains/shared-helpers'
import {createNativeFileDragManager} from './native-file-drag'
import {downloadChunk,downloadInfo} from './uploads'
import {openExternalUrl,setExternalOpener} from './external'
import {attachPluginDesktop} from './plugins/desktop'
import {closePluginWindows} from './plugins/windows'
import { session, app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, shell, dialog, protocol, powerMonitor, powerSaveBlocker } from 'electron'
import { basename, dirname, join } from 'node:path'
import { createReadStream, promises as fsPromises } from 'node:fs'
import { Readable } from 'node:stream'
import {getPreferences, readStoreReadOnly} from './store'
import {presentationForView} from '../shared/preferences'
import { offscreenRenderPool } from './offscreen-render-pool'
import { ElectronNativeWebHost } from './bot-bridge/electron-host'
import { setNativeWebHost } from './bot-bridge/native-host'
import { startRuntime, wakeRuntime } from './runtime'
import { setVisualHtmlRenderer, type VisualHtmlRenderOptions, type VisualHtmlRenderResult } from './visual-capture'
import { handleRequest, setUiHandler, setViewGuard } from './server'
import { getView, setView } from './presentation'
import { syncBackgroundLaunchAgent, isUsingIsolatedTestAppHome } from './background-agent'
import { getSchedulerStatusSummary } from './scheduler/service'
import {SnapshotEncoder,snapshotCommand} from '../shared/snapshot-wire'
import {randomUUID} from 'node:crypto'
import { askRenderer, resolveUiRequest, rendererReady, setRendererReady, setPrimaryWindow } from './ui'
import type { Request, Response } from '../shared/protocol'

protocol.registerSchemesAsPrivileged([{scheme:'agents-media',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true,corsEnabled:true}}])
const REMOTE_WEB_URL=process.env.AEXUS_BOT_WEB_URL
if(REMOTE_WEB_URL){
  const url=new URL(REMOTE_WEB_URL)
  if(url.username||url.password||url.search||url.hash||url.pathname!=='/'||url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))throw Error('Remote desktop requires an HTTPS server origin (loopback HTTP is allowed)')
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
  if (!gotSingleInstanceLock) {
    app.exit(0)
  }
}

let mainWindow:BrowserWindow|undefined
let pluginDesktop:ReturnType<typeof attachPluginDesktop>|undefined
let nativeWebHost:ElectronNativeWebHost|undefined
let backgroundTray:Tray|undefined
let backgroundTrayRefreshTimer:ReturnType<typeof setInterval>|undefined
let postWakeRetryTimer:ReturnType<typeof setTimeout>|undefined
let quitting=false,preparingQuit=false,backgrounded=false,stoppingHost=false
let suppressInitialShow=BACKGROUND_START
let backgroundWindowBounds:Electron.Rectangle|undefined
let lastSyncedKeepBg:boolean|undefined

function quitCompletely(): void {
  stoppingHost = true
  app.quit()
}

function restoreFromBackground(openSchedules = false): void {
  if (HEADLESS || quitting || preparingQuit || (HIDDEN && !backgrounded)) return
  suppressInitialShow = false
  if (backgrounded) {
    backgrounded = false
    if (process.platform === 'darwin' && !HIDDEN) {
      app.setActivationPolicy('regular')
    }
  }
  if (openSchedules) {
    try {
      setView({ kind: 'settings', settings: 'schedules' })
    } catch {}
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
  syncBackgroundTray()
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
  const clock = dt.toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
  const now = new Date()
  if (dt.toDateString() === now.toDateString()) return zh ? `今天 ${clock}` : `Today ${clock}`
  const tomorrow = new Date(now.getTime() + 86400000)
  if (dt.toDateString() === tomorrow.toDateString()) return zh ? `明天 ${clock}` : `Tomorrow ${clock}`
  return `${dt.getMonth() + 1}/${dt.getDate()} ${clock}`
}

function buildTrayContextMenu(): Menu {
  const prefs = readStoreReadOnly().preferences ?? getPreferences()
  const zh = prefs.language === 'zh-CN'
  const summary = getSchedulerStatusSummary()
  const statusLine = backgrounded
    ? (zh ? 'Aexus Bot · 后台静默运行中' : 'Aexus Bot · Running in background')
    : (zh ? 'Aexus Bot · 退出后保留后台任务已开启' : 'Aexus Bot · Background guard enabled')
  const schedLine =
    summary.runningCount > 0
      ? (zh ? `正在执行 ${summary.runningCount} 个定时任务 · 共 ${summary.activeCount} 个已启用` : `Running ${summary.runningCount} scheduled · ${summary.activeCount} active`)
      : summary.activeCount > 0 && summary.nextJob
        ? (zh
            ? `${summary.activeCount} 个定时任务已启用 · 下一次 ${formatTrayClock(summary.nextJob.nextAt, true)}`
            : `${summary.activeCount} schedules active · Next ${formatTrayClock(summary.nextJob.nextAt, false)}`)
        : summary.activeCount > 0
          ? (zh ? `${summary.activeCount} 个定时任务已启用` : `${summary.activeCount} schedules active`)
          : (zh ? '暂无启用中的定时任务' : 'No active schedules')
  return Menu.buildFromTemplate([
    { label: statusLine, enabled: false },
    { label: schedLine, enabled: false },
    { type: 'separator' },
    { label: zh ? '打开 Aexus Bot' : 'Open Aexus Bot', click: () => restoreFromBackground(false) },
    { label: zh ? '管理定时任务…' : 'Manage Schedules…', click: () => restoreFromBackground(true) },
    { type: 'separator' },
    { label: zh ? '彻底退出（停止后台任务）' : 'Quit Completely (Stop Background Tasks)', click: () => quitCompletely() },
  ])
}

function disposeBackgroundTray(): void {
  if (backgroundTrayRefreshTimer) {
    clearInterval(backgroundTrayRefreshTimer)
    backgroundTrayRefreshTimer = undefined
  }
  if (backgroundTray) {
    try { backgroundTray.destroy() } catch {}
    backgroundTray = undefined
  }
}

function syncBackgroundTray(): void {
  if (HEADLESS || HIDDEN || isUsingIsolatedTestAppHome() || REMOTE_WEB_URL) {
    disposeBackgroundTray()
    return
  }
  const prefs = readStoreReadOnly().preferences ?? getPreferences()
  const shouldShow = Boolean(prefs.keepBackgroundTasksRunning || backgrounded)
  if (!shouldShow) {
    disposeBackgroundTray()
    return
  }
  try {
    if (!backgroundTray) {
      backgroundTray = new Tray(createRetinaTrayIcon())
      backgroundTray.on('double-click', () => restoreFromBackground(false))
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
        ? (zh ? 'Aexus Bot（后台运行定时任务中）' : 'Aexus Bot (Running background schedules)')
        : (zh ? 'Aexus Bot（退出后保留后台任务）' : 'Aexus Bot (Background tasks enabled)'),
    )
    backgroundTray.setContextMenu(buildTrayContextMenu())
  } catch (error) {
    console.error('[Tray]', error instanceof Error ? error.message : String(error))
  }
}

function syncBackgroundPersistence(force = false): void {
  const keepBg = Boolean((readStoreReadOnly().preferences ?? getPreferences()).keepBackgroundTasksRunning)
  if (force || lastSyncedKeepBg !== keepBg) {
    lastSyncedKeepBg = keepBg
    syncBackgroundLaunchAgent(keepBg)
    if (!HEADLESS) installApplicationMenu()
  }
  syncBackgroundTray()
}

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

/**
 * Native application menu handles Cmd/Ctrl+Q quit, standard Edit commands, and
 * omits Chromium View zoomIn/zoomOut/resetZoom accelerators so renderer canvas
 * and Core pageZoom receive Cmd/Ctrl + +/-/0 directly with ZERO `before-input-event`
 * synchronous IPC round-trips on normal typing keystrokes.
 */
function installApplicationMenu(): void {
  const isMac = process.platform === 'darwin'
  const prefs = (() => {
    try { return readStoreReadOnly().preferences ?? getPreferences() } catch { return getPreferences() }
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
                  ? (zh ? `退出界面（后台继续运行任务）` : `Quit ${app.name} (Keep Background Tasks)`)
                  : `Quit ${app.name}`,
                accelerator: 'CommandOrControl+Q',
                click: () => app.quit(),
              },
              ...(keepBg
                ? [
                    {
                      label: zh ? '彻底退出（停止后台任务）' : 'Quit Completely (Stop Background Tasks)',
                      accelerator: 'Alt+CommandOrControl+Q',
                      click: () => quitCompletely(),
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
                      click: () => quitCompletely(),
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
        ...(isMac ? [{ role: 'pasteAndMatchStyle' as const }, { role: 'selectAll' as const }] : [{ role: 'selectAll' as const }]),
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

async function renderVisualHtmlToPng(options:VisualHtmlRenderOptions):Promise<VisualHtmlRenderResult>{
  const width=Math.max(360,Math.min(1920,Math.round(options.width||780)))
  const initialHeight=Math.max(160,Math.min(4800,Math.round(options.height||160)))
  const maxHeight=Math.max(initialHeight,Math.min(5200,Math.round(options.maxHeight||(options.scrollStitch?4800:2800))))
  const tempHtml=join(app.getPath('temp'),`aexus-visual-${randomUUID()}.html`)
  try{
    await fsPromises.writeFile(tempHtml,options.html,'utf8')
    return await offscreenRenderPool.run({width,height:initialHeight,backgroundColor:options.backgroundColor??'#f4f6fb'},async win=>{
      await win.loadFile(tempHtml)
      await win.webContents.executeJavaScript('Promise.all([document.fonts.ready,...Array.from(document.images).map(i=>i.complete?Promise.resolve():new Promise(r=>{i.onload=i.onerror=()=>r(null)}))])')
      const measured=Number(await win.webContents.executeJavaScript(`(() => {
        const shell = document.querySelector('.canvas-shell');
        if (shell) {
          const rect = shell.getBoundingClientRect();
          return Math.ceil(rect.top + rect.height);
        }
        return Math.ceil(Math.max(document.documentElement.scrollHeight, document.body.scrollHeight));
      })()`))
      const finalHeight=options.height&&!options.scrollStitch
        ?Math.max(180,Math.min(maxHeight,Math.round(options.height)))
        :Math.max(180,Math.min(maxHeight,Number.isFinite(measured)&&measured>0?measured:initialHeight))
      win.setContentSize(width,finalHeight)
      await win.webContents.executeJavaScript('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(null))))')
      await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})
      win.webContents.invalidate()
      await win.webContents.executeJavaScript('new Promise(r=>{requestAnimationFrame(()=>requestAnimationFrame(()=>r(null)));setTimeout(()=>r(null),90)})')
      let rect:Electron.Rectangle|undefined
      if(options.region){
        const rx=Math.max(0,Math.min(width-16,Math.round(options.region.x)))
        const ry=Math.max(0,Math.min(finalHeight-16,Math.round(options.region.y)))
        const rw=Math.max(16,Math.min(width-rx,Math.round(options.region.width)))
        const rh=Math.max(16,Math.min(finalHeight-ry,Math.round(options.region.height)))
        rect={x:rx,y:ry,width:rw,height:rh}
      }
      const image=await win.webContents.capturePage(rect,{stayHidden:true,stayAwake:true})
      const size=image.getSize()
      return {png:image.toPNG(),width:rect?.width??size.width,height:rect?.height??size.height}
    })
  }finally{
    await fsPromises.rm(tempHtml,{force:true}).catch(()=>{})
  }
}

app.on('web-contents-created',(_event,contents)=>{
  contents.on('will-prevent-unload',event=>{if(quitting)event.preventDefault()})
})
setPrimaryWindow(()=>mainWindow)
const EXPECTED_RENDERER_URL=new URL(process.env.ELECTRON_RENDERER_URL||`file://${join(__dirname,'../renderer/index.html')}`)
const EXPECTED_RENDERER_ORIGIN=EXPECTED_RENDERER_URL.origin
const EXPECTED_RENDERER_PATHNAME=EXPECTED_RENDERER_URL.pathname
const REMOTE_WEB_ORIGIN=REMOTE_WEB_URL?new URL(REMOTE_WEB_URL).origin:null
const trusted=(event:Electron.IpcMainEvent|Electron.IpcMainInvokeEvent)=>{
  const contents=mainWindow?.webContents,frame=event.senderFrame
  if(!contents||contents!==event.sender||!frame||frame!==contents.mainFrame)return false
  try{
    const parsed=new URL(frame.url)
    return parsed.origin===EXPECTED_RENDERER_ORIGIN&&parsed.pathname===EXPECTED_RENDERER_PATHNAME
  }catch{return false}
}
const remoteTrusted=(event:Electron.IpcMainEvent)=>{const frame=event.senderFrame;if(!REMOTE_WEB_ORIGIN||event.sender!==mainWindow?.webContents||!frame||frame!==event.sender.mainFrame)return false;try{return new URL(frame.url).origin===REMOTE_WEB_ORIGIN}catch{return false}}
const activeWindow=(win:BrowserWindow|undefined)=>!!win&&!win.isDestroyed()&&win.isVisible()&&win.isFocused()&&!win.isMinimized()&&win.webContents.isFocused()
const desktopSnapshots=new SnapshotEncoder(randomUUID)
setInterval(()=>desktopSnapshots.prune(),30000).unref()
ipcMain.handle('api:request', async (event, request: Request&{snapshot?:{version:number;base?:string}}):Promise<Response> => {
  try{
    if(!trusted(event))throw new Error('Untrusted IPC sender')
    // Desktop acknowledgements require the actual native window to be foregrounded.
    const data=['session.acknowledge','chat.acknowledge','channel.acknowledge','direct.acknowledge'].includes(request.cmd)&&!activeWindow(mainWindow)
      ?{acknowledged:false,reason:'window-not-active'}
      :await handleRequest(request,{...operatorContext(),...(request.cmd.startsWith('messenger.media-')?{clientId:'desktop-media-'+event.sender.id}:{})})
    return {ok:true,data:request.snapshot?.version===1&&snapshotCommand(request.cmd)?desktopSnapshots.encode(String(event.sender.id),request.cmd,request.args,data,request.snapshot.base):data}
  }catch(error){
    return {ok:false,error:error instanceof Error?error.message:String(error),...((error as {code?:string})?.code?{code:(error as {code:string}).code}:{})}
  }
})
ipcMain.on('renderer:ready', event => { if(trusted(event)||remoteTrusted(event))setRendererReady(event.sender,true) })
ipcMain.on('ui:response', (event, a) => {if(trusted(event)||remoteTrusted(event))resolveUiRequest(a.id, a.data, a.error)})
ipcMain.handle('shell:openExternal', async (event, url: string) => {
  if(!trusted(event))throw new Error('Untrusted IPC sender')
  if (!/^https?:\/\//.test(url)) throw new Error('Only web links are supported')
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
ipcMain.handle('desktop:prepare-image-drag', async (event, request) => {
  if (!trusted(event)) throw new Error('Untrusted IPC sender')
  return nativeFileDrag.prepare(request)
})
ipcMain.on('desktop:start-image-drag', (event, request) => {
  if (!trusted(event)) return
  const result = nativeFileDrag.start(event.sender, request)
  // On macOS, beginDraggingSessionWithItems is non-blocking; only notify renderer immediately on failure.
  if (!result.ok && !event.sender.isDestroyed()) {
    event.sender.send('desktop:image-drag-end', result)
  }
})

setFileRevealer(file=>shell.showItemInFolder(file))
setFileOpener(file=>shell.openPath(file))

const INSTANT_VIEW_KINDS = new Set(['library', 'messages', 'news', 'settings'])

setViewGuard(async (nextKind) => {
  if (!mainWindow || !rendererReady(mainWindow.webContents)) return
  if (nextKind && INSTANT_VIEW_KINDS.has(nextKind)) {
    // Persistent main tabs (Library, Message, Mission) stay mounted and Settings
    // opens as a modal overlay; only guard if an unsaved employee form is open.
    const cur = getView()
    if (cur.kind !== 'employee' && cur.kind !== 'clone' && cur.kind !== 'plugin') return
    await askRenderer('flush', {nextKind}, 800).catch(() => {})
    return
  }
  await askRenderer('flush', {nextKind}, 12000)
})

setUiHandler(async (op, args) => {
  const win = mainWindow
  if(op==='save-file'){if(!win)throw Error('A desktop window is required; CLI downloads must provide --path');const result=await dialog.showSaveDialog(win,{defaultPath:typeof args?.name==='string'?args.name:undefined});return {path:result.canceled?null:result.filePath??null}}
  if(op==='choose-folder') {
    if(!win)throw new Error('选择文件夹需要桌面窗口；CLI 请直接传入路径')
    const result=await dialog.showOpenDialog(win,{title:'选择工作文件夹',defaultPath:typeof args?.path==='string'?args.path:undefined,properties:['openDirectory','createDirectory']})
    return {path:result.canceled?null:result.filePaths[0]??null}
  }
  if (op === 'screenshot' && win) {
    const contents=win.webContents,throttled=contents.getBackgroundThrottling()
    const css=args?.privacy?await contents.insertCSS('.activity-bubble{visibility:hidden!important}'):undefined
    try{
      if(throttled)contents.setBackgroundThrottling(false)
      await contents.executeJavaScript('Promise.all([...document.images].filter(i=>{const r=i.getBoundingClientRect();return i.complete&&i.naturalWidth>0&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth}).map(i=>i.decode().catch(()=>undefined)))')
      // Wake an occluded compositor while export styling is still applied. Its
      // first capture can contain the preceding frame even after renderer rAF.
      await contents.capturePage(undefined,{stayHidden:true,stayAwake:true})
      contents.invalidate()
      await contents.executeJavaScript('new Promise(resolve=>{requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(null)));setTimeout(()=>resolve(null),150)})')
      const image = await contents.capturePage(undefined,{stayHidden:true,stayAwake:true}),path=String(args?.path)
      await fsPromises.mkdir(dirname(path),{recursive:true})
      await fsPromises.writeFile(path, image.toPNG())
      return {path,...image.getSize(),privacy:!!args?.privacy}
    }finally{if(css)await contents.removeInsertedCSS(css);if(throttled)contents.setBackgroundThrottling(true)}
  }
  if ((op === 'drag' || op === 'wheel') && win) {
    if(op==='wheel'&&!args?.zoom){
      const scrolled=await win.webContents.executeJavaScript(`(()=>{const el=document.querySelector(${JSON.stringify(String(args?.selector))});if(!el||el.scrollHeight<=el.clientHeight&&el.scrollWidth<=el.scrollWidth)return false;el.scrollTop-=${Number(args?.dy??0)};el.scrollLeft-=${Number(args?.dx??0)};return true})()`)
      if(scrolled){await new Promise(resolve=>setTimeout(resolve,200));return askRenderer('snapshot')}
    }
    const rect=await askRenderer<{x:number;y:number;width:number;height:number}>('rect',{selector:args?.selector})
    const scale=win.webContents.getZoomFactor()
    const x=Math.round((rect.x+rect.width/2)*scale),y=Math.round((rect.y+rect.height/2)*scale)
    win.webContents.sendInputEvent({type:'mouseMove',x,y})
    if(op==='wheel') win.webContents.sendInputEvent({type:'mouseWheel',x,y,deltaX:Number(args?.dx??0),deltaY:Number(args?.dy??0),modifiers:args?.zoom?['control']:[]})
    else {
      win.webContents.sendInputEvent({type:'mouseDown',x,y,button:'left',clickCount:1})
      for(let step=1;step<=12;step++) {
        win.webContents.sendInputEvent({type:'mouseMove',x:Math.round(x+Number(args?.dx)*step/12),y:Math.round(y+Number(args?.dy)*step/12),button:'left'})
        await new Promise(r=>setTimeout(r,20))
      }
      win.webContents.sendInputEvent({type:'mouseUp',x:x+Number(args?.dx),y:y+Number(args?.dy),button:'left',clickCount:1})
    }
    await new Promise(r=>setTimeout(r,400))
    return askRenderer('snapshot')
  }
  return askRenderer(op, args)
})

let lastAppliedWindowBg = ''

function createWindow() {
  const initialBg = REMOTE_WEB_URL ? '#ffffff' : resolveWindowBackgroundColor()
  lastAppliedWindowBg = initialBg
  const win = new BrowserWindow({
    width: Number(process.env.AEXUS_BOT_WIDTH) || 1168,
    height: Number(process.env.AEXUS_BOT_HEIGHT) || 1096,
    ...backgroundWindowBounds,
    minWidth: 720, minHeight: 600,
    show: false,
    titleBarStyle: process.platform==='darwin'?'hiddenInset':'default',
    trafficLightPosition: { x: 14, y: 20 },
    backgroundColor: initialBg,
    webPreferences: {
      preload: join(__dirname,REMOTE_WEB_URL?'../preload/web.js':'../preload/index.js'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, spellcheck: false, offscreen: OFFSCREEN, v8CacheOptions:'code',
      backgroundThrottling: !(HIDDEN||OFFSCREEN)
    }
  })
  mainWindow=win
  backgroundWindowBounds=undefined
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
  const visibility=()=>{if(!win.isDestroyed())win.webContents.send('api:event',{channel:'desktop:visibility',payload:{active:activeWindow(win),visible:win.isVisible()&&!win.isMinimized()}})}
  win.on('show',visibility).on('hide',()=>{visibility();void nativeWebHost?.detachView()}).on('focus',visibility).on('blur',visibility).on('minimize',visibility).on('restore',visibility)
  win.webContents.on('focus',visibility).on('blur',visibility)
  const mediaClient='desktop-media-'+win.webContents.id
  win.webContents.on('destroyed',()=>closeMediaClient(mediaClient))
  win.on('closed',()=>{void nativeWebHost?.detachView();mainWindow=undefined})
  // Page zoom is a persisted Core preference, separate from canvas navigation.
  const resolvePageZoom = (raw: unknown): number =>
    typeof raw === 'number' && Number.isFinite(raw) ? Math.min(1.5, Math.max(0.75, raw)) : 1
  win.webContents.on('did-finish-load', () => {
    revealWhenReady()
    visibility()
    win.webContents.setZoomFactor(REMOTE_WEB_URL?1:resolvePageZoom(getPreferences().pageZoom))
    void win.webContents.setVisualZoomLevelLimits(1,1)
  })
  win.webContents.on('did-start-navigation', details => { if(details.isMainFrame&&!details.isSameDocument)setRendererReady(win.webContents,false) })
  win.webContents.on('render-process-gone', () => setRendererReady(win.webContents,false))
  win.webContents.setWindowOpenHandler(({url}) => {if(REMOTE_WEB_URL&&/^https?:\/\//.test(url))void shell.openExternal(url);return {action:'deny'}})
  win.webContents.on('will-navigate',(event,url)=>{const expected=REMOTE_WEB_URL||process.env.ELECTRON_RENDERER_URL||new URL(`file://${join(__dirname,'../renderer/index.html')}`).href;if(url!==expected)event.preventDefault()})
  let closing=false
  win.on('close',event=>{
    if(preparingQuit&&!quitting){event.preventDefault();return}
    if(quitting||closing||!rendererReady(win.webContents))return
    event.preventDefault()
    void askRenderer('flush',{},12000).then(()=>{closing=true;win.close()}).catch(error=>console.error('Workspace save:',error.message))
  })
  if(REMOTE_WEB_URL)void win.loadURL(REMOTE_WEB_URL)
  else if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

let stop: ReturnType<typeof startRuntime> | undefined
let appSuspensionBlockerId: number | undefined
function acquireAppSuspensionBlocker() {
  if (appSuspensionBlockerId !== undefined && powerSaveBlocker.isStarted(appSuspensionBlockerId)) return
  try {
    // Prevents macOS App Nap from freezing background scheduler timers while the Mac is awake;
    // still allows normal display sleep and system idle/lid sleep.
    appSuspensionBlockerId = powerSaveBlocker.start('prevent-app-suspension')
  } catch {
    appSuspensionBlockerId = undefined
  }
}
function releaseAppSuspensionBlocker() {
  if (appSuspensionBlockerId !== undefined && powerSaveBlocker.isStarted(appSuspensionBlockerId)) {
    try { powerSaveBlocker.stop(appSuspensionBlockerId) } catch {}
  }
  appSuspensionBlockerId = undefined
}
app.whenReady().then(() => {
  if (HEADLESS || HIDDEN) void app.dock?.hide()
  else setExternalOpener(url=>shell.openExternal(url))
  if (!HEADLESS) installApplicationMenu()
  if(REMOTE_WEB_URL){if(HEADLESS)throw Error('Remote Web desktop cannot be headless; use agents serve on the server');createWindow();return}
  protocol.handle('agents-media',async request=>{
    const initiator=(request as typeof request&Pick<Electron.ProtocolRequest,'initiatorOrigin'>).initiatorOrigin
    const url=new URL(request.url),window=mainWindow,expected=process.env.ELECTRON_RENDERER_URL?new URL(process.env.ELECTRON_RENDERER_URL).origin:null
    const validInitiator=!initiator||(expected?initiator===expected:['null','file://'].includes(initiator))
    if(!validInitiator)return new Response(null,{status:403})
    if(!window)return new Response(null,{status:403})
    if(url.host!=='preview'||!/^\/[a-f0-9-]{36}$/.test(url.pathname))return new Response(null,{status:403})
    const id=url.pathname.slice(1),context={...operatorContext(),clientId:'desktop-media-'+window.webContents.id}
    return mediaResponse(request,id,(cmd,args)=>handleRequest({cmd,args},context),()=>!window.isDestroyed()&&mediaAvailable(id))
  })
  setVisualHtmlRenderer(renderVisualHtmlToPng)
  nativeWebHost = new ElectronNativeWebHost({
    getMainWindow: () => mainWindow,
    isHiddenMode: () =>
      HEADLESS ||
      HIDDEN ||
      (BACKGROUND_START && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible())) ||
      backgrounded ||
      preparingQuit ||
      quitting,
    getPreloadPath: () => join(__dirname, '../preload/native-webview.js'),
  })
  setNativeWebHost(nativeWebHost)
  stop = startRuntime((channel, payload) => {
    if (channel === 'store:changed') {
      syncBackgroundPersistence(false)
    } else if (channel === 'schedule:changed' || channel === 'schedule:run') {
      syncBackgroundTray()
    }
    if(mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()){
      if(channel==='store:changed'||channel==='view:changed'){
        const nextBg=resolveWindowBackgroundColor()
        if(nextBg!==lastAppliedWindowBg){lastAppliedWindowBg=nextBg;mainWindow.setBackgroundColor(nextBg)}
      }
      if(channel==='store:changed'){
        const rawZoom=(readStoreReadOnly().preferences??getPreferences()).pageZoom
        const zoom=typeof rawZoom==='number'&&Number.isFinite(rawZoom)?Math.min(1.5,Math.max(0.75,rawZoom)):1
        if(Math.abs(mainWindow.webContents.getZoomFactor()-zoom)>0.001){
          mainWindow.webContents.setZoomFactor(zoom)
          nativeWebHost?.reapplyBoundsForZoom()
        }
      }
      const ipcPayload=channel==='store:changed'?{revision:payload?.revision,changes:payload?.changes}:channel==='session:message'||channel==='session:codex'||channel==='session:agent'||channel==='session:context-event'?{sessionId:payload?.sessionId,cardId:payload?.cardId}:payload
      mainWindow.webContents.send('api:event',{channel,payload:ipcPayload})
    }
  })
  syncBackgroundPersistence(true)
  acquireAppSuspensionBlocker()
  const onSystemWake = () => {
    acquireAppSuspensionBlocker()
    wakeRuntime()
    syncBackgroundTray()
    // macOS Wi-Fi & SSH interfaces often finish reconnecting 3–8s after lid open; follow up once cleanly.
    if (postWakeRetryTimer) clearTimeout(postWakeRetryTimer)
    postWakeRetryTimer = setTimeout(() => {
      postWakeRetryTimer = undefined
      if (!quitting && !stoppingHost) {
        acquireAppSuspensionBlocker()
        wakeRuntime()
        syncBackgroundTray()
      }
    }, 8000)
    postWakeRetryTimer.unref?.()
  }
  powerMonitor.on('resume', onSystemWake)
  powerMonitor.on('unlock-screen', onSystemWake)
  powerMonitor.on('shutdown', () => { stoppingHost=true })
  if (!HEADLESS) {
    pluginDesktop=attachPluginDesktop(()=>mainWindow,()=>HIDDEN||backgrounded||preparingQuit,join(__dirname,'../preload/plugin.js'))
    createWindow()
  }
  app.on('second-instance', (_event, _argv, _cwd, additionalData) => {
    const bg = Boolean((additionalData as { backgroundStart?: boolean } | undefined)?.backgroundStart)
    if (!bg) restoreFromBackground(false)
  })
  app.on('activate', () => {
    restoreFromBackground(false)
  })
})
app.on('window-all-closed', () => {
  if (HEADLESS || preparingQuit || backgrounded) return
  if (process.platform === 'darwin') return
  if (getPreferences().keepBackgroundTasksRunning && (!HIDDEN || process.env.AEXUS_BOT_ALLOW_HIDDEN_BACKGROUND_QUIT === '1')) return
  app.quit()
})
app.on('before-quit', event => {
  if(quitting)return
  event.preventDefault()
  if(preparingQuit)return
  preparingQuit=true
  // Only block keystrokes during active shutdown transaction; zero `before-input-event` listeners during normal typing!
  const quitInputEvent = 'before-input-event' as const
  const quitKeyBlocker = (inputEvent: Electron.Event, input: Electron.Input) => {
    if (preparingQuit && input.type === 'keyDown') inputEvent.preventDefault()
  }
  const guardedContents = new Set<Electron.WebContents>()
  for(const window of BrowserWindow.getAllWindows()){
    if(!window.isDestroyed()){
      if(window.webContents.getBackgroundThrottling())window.webContents.setBackgroundThrottling(false)
      if(!window.webContents.isDestroyed()){
        window.webContents.on(quitInputEvent, quitKeyBlocker)
        guardedContents.add(window.webContents)
      }
    }
  }
  const visible=BrowserWindow.getAllWindows().filter(window=>window.isVisible())
  const saved=()=>{
    for(const window of BrowserWindow.getAllWindows())if(!window.isDestroyed())window.hide()
    if(process.platform==='darwin')app.dock?.hide()
  }
  const feedback=(phase:'saving'|'backgrounding'|'stopping'|'blocked',message?:string)=>{for(const window of BrowserWindow.getAllWindows())if(!window.isDestroyed())window.webContents.send('desktop:quit-state',{phase,message})}
  void (async()=>{
    const alreadySilentBackground = backgrounded || (suppressInitialShow && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()))
    const allowBackgroundQuit = Boolean(
      stop &&
      !HEADLESS &&
      (!HIDDEN || process.env.AEXUS_BOT_ALLOW_HIDDEN_BACKGROUND_QUIT === '1') &&
      !stoppingHost &&
      !alreadySilentBackground &&
      getPreferences().keepBackgroundTasksRunning,
    )
    feedback(allowBackgroundQuit ? 'backgrounding' : 'saving')
    if(mainWindow&&!mainWindow.isDestroyed()&&!mainWindow.webContents.isDestroyed()&&!mainWindow.webContents.isCrashed()&&rendererReady(mainWindow.webContents)){
      if (allowBackgroundQuit) {
        await askRenderer('flush',{},4000).catch(()=>{})
      } else {
        await askRenderer('flush',{},12000)
      }
    }
    if (allowBackgroundQuit && !stoppingHost) {
      await closePluginWindows().catch(() => {})
      if (!stoppingHost) {
        // Close the interactive shell while keeping Core, Scheduler, and active turns running in background.
        backgrounded=true
        suppressInitialShow=true
        acquireAppSuspensionBlocker()
        await nativeWebHost?.detachView().catch(() => {})
        for (const contents of guardedContents) {
          if (!contents.isDestroyed()) contents.removeListener(quitInputEvent, quitKeyBlocker)
        }
        guardedContents.clear()
        if(mainWindow&&!mainWindow.isDestroyed()){
          backgroundWindowBounds=mainWindow.getNormalBounds()
          mainWindow.destroy()
        }
        if(process.platform==='darwin'&&!HIDDEN)app.setActivationPolicy('accessory')
        syncBackgroundPersistence(true)
        preparingQuit=false
        return
      }
    }
    if (postWakeRetryTimer) {
      clearTimeout(postWakeRetryTimer)
      postWakeRetryTimer = undefined
    }
    feedback('stopping')
    disposeBackgroundTray()
    if(stop)await stop(saved);else saved()
    nativeWebHost?.dispose()
    setNativeWebHost(null)
    nativeWebHost=undefined
    offscreenRenderPool.dispose()
    nativeFileDrag.dispose()
    releaseAppSuspensionBlocker()
    pluginDesktop?.dispose();quitting=true;app.quit()
    setTimeout(()=>app.exit(0),500).unref?.()
  })().catch(error=>{
    preparingQuit=false
    for (const contents of guardedContents) {
      if (!contents.isDestroyed()) contents.removeListener(quitInputEvent, quitKeyBlocker)
    }
    guardedContents.clear()
    if(process.platform==='darwin'&&!HEADLESS&&!HIDDEN&&!suppressInitialShow)void app.dock?.show()
    for(const window of visible)if(!window.isDestroyed()&&!window.isVisible())window.showInactive()
    feedback('blocked',error.message)
    console.error('Could not quit:',error.message)
  })
})
process.on('SIGTERM', () => {
  stoppingHost=true
  app.quit()
})
