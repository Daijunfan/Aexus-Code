import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { WebContentsView, type BrowserWindow } from 'electron'
import {
  clearViewNetworkTracking,
  closeAllWebSocketsOnView,
  detachDebuggerSync,
  ensureDebuggerAttached,
  injectFetchStreamTap,
  maybeReleaseDebugger,
} from './electron-host-fetch'
import {
  assertValidNavigationUrl,
  attachNavigationGuard,
  clampBounds,
  defaultUrlForProvider,
  MAX_BACKGROUND_VIEWS,
  sameNormalizedUrl,
  type ElectronHostContext,
  type ManagedView,
} from './electron-host-policy'
import {
  DOM_PICK_VISIBLE_HELPER_JS,
  executeJsWithGuard,
  loadUrlWithTimeout,
  sendDebuggerCommandWithTimeout,
} from './electron-host-runtime'
import type {
  NativeActiveViewState,
  NativeAttachViewOptions,
  NativeViewBounds,
  NativeViewHandle,
} from './native-host'

function evictIdleBackgroundViews(ctx: ElectronHostContext): void {
  const now = Date.now()
  const background = [...ctx.views.values()].filter(
    (v) =>
      !v.loading &&
      !v.attached &&
      v.taps.size === 0 &&
      v.webSockets.size === 0 &&
      v.focusEmulationHeld === 0 &&
      now - v.lastUsedAt >= 15_000 &&
      !v.view.webContents.isDestroyed(),
  )
  if (background.length <= MAX_BACKGROUND_VIEWS) return
  background.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  const excess = background.length - MAX_BACKGROUND_VIEWS
  for (let i = 0; i < excess; i += 1) {
    const victim = background[i]
    if (victim) void ctx.destroyView(victim.key)
  }
}

async function loadManagedView(entry: ManagedView, url: string): Promise<void> {
  const wc = entry.view.webContents
  entry.loading = loadUrlWithTimeout(wc, url)
  try {
    await entry.loading
    entry.url = wc.getURL() || url
  } finally {
    entry.loading = undefined
  }
}

export async function ensureView(
  ctx: ElectronHostContext,
  key: string,
  providerId: string,
  url?: string,
): Promise<NativeViewHandle> {
  if (ctx.disposed) throw new Error('ElectronNativeWebHost is disposed')
  const validatedUrl = url ? assertValidNavigationUrl(url, providerId) : undefined
  const previous = ctx.pendingViews.get(key)
  const run = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() =>
    ensureViewSerial(ctx, key, providerId, validatedUrl),
  )
  ctx.pendingViews.set(key, run)
  try {
    return await run
  } finally {
    if (ctx.pendingViews.get(key) === run) {
      ctx.pendingViews.delete(key)
    }
  }
}

