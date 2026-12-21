import { translate as uiText } from '../i18n'
import type { AgentsApi } from '../api'
import type { FileLocation } from '../../../shared/transfers'
import { showPlugin, closePlugin, applyPluginState, synchronizePluginWindows } from './windows'
import { chooseServerFolder } from './folders'
import { flushPlugins } from '../plugins'

type Event = { channel: string; payload: any }
export type WebConnectionState = {
  authenticated: boolean
  connected: boolean
  checking: boolean
  server?: { os: string; hostname: string }
  error?: string
}

const MAX_CONFLICT_ROTATIONS = 6

let csrf = ''
let connection: WebConnectionState = { authenticated: false, connected: false, checking: true }
let socket: WebSocket | undefined
let retry: ReturnType<typeof setTimeout> | undefined
let webApi: AgentsApi | undefined
let connectedBefore = false
let lastEventSeq = 0
let lastServerEpoch = ''
let reconnectAttempt = 0
let conflictRotateAttempt = 0
let reconnectInflight = false

const events = new Set<(event: Event) => void>()
const ui = new Set<(request: any) => void>()
const stateListeners = new Set<(state: WebConnectionState) => void>()
const clientIdListeners = new Set<(clientId: string) => void>()

const lifecycle =
  typeof window !== 'undefined'
    ? ((window as any).agentsDesktopLifecycle as
        | {
            ready: () => void
            onRequest: (fn: (value: any) => void) => () => void
            answer: (value: any) => void
            onVisibility: (fn: (value: any) => void) => () => void
          }
        | undefined)
    : undefined

function readStoredClientId(): string | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('aexus-bot-client') : null
  } catch {
    return null
  }
}

function writeStoredClientId(value: string): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem('aexus-bot-client', value)
    }
  } catch {
    // Ignore storage quota or sandboxed storage errors
  }
}

let clientId = readStoredClientId() ?? crypto.randomUUID()
writeStoredClientId(clientId)

export function getWebClientId(): string {
  return clientId || readStoredClientId() || ''
}

export function onWebClientIdChange(fn: (clientId: string) => void): () => void {
  clientIdListeners.add(fn)
  return () => {
    clientIdListeners.delete(fn)
  }
}

function notifyClientIdChange(nextClientId: string): void {
  for (const listener of [...clientIdListeners]) {
    try {
      listener(nextClientId)
    } catch {
      // Isolate listener errors from transport reconnect flow
    }
  }
}

export function nextEventSeqOnMessage(
  currentSeq: number,
  message: { type?: string; channel?: string; payload?: any; seq?: unknown; epoch?: unknown },
  currentEpoch = '',
): number {
  const seq = message?.seq
  if (typeof seq !== 'number' || !Number.isFinite(seq) || seq < 0) return currentSeq
  const epochChanged =
    typeof message.epoch === 'string' &&
    message.epoch.length > 0 &&
    currentEpoch.length > 0 &&
    message.epoch !== currentEpoch
  if (epochChanged) {
    return seq
  }
  if (message.type === 'ready') {
    if (seq < currentSeq) {
      // Core server restarted (new eventSeq epoch); reset client cursor to server baseline.
      return seq
    }
    return seq > currentSeq ? seq : currentSeq
  }
  if (message.channel === 'store:changed' && message.payload?.resync === true) {
    return seq
  }
  return seq > currentSeq ? seq : currentSeq
}

export function getWebTransportDebugState(): {
  lastEventSeq: number
  lastServerEpoch: string
  reconnectAttempt: number
  conflictRotateAttempt: number
  hasPendingRetry: boolean
  connected: boolean
  authenticated: boolean
  clientId: string
} {
  return {
    lastEventSeq,
    lastServerEpoch,
    reconnectAttempt,
    conflictRotateAttempt,
    hasPendingRetry: retry !== undefined,
    connected: connection.connected,
    authenticated: connection.authenticated,
    clientId,
  }
}

if (typeof window !== 'undefined') {
  ;(window as any).__aexusWebTransportDebug = getWebTransportDebugState
}

