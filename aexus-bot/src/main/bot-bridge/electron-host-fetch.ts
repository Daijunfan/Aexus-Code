import { randomUUID } from 'node:crypto'
import {
  clearViewNetworkTracking,
  closeAllWebSocketsOnView,
  detachDebuggerSync,
  enqueueTapOp,
  ensureDebuggerAttached,
  injectFetchStreamTap,
  maybeReleaseDebugger,
} from './electron-host-debugger'
import {
  headersToRecord,
  NET_STREAM_BINDING_NAME,
  raceWithTimeout,
  toFetchBody,
  WS_BINDING_NAME,
  type ElectronHostContext,
} from './electron-host-policy'
import { executeJsWithGuard, sendDebuggerCommandWithTimeout } from './electron-host-runtime'
import type {
  NativeBinaryFetchResponse,
  NativeFetchInit,
  NativeFetchResponse,
  NativeNetworkTapEvent,
  NativeNetworkTapFilter,
  NativeStreamResponseMeta,
  NativeWebSocketCallbacks,
  NativeWebSocketHandle,
  NativeWebSocketOptions,
} from './native-host'

export {
  clearViewNetworkTracking,
  closeAllWebSocketsOnView,
  detachDebuggerSync,
  ensureDebuggerAttached,
  injectFetchStreamTap,
  maybeReleaseDebugger,
}

export async function executeInSubframes<T = unknown>(
  ctx: ElectronHostContext,
  key: string,
  filter: { urlIncludes?: string; origin?: string },
  script: string,
): Promise<Array<{ url: string; result: T }>> {
  const entry = ctx.views.get(key)
  if (!entry || entry.view.webContents.isDestroyed()) return []
  const mainFrame = entry.view.webContents.mainFrame
  const frames = Array.isArray(mainFrame?.framesInSubtree) ? mainFrame.framesInSubtree : []
  const out: Array<{ url: string; result: T }> = []
  for (const frame of frames) {
    if (!frame || frame === mainFrame) continue
    const frameUrl = typeof frame.url === 'string' ? frame.url : ''
    if (!frameUrl || frameUrl === 'about:blank') continue
    if (filter.urlIncludes && !frameUrl.includes(filter.urlIncludes)) continue
    if (filter.origin) {
      try {
        if (new URL(frameUrl).origin !== filter.origin) continue
      } catch {
        continue
      }
    }
    try {
      const result = (await raceWithTimeout(
        frame.executeJavaScript(script, true) as Promise<T>,
        6000,
        () => {
          throw new Error('Subframe executeJavaScript timed out')
        },
      )) as T
      if (result !== null && result !== undefined) {
        out.push({ url: frameUrl, result })
      }
    } catch {
      // Ignore detached or cross-origin frames that disappear mid-inspection.
    }
  }
  return out
}

async function runSessionFetch<T>(
  ctx: ElectronHostContext,
  providerId: string,
  url: string,
  init: NativeFetchInit | undefined,
  readBody: (response: Response) => Promise<T>,
): Promise<{
  ok: boolean
  status: number
  statusText: string
  url: string
  headers: Record<string, string>
  payload: T
}> {
  const configured = await ctx.getConfiguredSession(providerId)
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  if (init?.timeoutMs && init.timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), init.timeoutMs)
    timer.unref?.()
  }
  try {
    const response = await configured.session.fetch(url, {
      method: init?.method ?? 'GET',
      headers: init?.headers,
      body: toFetchBody(init?.body),
      credentials: init?.credentials ?? 'include',
      redirect: init?.redirect ?? 'follow',
      signal: controller.signal,
    })
    try {
      init?.onResponseHeaders?.()
    } catch {
      /* non-fatal */
    }
    const payload = await readBody(response)
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      url: response.url || url,
      headers: headersToRecord(response.headers),
      payload,
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function fetchInSession(
  ctx: ElectronHostContext,
  providerId: string,
  url: string,
  init?: NativeFetchInit,
): Promise<NativeFetchResponse> {
  const res = await runSessionFetch(ctx, providerId, url, init, (r) => r.text())
  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    url: res.url,
    headers: res.headers,
    bodyText: res.payload,
  }
}