async function ensureViewSerial(
  ctx: ElectronHostContext,
  key: string,
  providerId: string,
  validatedUrl?: string,
): Promise<NativeViewHandle> {
  if (ctx.disposed) throw new Error('ElectronNativeWebHost is disposed')
  const configured = await ctx.getConfiguredSession(providerId)
  if (ctx.disposed) throw new Error('ElectronNativeWebHost is disposed')
  const partition = ctx.getPartitionName(providerId)
  const existing = ctx.views.get(key)

  if (existing && !existing.view.webContents.isDestroyed()) {
    existing.lastUsedAt = Date.now()
    if (existing.loading) await existing.loading
    const liveUrl = existing.view.webContents.getURL() || existing.url
    if (validatedUrl && !sameNormalizedUrl(validatedUrl, liveUrl)) {
      await loadManagedView(existing, validatedUrl)
    }
    return {
      key: existing.key,
      providerId: existing.providerId,
      url: existing.url,
      partition: existing.partition,
      attached: existing.attached,
      createdAt: existing.createdAt,
    }
  }

  evictIdleBackgroundViews(ctx)

  const rawPreloadPath = ctx.getPreloadPath()
  const preloadPath = rawPreloadPath && fs.existsSync(rawPreloadPath) ? rawPreloadPath : undefined
  const view = new WebContentsView({
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
      ...(preloadPath ? { preload: preloadPath } : {}),
    },
  })
  view.setBounds({ x: 0, y: 0, width: 1280, height: 860 })

  const wc = view.webContents
  wc.setUserAgent(configured.cleanUserAgent)
  wc.setBackgroundThrottling(false)
  attachNavigationGuard(wc, 'provider', providerId)
  ctx.configurePopupPolicy(wc, partition, configured.cleanUserAgent)

  const initialUrl = validatedUrl || assertValidNavigationUrl(defaultUrlForProvider(String(providerId)), providerId)
  const entry: ManagedView = {
    key,
    providerId,
    partition,
    view,
    url: initialUrl,
    createdAt: new Date().toISOString(),
    lastUsedAt: Date.now(),
    attached: false,
    debuggerAttached: false,
    focusEmulationHeld: 0,
    networkEnabled: false,
    wsBridgeReady: false,
    streamTapBindingReady: false,
    streamTapInjected: false,
    taps: new Map(),
    webSockets: new Map(),
    requestsById: new Map(),
    wsUrlsById: new Map(),
    activeTapStreamsByUrl: new Map(),
    recentTapUrls: new Map(),
    tapQueue: Promise.resolve(),
  }

  const syncUrl = (_event: Electron.Event, nextUrl: string) => {
    entry.url = nextUrl
    if (ctx.activeView && ctx.activeView.key === key) {
      ctx.activeView = { ...ctx.activeView, url: nextUrl }
    }
  }
  wc.on('did-navigate', (event, nextUrl) => {
    syncUrl(event, nextUrl)
    entry.streamTapInjected = false
    clearViewNetworkTracking(entry)
    closeAllWebSocketsOnView(entry, 1006, 'Page navigated')
  })
  wc.on('did-navigate-in-page', syncUrl)
  wc.on('dom-ready', () => {
    if (entry.taps.size > 0 && !entry.streamTapInjected && !wc.isDestroyed()) {
      void injectFetchStreamTap(entry).catch(() => {})
    }
  })
  wc.on('render-process-gone', () => {
    entry.wsBridgeReady = false
    entry.streamTapBindingReady = false
    entry.streamTapInjected = false
    clearViewNetworkTracking(entry)
    closeAllWebSocketsOnView(entry, 1006, 'Renderer process exited')
  })
  wc.on('destroyed', () => {
    closeAllWebSocketsOnView(entry, 1006, 'View destroyed')
    entry.taps.clear()
    clearViewNetworkTracking(entry)
    if (ctx.views.get(key) === entry) {
      ctx.views.delete(key)
    }
    if (ctx.activeView?.key === key) {
      ctx.activeView = null
      ctx.lastRawBounds = null
    }
  })

  ctx.views.set(key, entry)

  if (initialUrl) {
    await loadManagedView(entry, initialUrl)
  }

  return {
    key: entry.key,
    providerId: entry.providerId,
    url: entry.url,
    partition: entry.partition,
    attached: entry.attached,
    createdAt: entry.createdAt,
  }
}

export function detachViewInternal(
  ctx: ElectronHostContext,
  key?: string,
): { detached: boolean; key?: string } {
  const targetKey = key ?? ctx.activeView?.key
  if (!targetKey) return { detached: false }
  if (key && ctx.activeView && ctx.activeView.key !== key) {
    const targetEntry = ctx.views.get(key)
    if (!targetEntry || !targetEntry.attached) {
      return { detached: false, key }
    }
  }

  const entry = ctx.views.get(targetKey)
  const win = ctx.getMainWindow()
  if (entry && entry.attached) {
    if (win && !win.isDestroyed()) {
      try {
        win.contentView.removeChildView(entry.view)
      } catch {
        // Safe ignore if window already removed child view.
      }
    }
    entry.attached = false
  }

  if (ctx.activeView?.key === targetKey) {
    ctx.activeView = null
    ctx.lastRawBounds = null
  }

  return { detached: Boolean(entry), key: targetKey }
}

export async function destroyView(ctx: ElectronHostContext, key: string): Promise<void> {
  const pending = ctx.pendingViews.get(key)
  if (pending) {
    await pending.catch(() => undefined)
  }
  const entry = ctx.views.get(key)
  if (!entry) return
  if (ctx.activeView?.key === key) {
    ctx.attachSeq += 1
  }
  detachViewInternal(ctx, key)
  entry.taps.clear()
  closeAllWebSocketsOnView(entry, 1000, 'View destroyed')
  clearViewNetworkTracking(entry)

  const wc = entry.view.webContents
  if (!wc.isDestroyed()) {
    detachDebuggerSync(entry)
    try {
      wc.close({ waitForBeforeUnload: false })
    } catch {
      // Safe ignore during teardown.
    }
  }
  ctx.views.delete(key)
}