function update(patch: Partial<WebConnectionState>): void {
  const authChanged = patch.authenticated !== undefined && patch.authenticated !== connection.authenticated
  if (patch.authenticated === false) {
    lastEventSeq = 0
    lastServerEpoch = ''
  }
  connection = { ...connection, ...patch }
  if (authChanged) {
    for (const listener of events) {
      listener({ channel: 'client:authentication', payload: { authenticated: connection.authenticated } })
    }
  }
  if (patch.authenticated === false && webApi) synchronizePluginWindows([], webApi)
  for (const listener of stateListeners) listener(connection)
}

function dropLocalAuthState(extraPatch?: Partial<WebConnectionState>): void {
  csrf = ''
  lastEventSeq = 0
  lastServerEpoch = ''
  reconnectAttempt = 0
  conflictRotateAttempt = 0
  const activeSocket = socket
  socket = undefined
  try {
    activeSocket?.close()
  } catch {
    // Ignore close errors on torn-down sockets
  }
  clearTimeout(retry)
  retry = undefined
  update({ authenticated: false, connected: false, error: undefined, ...extraPatch })
}

export function onWebState(listener: (state: WebConnectionState) => void): () => void {
  stateListeners.add(listener)
  listener(connection)
  return () => {
    stateListeners.delete(listener)
  }
}

export function buildWebDownloadUrl(
  from: FileLocation | { asset?: string; path: string; [key: string]: unknown } | string | URL,
): string {
  const activeClient = getWebClientId()
  const base = typeof location !== 'undefined' ? location.href : 'http://localhost/'
  if (typeof from === 'string' || from instanceof URL) {
    const url = new URL(from instanceof URL ? from.href : from, base)
    if (activeClient) url.searchParams.set('client', activeClient)
    return url.href
  }
  const url = new URL('/api/download', base)
  url.searchParams.set('from', JSON.stringify(from))
  if (activeClient) url.searchParams.set('client', activeClient)
  return url.href
}

export async function fetchWebAuthorized(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(input instanceof URL ? input.href : input, {
    credentials: 'same-origin',
    ...init,
  })
  if (response.status === 401 && new URL(response.url, location.href).origin === location.origin) {
    // Keep the response readable for the caller. Older Core endpoints omit the error code.
    const reply = await response.clone().json().catch(() => null)
    if (!reply?.code || reply.code === 'UNAUTHENTICATED') dropLocalAuthState()
  }
  return response
}

export async function downloadWebAsset(from: {
  asset?: string
  path: string
  [key: string]: unknown
}): Promise<Uint8Array> {
  const response = await fetchWebAuthorized(buildWebDownloadUrl(from))
  if (!response.ok) {
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status })
  }
  return new Uint8Array(await response.arrayBuffer())
}

async function request(url: string, options: RequestInit = {}, canResyncCsrf = true): Promise<any> {
  const response = await fetch(url, { ...options, credentials: 'same-origin' })
  let reply: any
  try {
    reply = await response.json()
  } catch {
    if (response.status === 401 && url !== '/api/rpc') dropLocalAuthState()
    throw Error(uiText('The Core returned an invalid response'))
  }
  if (!response.ok || reply.ok === false) {
    if (
      canResyncCsrf &&
      url === '/api/rpc' &&
      options.method === 'POST' &&
      response.status === 403 &&
      reply.code === 'FORBIDDEN' &&
      /invalid csrf/i.test(reply.error)
    ) {
      // Core rejects stale tokens before dispatch. Preserve the original request ID and payload.
      const data = await request('/api/bootstrap')
      if (!connection.authenticated) throw Error(uiText('Sign in to the Core service first'))
      if (!data?.csrf) throw Error(uiText('The Core returned an invalid response'))
      csrf = data.csrf
      const refreshed = new Headers(options.headers)
      refreshed.set('x-agents-csrf', csrf)
      return request(url, { ...options, headers: refreshed }, false)
    }
    // RPC forwards provider HTTP statuses. Only Core session failures invalidate the workspace.
    if (response.status === 401 && (url !== '/api/rpc' || reply.code === 'UNAUTHENTICATED')) {
      dropLocalAuthState()
    }
    throw Object.assign(Error(reply.error ?? uiText('Request failed')), {
      code: reply.code,
      status: response.status,
    })
  }
  return reply.data
}

