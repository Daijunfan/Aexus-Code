import path from 'node:path'
import { DEFAULT_APP_HOME } from '../../shared/core-paths'

export function isUsingIsolatedTestHome(): boolean {
  if (process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS === '1') return true
  const envHome = process.env.AEXUS_BOT_HOME?.trim()
  if (!envHome) return false
  try {
    return path.resolve(envHome) !== path.resolve(DEFAULT_APP_HOME)
  } catch {
    return true
  }
}

export type NativeProviderKey = 'dots' | 'grokbot' | 'chatgpt' | 'grok'

export type NativeAuthState =
  | 'ready'
  | 'login_required'
  | 'challenge_required'
  | 'unavailable'
  | 'unknown'

export type NativeAuthStatus = {
  providerId: string
  authenticated: boolean
  state: NativeAuthState
  accountLabel?: string
  email?: string
  url?: string
  proxyActive?: boolean
  checkedAt: string
  detail?: string
}

export type NativeFetchInit = {
  method?: string
  headers?: Record<string, string>
  body?: string | Uint8Array
  credentials?: 'include' | 'same-origin' | 'omit'
  redirect?: 'follow' | 'error' | 'manual'
  timeoutMs?: number
  /** Invoked as soon as HTTP response headers arrive (before streaming body completes). */
  onResponseHeaders?: () => void
}

export type NativeFetchResponse = {
  ok: boolean
  status: number
  statusText: string
  url: string
  headers: Record<string, string>
  bodyText: string
}

export type NativeBinaryFetchResponse = {
  ok: boolean
  status: number
  statusText?: string
  url?: string
  headers: Record<string, string>
  data: Uint8Array
}

export type NativeStreamResponseMeta = {
  ok: boolean
  status: number
  statusText: string
  url: string
  headers: Record<string, string>
  errorBodyText?: string
}

export type NativeViewBounds = {
  x: number
  y: number
  width: number
  height: number
}

export type NativeViewHandle = {
  key: string
  providerId: string
  url: string
  partition: string
  attached: boolean
  createdAt: string
}

export type NativeActiveViewState = {
  key: string
  target: 'web' | 'bot'
  id: string
  providerId?: string
  visible: boolean
  url?: string
  bounds?: NativeViewBounds
}

export type NativeNetworkTapFilter = {
  urlPatterns?: string[]
  methods?: string[]
}

export type NativeNetworkTapEventKind =
  | 'request'
  | 'response'
  | 'chunk'
  | 'finished'
  | 'failed'
  | 'ws_open'
  | 'ws_frame'
  | 'ws_close'
  | 'ws-frame'
  | 'error'

export type NativeNetworkTapEvent = {
  key: string
  providerId: string
  kind: NativeNetworkTapEventKind
  requestId?: string
  url: string
  method?: string
  status?: number
  headers?: Record<string, string>
  chunk?: string
  bodySnippet?: string
  error?: string
  timestamp: number
}

export type NativeWebSocketOptions = {
  protocols?: string[]
  headers?: Record<string, string>
}

export type NativeWebSocketCallbacks = {
  onOpen?: () => void
  onMessage?: (data: string) => void
  onError?: (error: string) => void
  onClose?: (code: number, reason: string) => void
}

export type NativeWebSocketHandle = {
  id: string
  send(data: string | Uint8Array): Promise<void>
  close(code?: number, reason?: string): Promise<void>
}

export type NativeCookie = {
  name: string
  value: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  expirationDate?: number
}

export type NativeImportCookie = {
  name: string
  value: string
  domain: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  sameSite?: string
  expirationDate?: number
  hostOnly?: boolean
  session?: boolean
}