export async function downloadChatDocument(
  ctx: ElectronHostContext,
  key: string,
  name: string,
  click: () => Promise<void>,
): Promise<Uint8Array> {
  const entry = ctx.views.get(key)
  if (!entry || entry.providerId !== 'grok' || !key.startsWith('web:document-')) {
    throw Error('无效的文档页面。')
  }
  const wc = entry.view.webContents
  const partition = wc.session
  const folder = await fs.promises.mkdtemp(path.join(tmpdir(), 'aexus-export-'))
  const file = path.join(folder, 'document')
  let download: Electron.DownloadItem | undefined
  let timer: ReturnType<typeof setTimeout>
  const limit = 20 * 1024 * 1024
  let onDownload: (e: Electron.Event, item: Electron.DownloadItem, origin: Electron.WebContents) => void
  const received = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(Error('等待网页导出超时，请检查原回复。')), 23000)
    onDownload = (event, item, source) => {
      if (source !== wc) return
      if (
        download ||
        item.getInitiatorOrigin() !== 'https://grok.com' ||
        !item.getURL().startsWith('blob:https://grok.com/') ||
        item.getFilename() !== name ||
        item.getTotalBytes() > limit
      ) {
        event.preventDefault()
        reject(Error('下载来源、文件名或文件大小与预期不符。'))
        return
      }
      download = item
      item.setSavePath(file)
      item.on('updated', () => {
        if (item.getReceivedBytes() > limit) item.cancel()
      })
      item.once('done', (_, state) => {
        download = undefined
        if (state === 'completed') resolve()
        else reject(Error('网页未完成文档导出。'))
      })
    }
    partition.on('will-download', onDownload)
  })
  try {
    await Promise.all([received, click()])
    const stat = await fs.promises.stat(file)
    if (!stat.size || stat.size > limit) throw Error('导出文档为空或超过 20 MB。')
    return await fs.promises.readFile(file)
  } finally {
    clearTimeout(timer!)
    partition.off('will-download', onDownload!)
    download?.cancel()
    await fs.promises.rm(folder, { recursive: true, force: true })
  }
}

export async function executeChatDom<T>(
  ctx: ElectronHostContext,
  key: string,
  script: string,
): Promise<T> {
  const entry = ctx.views.get(key)
  if (!entry || entry.view.webContents.isDestroyed()) throw Error('Conversation page is closed')
  entry.lastUsedAt = Date.now()
  const contents = entry.view.webContents
  return executeJsWithGuard<T>(contents, script, { isolatedWorld: 1002, timeoutMs: 45_000 })
}

export async function executeInView<T = unknown>(
  ctx: ElectronHostContext,
  key: string,
  script: string,
): Promise<T> {
  const entry = ctx.views.get(key)
  if (!entry || entry.view.webContents.isDestroyed()) {
    throw new Error(`Native view "${key}" is not initialized`)
  }
  return await executeJsWithGuard<T>(entry.view.webContents, script, {
    timeoutMs: 30_000,
    abortOnNavigate: true,
  })
}

const activeFocusEmulationCount = new WeakMap<ManagedView, number>()
const focusEmulationQueues = new WeakMap<ManagedView, Promise<void>>()

function enqueueFocusEmulationOp(entry: ManagedView, op: () => Promise<void>): Promise<void> {
  const next = (focusEmulationQueues.get(entry) ?? Promise.resolve()).catch(() => {}).then(op)
  const tracked = next.finally(() => {
    if (focusEmulationQueues.get(entry) === tracked) focusEmulationQueues.delete(entry)
  })
  focusEmulationQueues.set(entry, tracked)
  return next
}

async function acquireFocusEmulation(entry: ManagedView, wc: Electron.WebContents): Promise<void> {
  if (!entry.debuggerAttached) activeFocusEmulationCount.delete(entry)
  ensureDebuggerAttached(entry)
  entry.focusEmulationHeld += 1
  try {
    await enqueueFocusEmulationOp(entry, async () => {
      if (wc.isDestroyed()) return
      if (!entry.debuggerAttached) {
        activeFocusEmulationCount.delete(entry)
        try { ensureDebuggerAttached(entry) } catch { return }
      }
      activeFocusEmulationCount.set(entry, (activeFocusEmulationCount.get(entry) ?? 0) + 1)
      await sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 6000).catch(() => {})
    })
  } catch (err) {
    entry.focusEmulationHeld = Math.max(0, entry.focusEmulationHeld - 1)
    maybeReleaseDebugger(entry)
    throw err
  }
}

