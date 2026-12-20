import {
  matchesUrlPatterns,
  MAX_RECENT_TAP_URLS,
  MAX_TRACKED_REQUESTS,
  MAX_TRACKED_WS_URLS,
  NET_STREAM_BINDING_NAME,
  RECENT_TAP_TTL_MS,
  sanitizeHeaders,
  WS_BINDING_NAME,
  type ManagedView,
} from './electron-host-policy'
import { buildFetchStreamTapScript, executeJsWithGuard } from './electron-host-runtime'
import type { NativeNetworkTapEvent } from './native-host'

export function clearViewNetworkTracking(entry: ManagedView): void {
  entry.requestsById.clear()
  entry.wsUrlsById.clear()
  entry.activeTapStreamsByUrl.clear()
  entry.recentTapUrls.clear()
}

export function recordRecentTapUrl(entry: ManagedView, url: string, now = Date.now()): void {
  entry.recentTapUrls.delete(url)
  entry.recentTapUrls.set(url, now)
  for (const [k, ts] of entry.recentTapUrls) {
    if (now - ts > RECENT_TAP_TTL_MS || entry.recentTapUrls.size > MAX_RECENT_TAP_URLS) {
      entry.recentTapUrls.delete(k)
    } else {
      break
    }
  }
}

export function recordWsUrl(entry: ManagedView, requestId: string, wsUrl: string): void {
  entry.wsUrlsById.delete(requestId)
  entry.wsUrlsById.set(requestId, wsUrl)
  while (entry.wsUrlsById.size > MAX_TRACKED_WS_URLS) {
    const oldest = entry.wsUrlsById.keys().next().value
    if (oldest === undefined) break
    entry.wsUrlsById.delete(oldest)
  }
}

export function enqueueTapOp<T>(entry: ManagedView, work: () => Promise<T>): Promise<T> {
  const next = entry.tapQueue.catch(() => {}).then(work)
  entry.tapQueue = next
  return next
}

export function detachDebuggerSync(entry: ManagedView): void {
  const wc = entry.view.webContents
  if (wc.isDestroyed()) {
    entry.debuggerAttached = false
    entry.networkEnabled = false
    entry.wsBridgeReady = false
    entry.streamTapBindingReady = false
    entry.debuggerListener = undefined
    entry.detachListener = undefined
    return
  }
  if (entry.detachListener) {
    wc.debugger.removeListener('detach', entry.detachListener)
    entry.detachListener = undefined
  }
  if (entry.debuggerListener) {
    wc.debugger.removeListener('message', entry.debuggerListener)
    entry.debuggerListener = undefined
  }
  try {
    if (wc.debugger.isAttached()) wc.debugger.detach()
  } catch {
    // Ignore detach race during teardown.
  }
  entry.debuggerAttached = false
  entry.focusEmulationHeld = 0
  entry.networkEnabled = false
  entry.wsBridgeReady = false
  entry.streamTapBindingReady = false
}

export function maybeReleaseDebugger(entry: ManagedView): void {
  if (entry.taps.size > 0 || entry.webSockets.size > 0 || entry.focusEmulationHeld > 0) return
  if (!entry.debuggerAttached) return
  detachDebuggerSync(entry)
}

export function closeAllWebSocketsOnView(entry: ManagedView, code: number, reason: string): void {
  if (entry.webSockets.size === 0) return
  const active = [...entry.webSockets.values()]
  entry.webSockets.clear()
  for (const ws of active) {
    try {
      ws.callbacks.onClose?.(code, reason)
    } catch {
      // Never allow a consumer close handler to disrupt view cleanup.
    }
  }
  maybeReleaseDebugger(entry)
}

export async function injectFetchStreamTap(entry: ManagedView): Promise<void> {
  const wc = entry.view.webContents
  if (wc.isDestroyed()) return
  await executeJsWithGuard(wc, buildFetchStreamTapScript(), { timeoutMs: 8000 })
  entry.streamTapInjected = true
}

function dispatchTapEvent(entry: ManagedView, tapEvent: NativeNetworkTapEvent): void {
  if (entry.taps.size === 0) return
  for (const tap of entry.taps.values()) {
    if (!matchesUrlPatterns(tapEvent.url, tap.filter.urlPatterns)) continue
    if (tap.filter.methods && tap.filter.methods.length > 0) {
      if (!tapEvent.method) continue
      const upper = tapEvent.method.toUpperCase()
      if (!tap.filter.methods.some((m) => m.toUpperCase() === upper)) continue
    }
    try {
      tap.onEvent(tapEvent)
    } catch {
      // Never allow a single tap consumer error to break debugger dispatch.
    }
  }
}