function dispatchIncomingEvent(item: { channel: string; payload: any; seq?: number; epoch?: string }): void {
  lastEventSeq = nextEventSeqOnMessage(lastEventSeq, item, lastServerEpoch)
  if (typeof item.epoch === 'string' && item.epoch) lastServerEpoch = item.epoch
  if (item.channel === 'plugin:windows' && webApi) synchronizePluginWindows(item.payload, webApi)
  for (const listener of events) listener(item)
}

async function probeAndConnect(): Promise<void> {
  if (reconnectInflight || !connection.authenticated) return
  if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  reconnectInflight = true
  let bootstrapOk = false
  try {
    const data = await request('/api/bootstrap')
    if (!connection.authenticated) return
    csrf = data.csrf
    update({ authenticated: true, server: data.server })
    bootstrapOk = true
  } catch {
    // 401 transitions connection.authenticated -> false in request().
    // Transient network/5xx errors keep authenticated === true and schedule backoff below.
  } finally {
    reconnectInflight = false
  }
  if (!connection.authenticated) return
  if (bootstrapOk) {
    connect()
  } else {
    scheduleReconnect()
  }
}

function scheduleReconnect(): void {
  if (!connection.authenticated) return
  clearTimeout(retry)
  const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(reconnectAttempt, 4))) + Math.floor(Math.random() * 400)
  reconnectAttempt++
  retry = setTimeout(() => {
    retry = undefined
    void probeAndConnect()
  }, delay)
}

export function reconnectWebNow(): void {
  if (!connection.authenticated || connection.connected) return
  if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) return
  clearTimeout(retry)
  retry = undefined
  reconnectAttempt = 0
  conflictRotateAttempt = 0
  void probeAndConnect()
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (connection.authenticated && !connection.connected) reconnectWebNow()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && connection.authenticated && !connection.connected) {
      reconnectWebNow()
    }
  })
  window.addEventListener('aexus:web-logout', () => {
    void logoutWeb().catch(() => {})
  })
}