async function releaseFocusEmulation(entry: ManagedView, wc: Electron.WebContents): Promise<void> {
  await enqueueFocusEmulationOp(entry, async () => {
    if (entry.focusEmulationHeld <= 0) {
      activeFocusEmulationCount.delete(entry)
      maybeReleaseDebugger(entry)
      return
    }
    const active = activeFocusEmulationCount.get(entry) ?? 1
    try {
      if (active <= 1 && entry.focusEmulationHeld <= 1 && !wc.isDestroyed() && entry.debuggerAttached && wc.debugger.isAttached()) {
        await sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 4000).catch(() => {})
      }
    } finally {
      const remaining = Math.max(0, (activeFocusEmulationCount.get(entry) ?? 1) - 1)
      if (remaining === 0) activeFocusEmulationCount.delete(entry)
      else activeFocusEmulationCount.set(entry, remaining)
      entry.focusEmulationHeld = Math.max(0, entry.focusEmulationHeld - 1)
      maybeReleaseDebugger(entry)
    }
  })
}

export async function setViewFocusEmulation(
  ctx: ElectronHostContext,
  key: string,
  enabled: boolean,
): Promise<void> {
  const entry = ctx.views.get(key)
  if (!entry || entry.view.webContents.isDestroyed()) return
  const wc = entry.view.webContents
  if (enabled) {
    await acquireFocusEmulation(entry, wc)
    return
  }
  await releaseFocusEmulation(entry, wc)
}

export async function withTransientFocusEmulation<T>(
  ctx: ElectronHostContext,
  key: string,
  work: (entry: ManagedView, wc: Electron.WebContents) => Promise<T>,
): Promise<T> {
  const entry = ctx.views.get(key)
  if (!entry || entry.view.webContents.isDestroyed()) {
    throw new Error(`Native view "${key}" is not initialized`)
  }
  const wc = entry.view.webContents
  await acquireFocusEmulation(entry, wc)
  try {
    return await work(entry, wc)
  } finally {
    await releaseFocusEmulation(entry, wc)
  }
}