export async function fetchBinaryInSession(
  ctx: ElectronHostContext,
  providerId: string,
  url: string,
  init?: NativeFetchInit,
): Promise<NativeBinaryFetchResponse> {
  const res = await runSessionFetch(ctx, providerId, url, init, async (r) => new Uint8Array(await r.arrayBuffer()))
  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    url: res.url,
    headers: res.headers,
    data: res.payload,
  }
}

export async function streamFetchInSession(
  ctx: ElectronHostContext,
  providerId: string,
  url: string,
  init: NativeFetchInit | undefined,
  onChunk: (chunk: string | Uint8Array) => void,
  signal?: AbortSignal,
): Promise<NativeStreamResponseMeta> {
  const configured = await ctx.getConfiguredSession(providerId)
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined

  const onExternalAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  if (init?.timeoutMs && init.timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), init.timeoutMs)
  }

  try {
    const response = await configured.session.fetch(url, {
      method: init?.method ?? 'GET',
      headers: init?.headers,
      body: toFetchBody(init?.body),
      credentials: init?.credentials ?? 'include',
      redirect: init?.redirect ?? 'follow',
      signal: controller.signal,
    })
    try {
      init?.onResponseHeaders?.()
    } catch {
      /* non-fatal */
    }

    const meta: NativeStreamResponseMeta = {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      url: response.url || url,
      headers: headersToRecord(response.headers),
    }

    const body = response.body
    if (!response.ok) {
      if (body) {
        try {
          const reader = body.getReader()
          const decoder = new TextDecoder()
          let snippet = ''
          const readDeadline = Date.now() + 1500
          while (snippet.length < 4096 && Date.now() < readDeadline) {
            const { done, value } = await raceWithTimeout(
              reader.read(),
              Math.max(50, readDeadline - Date.now()),
              () => ({ done: true as const, value: undefined }),
            )
            if (done || !value) break
            snippet += decoder.decode(value, { stream: true })
          }
          meta.errorBodyText = snippet.slice(0, 4096)
          await reader.cancel().catch(() => {})
          reader.releaseLock()
        } catch {
          await body.cancel().catch(() => {})
        }
      }
      return meta
    }

    if (body) {
      const reader = body.getReader()
      let onAbortCancel: (() => void) | null = null
      const abortPromise = new Promise<{ done: true; value: undefined }>((resolve) => {
        onAbortCancel = () => {
          void reader.cancel().catch(() => {})
          resolve({ done: true, value: undefined })
        }
        if (controller.signal.aborted) {
          onAbortCancel()
        } else {
          controller.signal.addEventListener('abort', onAbortCancel, { once: true })
        }
      })
      try {
        while (true) {
          if (controller.signal.aborted) {
            await reader.cancel().catch(() => {})
            break
          }
          const { done, value } = await Promise.race([reader.read(), abortPromise])
          if (done || controller.signal.aborted) break
          if (value && value.byteLength > 0) {
            onChunk(value)
          }
        }
      } finally {
        if (onAbortCancel) controller.signal.removeEventListener('abort', onAbortCancel)
        reader.releaseLock()
      }
    }

    return meta
  } finally {
    if (timer) clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onExternalAbort)
  }
}