export type NativeAttachViewOptions = {
  key: string
  target: 'web' | 'bot'
  id: string
  providerId?: string
  url?: string
  bounds?: NativeViewBounds
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

const ALLOWED_OAUTH_DOMAINS = [
  'accounts.google.com',
  'google.com',
  'googleusercontent.com',
  'auth.openai.com',
  'auth0.openai.com',
  'accounts.x.ai',
  'authenticator.cursor.sh',
  'workos.com',
  'authkit.app',
  'appleid.apple.com',
  'github.com',
  'login.microsoftonline.com',
  'login.live.com',
  'bytedance.com',
  'douyin.com',
  'aliyun.com',
  'taobao.com',
  'alicdn.com',
  'moonshot.cn',
  'anthropic.com',
]

const PROVIDER_DOMAINS: Record<string, readonly string[]> = {
  gemini: ['gemini.google.com', 'aistudio.google.com', 'apis.google.com', 'google.com'],
  chatgpt: ['chatgpt.com', 'chat.openai.com', 'openai.com', 'oaiusercontent.com'],
  dots: ['chatgpt.com', 'chat.openai.com', 'openai.com', 'oaiusercontent.com'],
  grok: ['grok.com', 'x.ai', 'x.com', 'twitter.com'],
  grokbot: ['cursor.com', 'cursor.sh', 'api2.cursor.sh', 'grok.com', 'x.ai'],
  claude: ['claude.ai', 'claude.com', 'anthropic.com'],
  claude_code: ['127.0.0.1', 'localhost', 'claude.ai', 'anthropic.com'],
  doubao: ['doubao.com', 'bytedance.com', 'byteimg.com'],
  kimi: ['kimi.com', 'kimi.ai', 'moonshot.cn'],
  qwen: ['qianwen.com', 'tongyi.aliyun.com', 'aliyun.com', 'qwen.ai'],
  perplexity: ['perplexity.ai'],
  aistudio: ['aistudio.google.com', 'google.com'],
  deepseek: ['deepseek.com'],
}

const ALL_ALLOWED_DOMAINS: readonly string[] = [
  ...new Set([...ALLOWED_OAUTH_DOMAINS, ...Object.values(PROVIDER_DOMAINS).flat()]),
]

function hostMatchesDomain(hostname: string, domain: string): boolean {
  const h = hostname.toLowerCase()
  const d = domain.toLowerCase()
  return h === d || h.endsWith('.' + d)
}

export function validateNativeUrl(
  url: string,
  providerId?: string,
  opts?: { allowLoopback?: boolean },
): { ok: boolean; normalized?: string; reason?: string } {
  const raw = String(url ?? '').trim()
  if (!raw) return { ok: false, reason: 'URL must be a non-empty string.' }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, reason: 'Invalid URL syntax.' }
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URL credentials are not allowed.' }
  }

  const protocol = parsed.protocol.toLowerCase()
  const hostname = parsed.hostname.toLowerCase()

  if (protocol === 'http:') {
    if (opts?.allowLoopback === true && LOOPBACK_HOSTS.has(hostname)) {
      return { ok: true, normalized: parsed.toString() }
    }
    if (
      providerId === 'claude_code' &&
      LOOPBACK_HOSTS.has(hostname) &&
      (parsed.port === '8766' || parsed.port === '')
    ) {
      return { ok: true, normalized: parsed.toString() }
    }
    return { ok: false, reason: 'Only HTTPS URLs are allowed in native WebView partitions.' }
  }

  if (protocol !== 'https:') {
    return { ok: false, reason: `Unsupported URL scheme: ${protocol}` }
  }

  if (opts?.allowLoopback === true && LOOPBACK_HOSTS.has(hostname)) {
    return { ok: true, normalized: parsed.toString() }
  }

  const allowedForProvider = providerId && PROVIDER_DOMAINS[providerId]
    ? [...PROVIDER_DOMAINS[providerId], ...ALLOWED_OAUTH_DOMAINS]
    : ALL_ALLOWED_DOMAINS

  if (!allowedForProvider.some((domain) => hostMatchesDomain(hostname, domain))) {
    return {
      ok: false,
      reason: `Host "${hostname}" is not an allowlisted official provider or OAuth domain${providerId ? ` for ${providerId}` : ''}.`,
    }
  }

  return { ok: true, normalized: parsed.toString() }
}

export interface NativeWebHost {
  isAvailable(): boolean
  getPartitionName(providerId: string): string
  ensureView(key: string, providerId: string, url?: string): Promise<NativeViewHandle>
  destroyView(key: string): Promise<void>
  downloadChatDocument?(key: string, name: string, click: () => Promise<void>): Promise<Uint8Array>
  executeChatDom?<T>(key: string, script: string): Promise<T>
  executeInView<T = unknown>(key: string, script: string): Promise<T>
  executeInSubframes?<T = unknown>(
    key: string,
    filter: { urlIncludes?: string; origin?: string },
    script: string,
  ): Promise<Array<{ url: string; result: T }>>
  setViewFocusEmulation?(key: string, enabled: boolean): Promise<void>
  replaceFocusedTextInView?(
    key: string,
    text: string,
    selector?: string,
    opts?: { append?: boolean; skipClick?: boolean },
  ): Promise<void>
  pressKeyInView?(key: string, keyName: 'Enter' | 'Escape', selector?: string): Promise<void>
  clickInView?(key: string, selector: string): Promise<boolean>
  fetchInSession(providerId: string, url: string, init?: NativeFetchInit): Promise<NativeFetchResponse>
  fetchBinaryInSession(
    providerId: string,
    url: string,
    init?: NativeFetchInit,
  ): Promise<NativeBinaryFetchResponse>
  streamFetchInSession(
    providerId: string,
    url: string,
    init: NativeFetchInit | undefined,
    onChunk: (chunk: string | Uint8Array) => void,
    signal?: AbortSignal,
  ): Promise<NativeStreamResponseMeta>
  openWebSocketInView(
    key: string,
    url: string,
    options: NativeWebSocketOptions | undefined,
    callbacks: NativeWebSocketCallbacks,
  ): Promise<NativeWebSocketHandle>
  installNetworkTap(
    key: string,
    filter: NativeNetworkTapFilter,
    onEvent: (event: NativeNetworkTapEvent) => void,
  ): Promise<() => void>
  getCookies(providerId: string, url?: string): Promise<NativeCookie[]>
  importCookies(
    providerId: string,
    cookies: NativeImportCookie[],
  ): Promise<{ imported: number; skipped: number; failed: number; changed?: number }>
  reloadProviderViews?(providerId: string): Promise<number>
  getAuthStatus(providerId: string): Promise<NativeAuthStatus>
  attachView(opts: NativeAttachViewOptions): Promise<NativeActiveViewState>
  setBounds(bounds: NativeViewBounds): Promise<NativeActiveViewState | null>
  detachView(key?: string): Promise<{ detached: boolean; key?: string }>
  navigateView(key: string, url: string): Promise<{ key: string; url: string }>
  getActiveViewState(): NativeActiveViewState | null
  openAuthWindow(
    providerId: string,
    url?: string,
  ): Promise<{ opened: boolean; providerId: string; url: string; auth?: NativeAuthStatus }>
  onAuthChange?(listener: (providerId: string) => void): () => void
  dispose(): Promise<void> | void
}

let activeNativeWebHost: NativeWebHost | null = null

export function setNativeWebHost(host: NativeWebHost | null): void {
  activeNativeWebHost = host
}

export function getNativeWebHost(): NativeWebHost | null {
  return activeNativeWebHost
}