function connect(): void {
  if (!connection.authenticated || socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) {
    return
  }
  const url = new URL('/api/events', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('client', clientId)
  url.searchParams.set('batch', '1')
  if (lastEventSeq > 0) url.searchParams.set('since', String(lastEventSeq))
  if (lastServerEpoch) url.searchParams.set('epoch', lastServerEpoch)
  const current = new WebSocket(url)
  socket = current
  current.onmessage = (event) => {
    let value: any
    try {
      value = JSON.parse(event.data)
    } catch {
      return
    }
    if (value.type === 'ready') {
      reconnectAttempt = 0
      conflictRotateAttempt = 0
      lastEventSeq = nextEventSeqOnMessage(lastEventSeq, value, lastServerEpoch)
      if (typeof value.epoch === 'string' && value.epoch) lastServerEpoch = value.epoch
      const reconnect = connectedBefore
      connectedBefore = true
      update({ connected: true, error: undefined })
      if (reconnect) {
        for (const listener of events) listener({ channel: 'client:connected', payload: {} })
      }
    } else if (value.type === 'events' && Array.isArray(value.events)) {
      for (const item of value.events) dispatchIncomingEvent(item)
      lastEventSeq = nextEventSeqOnMessage(lastEventSeq, value, lastServerEpoch)
      if (typeof value.epoch === 'string' && value.epoch) lastServerEpoch = value.epoch
    } else if (value.type === 'event') {
      dispatchIncomingEvent(value)
    } else if (value.type === 'ui:request') {
      for (const listener of ui) listener(value)
    }
  }
  current.onclose = (event) => {
    if (socket !== current) return
    socket = undefined
    update({ connected: false })
    if (event.code === 4001) {
      dropLocalAuthState()
      return
    }
    if (event.code === 4000) {
      if (!connection.authenticated) return
      if (conflictRotateAttempt >= MAX_CONFLICT_ROTATIONS) {
        clearTimeout(retry)
        retry = undefined
        update({
          connected: false,
          error: uiText('Unable to establish a unique Web client session. Click reconnect to retry.'),
        })
        return
      }
      clientId = crypto.randomUUID()
      writeStoredClientId(clientId)
      notifyClientIdChange(clientId)
      clearTimeout(retry)
      const delay =
        Math.min(15000, 250 * Math.pow(2, conflictRotateAttempt)) + Math.floor(Math.random() * 200)
      conflictRotateAttempt++
      reconnectAttempt++
      retry = setTimeout(() => {
        retry = undefined
        if (connection.authenticated) connect()
      }, delay)
      return
    }
    if (connection.authenticated) {
      scheduleReconnect()
    }
  }
  current.onerror = () => current.close()
}

let starting: Promise<void> | undefined
export function initializeWeb(): Promise<void> {
  return (starting ??= (async () => {
    try {
      const data = await request('/api/bootstrap')
      csrf = data.csrf
      update({ authenticated: true, checking: false, server: data.server })
      connect()
    } catch {
      dropLocalAuthState({ checking: false })
    }
  })())
}

export async function loginWeb(token: string): Promise<void> {
  clearTimeout(retry)
  retry = undefined
  reconnectAttempt = 0
  conflictRotateAttempt = 0
  const result = await request('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  csrf = result.csrf
  const data = await request('/api/bootstrap')
  update({ authenticated: true, checking: false, server: data.server, error: undefined })
  connect()
}

export async function logoutWeb(): Promise<void> {
  try {
    try {
      await flushPlugins()
    } catch {
      // Do not trap sign-out if a plugin or dirty editor fails to flush while offline.
    }
    try {
      await request('/api/logout', { method: 'POST', headers: headers(), body: '{}' })
    } catch {
      // Local auth state is still cleared in finally when server is unreachable.
    }
  } finally {
    dropLocalAuthState()
  }
}

const headers = () => ({
  'content-type': 'application/json',
  'x-agents-csrf': csrf,
  'x-agents-client': clientId,
  'x-request-id': crypto.randomUUID(),
})

export function createWebApi(): AgentsApi {
  const api: AgentsApi = {
    mode: 'web',
    get platform() {
      return connection.server?.os as 'macos' | 'linux' | 'windows' | undefined
    },
    filePath: () => '',
    rendererReady: () => lifecycle?.ready(),
    async snapshot(cmd, args, base) {
      if (!connection.authenticated) throw Error(uiText('Sign in to the Core service first'))
      try {
        return await request('/api/rpc', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ cmd, args, snapshot: { version: 1, base } }),
        })
      } catch (error) {
        if (error instanceof TypeError) {
          throw Error(uiText('Connection lost. The outcome is unknown; check task status before resubmitting.'))
        }
        throw error
      }
    },
    async call(cmd, args) {
      if (!connection.authenticated) throw Error(uiText('Sign in to the Core service first'))
      if (
        !connection.connected &&
        ((cmd.startsWith('view.') && !['view.get', 'view.list'].includes(cmd)) ||
          ['plugin.open', 'plugin.dismiss'].includes(cmd))
      ) {
        throw Error(uiText('Reconnect to Core before changing views. Your current input is retained.'))
      }
      if (cmd === 'workspace.choose') return (await chooseServerFolder(api, String(args?.path ?? ''))) as any
      if (cmd === 'plugin.dismiss') await closePlugin(String(args?.id), false)
      let result: any
      try {
        result = await request('/api/rpc', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ cmd, args }),
        })
      } catch (error) {
        if (error instanceof TypeError) {
          throw Error(uiText('Connection lost. The outcome is unknown; check task status before resubmitting.'))
        }
        throw error
      }
      if (cmd === 'plugin.open') showPlugin(result, api)
      if (cmd === 'plugin.dismiss') await closePlugin(String(args?.id), true)
      if (cmd === 'plugin.place' || cmd === 'plugin.mode') applyPluginState([result])
      return result
    },
    onEvent: (handler) => {
      events.add(handler)
      const off = lifecycle?.onVisibility(handler)
      return () => {
        events.delete(handler)
        off?.()
      }
    },
    onUiRequest: (handler) => {
      ui.add(handler)
      const off = lifecycle?.onRequest(handler)
      return () => {
        ui.delete(handler)
        off?.()
      }
    },
    answerUi: (answer) => {
      if (answer.id.startsWith('native:')) {
        lifecycle?.answer(answer)
        return
      }
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ui:response', ...answer }))
    },
    async openExternal(value) {
      const url = new URL(value)
      if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) {
        throw Error('Only HTTP(S) or mailto links are supported')
      }
      window.open(url.href, '_blank', 'noopener,noreferrer')
    },
  }
  webApi = api
  return api
}