export function ensureDebuggerAttached(entry: ManagedView): void {
  const wc = entry.view.webContents
  if (wc.isDestroyed()) throw new Error(`Native view "${entry.key}" is destroyed`)
  if (entry.debuggerAttached) return

  try {
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3')
    }
    entry.debuggerAttached = true
  } catch (err) {
    throw new Error(
      `Failed to attach internal debugger on view "${entry.key}": ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const listener = (_event: Electron.Event, method: string, params: Record<string, unknown>) => {
    if (method === 'Runtime.bindingCalled') {
      const bindingName = typeof params.name === 'string' ? params.name : ''
      const payloadStr = typeof params.payload === 'string' ? params.payload : ''
      if (!payloadStr) return

      if (bindingName === WS_BINDING_NAME) {
        try {
          const msg = JSON.parse(payloadStr) as {
            id?: string
            type?: 'open' | 'message' | 'error' | 'close'
            data?: string
            error?: string
            code?: number
            reason?: string
          }
          if (!msg.id) return
          const wsEntry = entry.webSockets.get(msg.id)
          if (!wsEntry) return
          if (msg.type === 'open') wsEntry.callbacks.onOpen?.()
          else if (msg.type === 'message') wsEntry.callbacks.onMessage?.(msg.data ?? '')
          else if (msg.type === 'error') wsEntry.callbacks.onError?.(msg.error ?? 'WebSocket error')
          else if (msg.type === 'close') {
            entry.webSockets.delete(msg.id)
            wsEntry.callbacks.onClose?.(typeof msg.code === 'number' ? msg.code : 1000, msg.reason ?? '')
            maybeReleaseDebugger(entry)
          }
        } catch {
          // Ignore malformed bridge frames.
        }
        return
      }

      if (bindingName === NET_STREAM_BINDING_NAME) {
        if (entry.taps.size === 0) return
        try {
          const msg = JSON.parse(payloadStr) as {
            type?: 'start' | 'chunk' | 'finished' | 'failed'
            requestId?: string
            url?: string
            method?: string
            status?: number
            chunk?: string
            error?: string
          }
          if (!msg.url || !msg.type) return
          const reqKey = msg.requestId || `anon_${msg.url}`
          if (msg.type === 'start' || (msg.type === 'chunk' && msg.chunk)) {
            let set = entry.activeTapStreamsByUrl.get(msg.url)
            if (!set) {
              set = new Set()
              entry.activeTapStreamsByUrl.set(msg.url, set)
            }
            set.add(reqKey)
            recordRecentTapUrl(entry, msg.url)
            if (msg.type === 'start') return
          } else if (msg.type === 'finished' || msg.type === 'failed') {
            const set = entry.activeTapStreamsByUrl.get(msg.url)
            if (set) {
              set.delete(reqKey)
              if (set.size === 0) entry.activeTapStreamsByUrl.delete(msg.url)
            }
            recordRecentTapUrl(entry, msg.url)
          }
          dispatchTapEvent(entry, {
            key: entry.key,
            providerId: entry.providerId,
            kind: msg.type,
            requestId: msg.requestId,
            url: msg.url,
            method: msg.method,
            status: msg.status,
            chunk: msg.chunk,
            bodySnippet: msg.chunk ? msg.chunk.slice(0, 4096) : msg.error,
            error: msg.error,
            timestamp: Date.now(),
          })
        } catch {
          // Ignore malformed stream tap frames.
        }
        return
      }
      return
    }

    if (entry.taps.size === 0) return

    const now = Date.now()
    const requestId = typeof params.requestId === 'string' ? params.requestId : undefined
    let tapEvent: NativeNetworkTapEvent | null = null

    if (method === 'Network.requestWillBeSent') {
      const req = params.request as { url?: string; method?: string; headers?: unknown } | undefined
      if (req?.url) {
        if (requestId) {
          if (entry.requestsById.size >= MAX_TRACKED_REQUESTS) {
            const firstKey = entry.requestsById.keys().next().value
            if (firstKey !== undefined) entry.requestsById.delete(firstKey)
          }
          entry.requestsById.set(requestId, { url: req.url, method: req.method })
        }
        tapEvent = {
          key: entry.key,
          providerId: entry.providerId,
          kind: 'request',
          requestId,
          url: req.url,
          method: req.method,
          headers: sanitizeHeaders(req.headers),
          timestamp: now,
        }
      }
    } else if (method === 'Network.responseReceived') {
      const res = params.response as { url?: string; status?: number; headers?: unknown } | undefined
      const tracked = requestId ? entry.requestsById.get(requestId) : undefined
      const targetUrl = res?.url || tracked?.url
      if (targetUrl) {
        tapEvent = {
          key: entry.key,
          providerId: entry.providerId,
          kind: 'response',
          requestId,
          url: targetUrl,
          method: tracked?.method,
          status: res?.status,
          headers: sanitizeHeaders(res?.headers),
          timestamp: now,
        }
      }
    } else if (method === 'Network.loadingFinished') {
      const tracked = requestId ? entry.requestsById.get(requestId) : undefined
      if (requestId) entry.requestsById.delete(requestId)
      if (tracked?.url) {
        const hasActiveTap = (entry.activeTapStreamsByUrl.get(tracked.url)?.size ?? 0) > 0
        const recentTapAt = entry.recentTapUrls.get(tracked.url) ?? 0
        const recentlyTapped = hasActiveTap || Date.now() - recentTapAt < 2500
        const matchesPostTap =
          tracked.method?.toUpperCase() === 'POST' &&
          !recentlyTapped &&
          [...entry.taps.values()].some((tap) => matchesUrlPatterns(tracked.url, tap.filter.urlPatterns))
        if (matchesPostTap && requestId && !wc.isDestroyed() && entry.debuggerAttached) {
          void wc.debugger
            .sendCommand('Network.getResponseBody', { requestId })
            .then((res: { body?: string; base64Encoded?: boolean } | undefined) => {
              const stillUntapped =
                (entry.activeTapStreamsByUrl.get(tracked.url)?.size ?? 0) === 0 &&
                Date.now() - (entry.recentTapUrls.get(tracked.url) ?? 0) >= 2500
              if (stillUntapped && res && typeof res.body === 'string' && res.body && !res.base64Encoded) {
                dispatchTapEvent(entry, {
                  key: entry.key,
                  providerId: entry.providerId,
                  kind: 'chunk',
                  requestId: `cdp_${requestId}`,
                  url: tracked.url,
                  method: tracked.method,
                  chunk: res.body,
                  bodySnippet: res.body.slice(0, 4096),
                  timestamp: Date.now(),
                })
              }
            })
            .catch(() => {})
            .finally(() => {
              if ((entry.activeTapStreamsByUrl.get(tracked.url)?.size ?? 0) === 0) {
                dispatchTapEvent(entry, {
                  key: entry.key,
                  providerId: entry.providerId,
                  kind: 'finished',
                  requestId: `cdp_${requestId}`,
                  url: tracked.url,
                  method: tracked.method,
                  timestamp: Date.now(),
                })
              }
            })
        } else if (!hasActiveTap) {
          tapEvent = {
            key: entry.key,
            providerId: entry.providerId,
            kind: 'finished',
            requestId,
            url: tracked.url,
            method: tracked.method,
            timestamp: now,
          }
        }
      }
    } else if (method === 'Network.loadingFailed') {
      const tracked = requestId ? entry.requestsById.get(requestId) : undefined
      if (requestId) {
        entry.requestsById.delete(requestId)
        entry.wsUrlsById.delete(requestId)
      }
      const errorText = typeof params.errorText === 'string' ? params.errorText : 'Network loading failed'
      tapEvent = {
        key: entry.key,
        providerId: entry.providerId,
        kind: 'failed',
        requestId,
        url: tracked?.url ?? entry.url,
        method: tracked?.method,
        bodySnippet: errorText,
        error: errorText,
        timestamp: now,
      }
    } else if (method === 'Network.webSocketCreated') {
      const wsUrl = typeof params.url === 'string' ? params.url : ''
      if (requestId && wsUrl) {
        recordWsUrl(entry, requestId, wsUrl)
        tapEvent = {
          key: entry.key,
          providerId: entry.providerId,
          kind: 'ws_open',
          requestId,
          url: wsUrl,
          timestamp: now,
        }
      }
    } else if (method === 'Network.webSocketFrameReceived') {
      const resp = params.response as { payloadData?: string } | undefined
      const payload = typeof resp?.payloadData === 'string' ? resp.payloadData : undefined
      const wsUrl = (requestId && entry.wsUrlsById.get(requestId)) || entry.url
      tapEvent = {
        key: entry.key,
        providerId: entry.providerId,
        kind: 'ws_frame',
        requestId,
        url: wsUrl,
        chunk: payload,
        bodySnippet: payload ? payload.slice(0, 4096) : undefined,
        timestamp: now,
      }
    } else if (method === 'Network.webSocketClosed') {
      const wsUrl = (requestId && entry.wsUrlsById.get(requestId)) || entry.url
      if (requestId) entry.wsUrlsById.delete(requestId)
      tapEvent = {
        key: entry.key,
        providerId: entry.providerId,
        kind: 'ws_close',
        requestId,
        url: wsUrl,
        timestamp: now,
      }
    }

    if (tapEvent) {
      dispatchTapEvent(entry, tapEvent)
    }
  }

  const detachListener = () => {
    entry.debuggerAttached = false
    entry.focusEmulationHeld = 0
    entry.networkEnabled = false
    entry.wsBridgeReady = false
    entry.streamTapBindingReady = false
    if (!wc.isDestroyed() && entry.debuggerListener) {
      wc.debugger.removeListener('message', entry.debuggerListener)
    }
    entry.debuggerListener = undefined
    entry.detachListener = undefined
  }

  entry.debuggerListener = listener
  entry.detachListener = detachListener
  wc.debugger.on('message', listener)
  wc.debugger.once('detach', detachListener)
}