async function dispatchLeftClick(
  wc: Electron.WebContents,
  x: number,
  y: number,
  moveFirst = false,
): Promise<void> {
  if (moveFirst) {
    await sendDebuggerCommandWithTimeout(wc, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, 6000).catch(
      () => {},
    )
  }
  await sendDebuggerCommandWithTimeout(
    wc,
    'Input.dispatchMouseEvent',
    { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 },
    6000,
  ).catch(() => {})
  await sendDebuggerCommandWithTimeout(
    wc,
    'Input.dispatchMouseEvent',
    { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
    6000,
  ).catch(() => {})
}

export async function replaceFocusedTextInView(
  ctx: ElectronHostContext,
  key: string,
  text: string,
  selector?: string,
  opts?: { append?: boolean; skipClick?: boolean },
): Promise<void> {
  await withTransientFocusEmulation(ctx, key, async (_entry, wc) => {
    const appendMode = Boolean(opts?.append)
    const shouldClick = opts?.skipClick === true ? false : !appendMode
    const clickPos = shouldClick
      ? await executeJsWithGuard<{ x: number; y: number } | null>(
          wc,
          `(() => {
            ${DOM_PICK_VISIBLE_HELPER_JS}
            const el = pickEl(${JSON.stringify(selector || '')}) || document.activeElement;
            if (!el || !(el instanceof HTMLElement)) return null;
            try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
            const r = el.getBoundingClientRect();
            el.focus();
            const clickX = ${JSON.stringify(appendMode)}
              ? Math.round(r.left + Math.max(8, r.width - Math.min(24, r.width / 4)))
              : Math.round(r.left + Math.min(r.width / 2, 40));
            return {
              x: r.width > 0 ? clickX : -1,
              y: r.height > 0 ? Math.round(r.top + Math.min(r.height / 2, 20)) : -1,
            };
          })()`,
          { timeoutMs: 8000 },
        ).catch(() => null)
      : null

    if (clickPos && typeof clickPos.x === 'number' && clickPos.x >= 0 && clickPos.y >= 0) {
      await dispatchLeftClick(wc, clickPos.x, clickPos.y)
    }

    await executeJsWithGuard<boolean>(
      wc,
      `(() => {
        ${DOM_PICK_VISIBLE_HELPER_JS}
        const append = ${JSON.stringify(appendMode)};
        const el = pickEl(${JSON.stringify(selector || '')}) || document.activeElement;
        if (!el || !(el instanceof HTMLElement)) return false;
        if (document.activeElement !== el) el.focus();
        if (el.isContentEditable) {
          try {
            const s = window.getSelection();
            const alreadyInside = append && s && s.rangeCount > 0 && el.contains(s.anchorNode) && s.isCollapsed;
            if (!alreadyInside) {
              const range = document.createRange();
              const targetNode = append && el.lastElementChild?.tagName === 'P' ? el.lastElementChild : el;
              range.selectNodeContents(targetNode);
              if (append) range.collapse(false);
              s?.removeAllRanges();
              s?.addRange(range);
            }
          } catch {}
          if (!append) document.execCommand('selectAll', false);
        } else if ('select' in el && typeof el.select === 'function') {
          if (!append) el.select();
        }
        return true;
      })()`,
      { timeoutMs: 8000 },
    ).catch(() => false)

    if (!appendMode) {
      for (const type of ['rawKeyDown', 'keyUp'] as const) {
        await sendDebuggerCommandWithTimeout(
          wc,
          'Input.dispatchKeyEvent',
          { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 },
          6000,
        ).catch(() => {})
      }
    }
    if (text) {
      await sendDebuggerCommandWithTimeout(wc, 'Input.insertText', { text }, 8000).catch(() => {})
    }
  })
}

export async function pressKeyInView(
  ctx: ElectronHostContext,
  key: string,
  keyName: 'Enter' | 'Escape',
  selector?: string,
): Promise<void> {
  await withTransientFocusEmulation(ctx, key, async (_entry, wc) => {
    if (selector) {
      await executeJsWithGuard(
        wc,
        `(() => {
          ${DOM_PICK_VISIBLE_HELPER_JS}
          const el = pickEl(${JSON.stringify(selector)});
          if (el && typeof el.focus === 'function') {
            el.focus();
            if (el.isContentEditable) {
              try {
                const s = window.getSelection();
                const inside = s && s.rangeCount > 0 && el.contains(s.anchorNode);
                if (!inside) {
                  const range = document.createRange();
                  const targetNode = el.lastElementChild?.tagName === 'P' ? el.lastElementChild : el;
                  range.selectNodeContents(targetNode);
                  range.collapse(false);
                  s?.removeAllRanges();
                  s?.addRange(range);
                }
              } catch {}
            }
          }
        })()`,
        { timeoutMs: 8000 },
      ).catch(() => {})
    }
    const keyCode = keyName === 'Enter' ? 13 : 27
    await sendDebuggerCommandWithTimeout(
      wc,
      'Input.dispatchKeyEvent',
      {
        type: 'rawKeyDown',
        key: keyName,
        code: keyName,
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
        ...(keyName === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}),
      },
      6000,
    ).catch(() => {})
    if (keyName === 'Enter') {
      await sendDebuggerCommandWithTimeout(
        wc,
        'Input.dispatchKeyEvent',
        { type: 'char', text: '\r', unmodifiedText: '\r' },
        6000,
      ).catch(() => {})
    }
    await sendDebuggerCommandWithTimeout(
      wc,
      'Input.dispatchKeyEvent',
      { type: 'keyUp', key: keyName, code: keyName, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode },
      6000,
    ).catch(() => {})
  })
}

export async function clickInView(
  ctx: ElectronHostContext,
  key: string,
  selector: string,
): Promise<boolean> {
  return await withTransientFocusEmulation(ctx, key, async (_entry, wc) => {
    const clickPos = await executeJsWithGuard<{ x: number; y: number } | null>(
      wc,
      `(() => {
        const sel = ${JSON.stringify(selector || '')};
        if (!sel) return null;
        ${DOM_PICK_VISIBLE_HELPER_JS}
        const isEnabled = (n) =>
          !n.disabled &&
          n.getAttribute('aria-disabled') !== 'true' &&
          !n.classList?.contains('mat-mdc-button-disabled');
        const all = [...document.querySelectorAll(sel)];
        const el = all.find((n) => isVis(n, true) && isEnabled(n)) || all.find((n) => isVis(n, true));
        if (!el || !(el instanceof HTMLElement) || !isEnabled(el)) return null;
        try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return {
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
        };
      })()`,
      { timeoutMs: 8000 },
    ).catch(() => null)

    if (!clickPos || typeof clickPos.x !== 'number' || clickPos.x < 0 || clickPos.y < 0) {
      return false
    }
    await dispatchLeftClick(wc, clickPos.x, clickPos.y, true)
    return true
  })
}