export async function openWebSocketInView(
  ctx: ElectronHostContext,
  key: string,
  url: string,
  options: NativeWebSocketOptions | undefined,
  callbacks: NativeWebSocketCallbacks,
): Promise<NativeWebSocketHandle> {
  const entry = ctx.views.get(key)
  if (!entry || entry.view.webContents.isDestroyed()) {
    throw new Error(`Native view "${key}" is not initialized`)
  }

  const wc = entry.view.webContents
  const wsId = `ws_${randomUUID()}`
  entry.webSockets.set(wsId, { id: wsId, callbacks: {} })

  const bindingJson = JSON.stringify(WS_BINDING_NAME)
  const protocolsJson = JSON.stringify(options?.protocols ?? [])
  const openScript = `(() => {
    const store = (window.__aexusNativeWsMap = window.__aexusNativeWsMap || new Map());
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const bindingName = ${bindingJson};
    const emit = (payload) => {
      try {
        if (typeof window[bindingName] === 'function') {
          window[bindingName](JSON.stringify(payload));
        }
      } catch {}
    };
    const id = ${JSON.stringify(wsId)};
    const protocols = ${protocolsJson};
    const ws = protocols.length > 0 ? new WebSocket(${JSON.stringify(url)}, protocols) : new WebSocket(${JSON.stringify(url)});
    ws.binaryType = 'arraybuffer';
    store.set(id, ws);
    ws.addEventListener('open', () => emit({ id, type: 'open' }));
    ws.addEventListener('message', (ev) => {
      try {
        let text = '';
        if (typeof ev.data === 'string') text = ev.data;
        else if (ev.data instanceof ArrayBuffer) text = decoder.decode(ev.data);
        else if (ArrayBuffer.isView(ev.data)) text = decoder.decode(ev.data);
        else text = String(ev.data ?? '');
        emit({ id, type: 'message', data: text });
      } catch (err) {
        emit({ id, type: 'error', error: String(err) });
      }
    });
    ws.addEventListener('error', () => emit({ id, type: 'error', error: 'WebSocket connection error' }));
    ws.addEventListener('close', (ev) => {
      store.delete(id);
      emit({ id, type: 'close', code: ev.code, reason: ev.reason || '' });
    });
    return true;
  })()`

  try {
    ensureDebuggerAttached(entry)
    if (!entry.wsBridgeReady) {
      await sendDebuggerCommandWithTimeout(wc, 'Runtime.enable', undefined, 8000)
      await sendDebuggerCommandWithTimeout(wc, 'Runtime.addBinding', { name: WS_BINDING_NAME }, 8000)
      if (wc.isDestroyed() || !entry.debuggerAttached) {
        throw new Error(`Debugger detached during WebSocket bridge setup on view "${key}"`)
      }
      entry.wsBridgeReady = true
    }
    if (wc.isDestroyed() || !entry.webSockets.has(wsId)) {
      throw new Error(`Native view "${key}" closed during WebSocket setup`)
    }
    entry.webSockets.set(wsId, { id: wsId, callbacks })
    await executeJsWithGuard(wc, openScript, { timeoutMs: 10_000 })
  } catch (err) {
    entry.webSockets.delete(wsId)
    maybeReleaseDebugger(entry)
    throw err
  }

  return {
    id: wsId,
    send: async (data: string | Uint8Array) => {
      if (wc.isDestroyed()) throw new Error('WebSocket view is destroyed')
      if (typeof data === 'string') {
        await executeJsWithGuard(
          wc,
          `(() => {
            const ws = window.__aexusNativeWsMap?.get(${JSON.stringify(wsId)});
            if (!ws || ws.readyState !== 1) throw new Error('WebSocket is not open');
            ws.send(${JSON.stringify(data)});
          })()`,
          { timeoutMs: 10_000 },
        )
      } else {
        const b64 = Buffer.from(data).toString('base64')
        await executeJsWithGuard(
          wc,
          `(() => {
            const ws = window.__aexusNativeWsMap?.get(${JSON.stringify(wsId)});
            if (!ws || ws.readyState !== 1) throw new Error('WebSocket is not open');
            const bin = atob(${JSON.stringify(b64)});
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            ws.send(bytes);
          })()`,
          { timeoutMs: 10_000 },
        )
      }
    },
    close: async (code?: number, reason?: string) => {
      entry.webSockets.delete(wsId)
      if (!wc.isDestroyed()) {
        const safeCode = typeof code === 'number' && Number.isInteger(code) ? code : 1000
        await executeJsWithGuard(
          wc,
          `(() => {
            const store = window.__aexusNativeWsMap;
            const ws = store?.get(${JSON.stringify(wsId)});
            if (ws) {
              store.delete(${JSON.stringify(wsId)});
              try { ws.close(${JSON.stringify(safeCode)}, ${JSON.stringify(String(reason ?? ''))}); } catch {}
            }
          })()`,
          { timeoutMs: 5000 },
        ).catch(() => {})
      }
      maybeReleaseDebugger(entry)
    },
  }
}

const PENDING_TAP_SENTINEL = '\0__aexus_pending_tap_setup__'
const noopTapEvent = (): void => {}

export async function installNetworkTap(
  ctx: ElectronHostContext,
  key: string,
  filter: NativeNetworkTapFilter,
  onEvent: (event: NativeNetworkTapEvent) => void,
): Promise<() => void> {
  const entry = ctx.views.get(key)
  if (!entry || entry.view.webContents.isDestroyed()) {
    throw new Error(`Native view "${key}" is not initialized`)
  }
  const wc = entry.view.webContents
  const tapId = `tap_${randomUUID()}`

  await enqueueTapOp(entry, async () => {
    if (wc.isDestroyed()) {
      throw new Error(`Native view "${key}" is destroyed`)
    }
    const hadActiveTaps = entry.taps.size > 0
    entry.taps.set(tapId, {
      id: tapId,
      filter: { urlPatterns: [PENDING_TAP_SENTINEL] },
      onEvent: noopTapEvent,
    })
    let enabledNetworkNow = false
    try {
      ensureDebuggerAttached(entry)
      enabledNetworkNow = !entry.networkEnabled
      if (!entry.networkEnabled) {
        await sendDebuggerCommandWithTimeout(wc, 'Network.enable', undefined, 8000)
        if (wc.isDestroyed() || !entry.debuggerAttached) {
          throw new Error(`Debugger detached during Network.enable on view "${key}"`)
        }
        entry.networkEnabled = true
      }

      if (!entry.streamTapBindingReady) {
        await sendDebuggerCommandWithTimeout(wc, 'Runtime.enable', undefined, 8000)
        await sendDebuggerCommandWithTimeout(
          wc,
          'Runtime.addBinding',
          { name: NET_STREAM_BINDING_NAME },
          8000,
        )
        if (wc.isDestroyed() || !entry.debuggerAttached) {
          throw new Error(`Debugger detached during Runtime.addBinding on view "${key}"`)
        }
        entry.streamTapBindingReady = true
      }

      if (!entry.streamTapInjected) {
        await injectFetchStreamTap(entry).catch(() => {})
      } else if (!wc.isDestroyed()) {
        await executeJsWithGuard(wc, 'window.__aexusNetStreamTapActive = true', {
          timeoutMs: 5000,
        }).catch(() => {})
      }

      if (wc.isDestroyed() || !entry.taps.has(tapId)) {
        throw new Error(`Native view "${key}" was destroyed during tap setup`)
      }
      if (!entry.debuggerAttached || !wc.debugger.isAttached()) {
        throw new Error(`Debugger detached during tap setup on view "${key}"`)
      }

      if (!hadActiveTaps) {
        entry.activeTapStreamsByUrl.clear()
        entry.recentTapUrls.clear()
      }
      entry.taps.set(tapId, { id: tapId, filter, onEvent })
    } catch (err) {
      entry.taps.delete(tapId)
      try {
        if (enabledNetworkNow && entry.networkEnabled && entry.taps.size === 0) {
          entry.networkEnabled = false
          if (!wc.isDestroyed() && entry.debuggerAttached && wc.debugger.isAttached()) {
            await sendDebuggerCommandWithTimeout(wc, 'Network.disable', undefined, 3000).catch(() => {})
          }
        }
      } finally {
        maybeReleaseDebugger(entry)
      }
      throw err
    }
  })

  let removed = false
  return () => {
    if (removed) return
    removed = true
    entry.taps.delete(tapId)
    void enqueueTapOp(entry, async () => {
      if (entry.taps.size > 0) return
      try {
        entry.activeTapStreamsByUrl.clear()
        entry.recentTapUrls.clear()
        if (!wc.isDestroyed()) {
          await executeJsWithGuard(wc, 'window.__aexusNetStreamTapActive = false', {
            timeoutMs: 2000,
          }).catch(() => {})
        }
        if (!wc.isDestroyed() && entry.networkEnabled && entry.debuggerAttached && wc.debugger.isAttached()) {
          entry.networkEnabled = false
          await sendDebuggerCommandWithTimeout(wc, 'Network.disable', undefined, 3000).catch(() => {})
        } else {
          entry.networkEnabled = false
        }
      } finally {
        maybeReleaseDebugger(entry)
      }
    }).catch(() => {})
  }
}