function getWindowZoomFactor(win: BrowserWindow): number {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return 1
  try {
    const z = win.webContents.getZoomFactor()
    return Number.isFinite(z) && z > 0 ? z : 1
  } catch {
    return 1
  }
}

export async function attachView(
  ctx: ElectronHostContext,
  opts: NativeAttachViewOptions,
): Promise<NativeActiveViewState> {
  if (ctx.disposed) throw new Error('ElectronNativeWebHost is disposed')
  const seq = ++ctx.attachSeq
  const providerId = opts.providerId ?? 'gemini'
  const handle = await ensureView(ctx, opts.key, providerId, opts.url)
  const entry = ctx.views.get(opts.key)

  if (seq !== ctx.attachSeq || ctx.disposed) {
    return {
      key: opts.key,
      target: opts.target,
      id: opts.id,
      providerId,
      visible: false,
      url: entry?.url || handle.url,
      bounds: opts.bounds,
    }
  }

  if (!entry || entry.view.webContents.isDestroyed()) {
    throw new Error(`Failed to initialize native view "${opts.key}"`)
  }

  const win = ctx.getMainWindow()
  if (ctx.activeView && ctx.activeView.key !== opts.key) {
    detachViewInternal(ctx, ctx.activeView.key)
  }

  let appliedBounds: NativeViewBounds | undefined = opts.bounds
  if (win && !win.isDestroyed()) {
    if (!entry.attached) {
      try {
        win.contentView.addChildView(entry.view)
        entry.attached = true
      } catch {
        entry.attached = true
      }
    }
    if (opts.bounds) {
      ctx.lastRawBounds = { ...opts.bounds }
      const clamped = clampBounds(opts.bounds, win.getContentBounds(), getWindowZoomFactor(win))
      entry.view.setBounds(clamped)
      appliedBounds = clamped
    } else {
      ctx.lastRawBounds = null
    }
  }

  ctx.activeView = {
    key: opts.key,
    target: opts.target,
    id: opts.id,
    providerId,
    visible: entry.attached,
    url: entry.url || handle.url,
    bounds: appliedBounds,
  }

  return { ...ctx.activeView }
}

export async function setBounds(
  ctx: ElectronHostContext,
  bounds: NativeViewBounds,
): Promise<NativeActiveViewState | null> {
  if (!ctx.activeView) return null
  const entry = ctx.views.get(ctx.activeView.key)
  const win = ctx.getMainWindow()
  if (!entry || !entry.attached || !win || win.isDestroyed() || entry.view.webContents.isDestroyed()) {
    return null
  }
  ctx.lastRawBounds = { ...bounds }
  const clamped = clampBounds(bounds, win.getContentBounds(), getWindowZoomFactor(win))
  entry.view.setBounds(clamped)
  ctx.activeView = { ...ctx.activeView, bounds: clamped }
  return { ...ctx.activeView }
}

export function reapplyBoundsForZoom(ctx: ElectronHostContext): void {
  if (!ctx.activeView || !ctx.lastRawBounds) return
  const entry = ctx.views.get(ctx.activeView.key)
  const win = ctx.getMainWindow()
  if (!entry || !entry.attached || !win || win.isDestroyed() || entry.view.webContents.isDestroyed()) {
    return
  }
  const clamped = clampBounds(ctx.lastRawBounds, win.getContentBounds(), getWindowZoomFactor(win))
  entry.view.setBounds(clamped)
  ctx.activeView = { ...ctx.activeView, bounds: clamped }
}

export async function detachView(
  ctx: ElectronHostContext,
  key?: string,
): Promise<{ detached: boolean; key?: string }> {
  ctx.attachSeq += 1
  return detachViewInternal(ctx, key)
}

export async function navigateView(
  ctx: ElectronHostContext,
  key: string,
  url: string,
): Promise<{ key: string; url: string }> {
  const entry = ctx.views.get(key)
  if (!entry || entry.view.webContents.isDestroyed()) {
    throw new Error(`Native view "${key}" is not initialized`)
  }
  const validatedUrl = assertValidNavigationUrl(url, entry.providerId)
  await loadUrlWithTimeout(entry.view.webContents, validatedUrl)
  entry.url = entry.view.webContents.getURL() || validatedUrl
  if (ctx.activeView?.key === key) {
    ctx.activeView = { ...ctx.activeView, url: entry.url }
  }
  return { key, url: entry.url }
}
