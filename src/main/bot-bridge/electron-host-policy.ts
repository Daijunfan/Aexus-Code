import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { BrowserWindow, Session, WebContentsView } from 'electron'
import { APP_HOME } from '../../shared/core-paths'
import {
  validateNativeUrl,
  type NativeActiveViewState,
  type NativeNetworkTapEvent,
  type NativeNetworkTapFilter,
  type NativeViewBounds,
  type NativeViewHandle,
  type NativeWebSocketCallbacks,
} from './native-host'

export type ProviderMeta = {
  defaultUrl: string
  origin: string
  cookieUrls: string[]
  authCookieNames: string[]
  loginUrlPatterns: RegExp[]
}

export const PROVIDER_META: Record<string, ProviderMeta> = {
  gemini: {
    defaultUrl: 'https://gemini.google.com/app',
    origin: 'https://gemini.google.com',
    cookieUrls: ['https://gemini.google.com', 'https://google.com', 'http://google.com'],
    authCookieNames: ['__Secure-1PSID', '__Secure-1PSIDTS', '__Secure-3PSID', 'SID', 'HSID', 'APISID', 'SSID', 'SAPISID'],
    loginUrlPatterns: [/accounts\.google\.com/i, /\/signin/i, /ServiceLogin/i],
  },
  chatgpt: {
    defaultUrl: 'https://chatgpt.com/',
    origin: 'https://chatgpt.com',
    cookieUrls: ['https://chatgpt.com', 'https://auth.openai.com'],
    authCookieNames: [
      '__Secure-next-auth.session-token',
      '__Secure-next-auth.session-token.0',
      '__Secure-next-auth.session-token.1',
    ],
    loginUrlPatterns: [/auth\.openai\.com/i, /auth0\.openai\.com/i, /\/auth\/login/i],
  },
  dots: {
    defaultUrl: 'https://chatgpt.com/dots/home',
    origin: 'https://chatgpt.com',
    cookieUrls: ['https://chatgpt.com', 'https://auth.openai.com'],
    authCookieNames: [
      '__Secure-next-auth.session-token',
      '__Secure-next-auth.session-token.0',
      '__Secure-next-auth.session-token.1',
    ],
    loginUrlPatterns: [/auth\.openai\.com/i, /auth0\.openai\.com/i, /\/auth\/login/i],
  },
  grok: {
    defaultUrl: 'https://grok.com/',
    origin: 'https://grok.com',
    cookieUrls: ['https://grok.com', 'https://accounts.x.ai', 'https://x.ai', 'https://x.com'],
    authCookieNames: ['sso', 'sso-rw', 'x-userid', 'auth_token'],
    loginUrlPatterns: [/accounts\.x\.ai/i, /\/sign-in/i, /\/login/i],
  },
  grokbot: {
    defaultUrl: 'https://cursor.com/bot/onboarding',
    origin: 'https://cursor.com',
    cookieUrls: ['https://cursor.com', 'https://api2.cursor.sh'],
    authCookieNames: ['WorkosCursorSessionToken', 'cursor_session', 'cursor_access_token'],
    loginUrlPatterns: [/authenticator\.cursor\.sh/i, /workos\.com/i, /authkit\.app/i, /cursor\.com\/.*(?:login|sign-?in|auth)/i],
  },
  doubao: {
    defaultUrl: 'https://www.doubao.com/chat/',
    origin: 'https://www.doubao.com',
    cookieUrls: ['https://www.doubao.com', 'https://doubao.com'],
    authCookieNames: ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt', 'passport_csrf_token', 'odin_tt'],
    loginUrlPatterns: [/\/login/i, /passport\.doubao\.com/i],
  },
  qwen: {
    defaultUrl: 'https://www.qianwen.com/',
    origin: 'https://www.qianwen.com',
    cookieUrls: [
      'https://www.qianwen.com',
      'https://qianwen.com',
      'https://chat2-api.qianwen.com',
      'https://chat2.qianwen.com',
      'https://api.qianwen.com',
      'https://tongyi.aliyun.com',
      'https://chat.qwen.ai',
    ],
    authCookieNames: ['tongyi_sso_ticket', 'login_aliyunid_ticket', 'cookie2', 'unb', 'token', 'session', '_tb_token_'],
    loginUrlPatterns: [/\/login/i, /\/auth/i, /passport\.qianwen\.com/i, /account\.aliyun\.com/i],
  },
  kimi: {
    defaultUrl: 'https://www.kimi.com/',
    origin: 'https://www.kimi.com',
    cookieUrls: ['https://www.kimi.com', 'https://kimi.com', 'https://www.kimi.ai', 'https://kimi.moonshot.cn'],
    authCookieNames: ['kimi-auth', 'refresh_token', 'access_token', 'kimi_access_token', 'session'],
    loginUrlPatterns: [/\/login/i],
  },
  claude: {
    defaultUrl: 'https://claude.ai/new',
    origin: 'https://claude.ai',
    cookieUrls: ['https://claude.ai', 'https://claude.com'],
    authCookieNames: ['sessionKey'],
    loginUrlPatterns: [/claude\.ai\/login/i, /\/login/i],
  },
  deepseek: {
    defaultUrl: 'https://chat.deepseek.com/',
    origin: 'https://chat.deepseek.com',
    cookieUrls: ['https://chat.deepseek.com', 'https://deepseek.com'],
    authCookieNames: ['ds_session_id', 'HWSID', 'intercom-session'],
    loginUrlPatterns: [/chat\.deepseek\.com\/sign_in/i, /\/sign_in/i, /\/login/i],
  },
  claude_code: {
    defaultUrl: 'http://127.0.0.1:8766/',
    origin: 'http://127.0.0.1:8766',
    cookieUrls: ['http://127.0.0.1:8766'],
    authCookieNames: [],
    loginUrlPatterns: [],
  },
}

export const ALLOWED_OAUTH_HOST_PATTERNS: RegExp[] = [
  /(^|\.)google\.com$/i,
  /(^|\.)googleusercontent\.com$/i,
  /(^|\.)openai\.com$/i,
  /(^|\.)chatgpt\.com$/i,
  /(^|\.)oaiusercontent\.com$/i,
  /(^|\.)x\.ai$/i,
  /(^|\.)x\.com$/i,
  /(^|\.)twitter\.com$/i,
  /(^|\.)grok\.com$/i,
  /(^|\.)cursor\.sh$/i,
  /(^|\.)cursor\.com$/i,
  /(^|\.)workos\.com$/i,
  /(^|\.)authkit\.app$/i,
  /(^|\.)appleid\.apple\.com$/i,
  /(^|\.)github\.com$/i,
  /(^|\.)login\.microsoftonline\.com$/i,
  /(^|\.)login\.live\.com$/i,
  /(^|\.)doubao\.com$/i,
  /(^|\.)bytedance\.com$/i,
  /(^|\.)byteimg\.com$/i,
  /(^|\.)douyin\.com$/i,
  /(^|\.)qianwen\.com$/i,
  /(^|\.)aliyun\.com$/i,
  /(^|\.)alicdn\.com$/i,
  /(^|\.)taobao\.com$/i,
  /(^|\.)qwen\.ai$/i,
  /(^|\.)kimi\.com$/i,
  /(^|\.)kimi\.ai$/i,
  /(^|\.)moonshot\.cn$/i,
  /(^|\.)claude\.ai$/i,
  /(^|\.)claude\.com$/i,
  /(^|\.)anthropic\.com$/i,
  /(^|\.)deepseek\.com$/i,
  /(^|\.)perplexity\.ai$/i,
  /(^|\.)challenges\.cloudflare\.com$/i,
]

export const CHALLENGE_TITLE_PATTERN =
  /just a moment|performing security verification|attention required|verify you are human|cloudflare|checking your browser/i
export const CHALLENGE_URL_PATTERN = /\/cdn-cgi\/challenge-platform|challenges\.cloudflare\.com/i
export const SENSITIVE_HEADER_PATTERN =
  /^(authorization|cookie|set-cookie|x-csrf-token|x-xsrf-token|proxy-authorization)$/i
export const SKIP_IMPORT_COOKIE_NAMES = new Set(['cf_clearance', '__cf_bm', '_cfuvid'])
export const PROXY_REFRESH_INTERVAL_MS = 60_000
export const DEFAULT_NAV_TIMEOUT_MS = 15_000
export const MAX_TRACKED_REQUESTS = 2_000
export const MAX_TRACKED_WS_URLS = 500
export const MAX_RECENT_TAP_URLS = 500
export const RECENT_TAP_TTL_MS = 30_000
export const MAX_BACKGROUND_VIEWS = 24
export const WS_BINDING_NAME = '__aexusNativeWsBridge'
export const NET_STREAM_BINDING_NAME = '__aexusNativeNetStreamBridge'

export type TapRegistration = {
  id: string
  filter: NativeNetworkTapFilter
  onEvent: (event: NativeNetworkTapEvent) => void
}

export type ActiveWsEntry = {
  id: string
  callbacks: NativeWebSocketCallbacks
}

export type TrackedRequest = {
  url: string
  method?: string
}

export type ManagedView = {
  loading?: Promise<void>
  key: string
  providerId: string
  partition: string
  view: WebContentsView
  url: string
  createdAt: string
  lastUsedAt: number
  attached: boolean
  debuggerAttached: boolean
  focusEmulationHeld: number
  networkEnabled: boolean
  wsBridgeReady: boolean
  streamTapBindingReady: boolean
  streamTapInjected: boolean
  taps: Map<string, TapRegistration>
  webSockets: Map<string, ActiveWsEntry>
  requestsById: Map<string, TrackedRequest>
  wsUrlsById: Map<string, string>
  activeTapStreamsByUrl: Map<string, Set<string>>
  recentTapUrls: Map<string, number>
  tapQueue: Promise<unknown>
  debuggerListener?: (_event: Electron.Event, method: string, params: Record<string, unknown>) => void
  detachListener?: (_event: Electron.Event, reason: string) => void
}

export type ConfiguredSession = {
  session: Session
  cleanUserAgent: string
  proxyAppliedAt: number
  proxyActive: boolean
  lastProxySignature: string | null
  headerHygieneInstalled: boolean
}

export interface ElectronHostContext {
  readonly sessions: Map<string, ConfiguredSession>
  readonly views: Map<string, ManagedView>
  readonly pendingViews: Map<string, Promise<NativeViewHandle>>
  readonly authWindows: Map<string, BrowserWindow>
  readonly openPopups: Set<BrowserWindow>
  activeView: NativeActiveViewState | null
  lastRawBounds: NativeViewBounds | null
  attachSeq: number
  readonly disposed: boolean
  getMainWindow(): BrowserWindow | undefined
  isHiddenMode(): boolean
  getPreloadPath(): string | undefined
  getPartitionName(providerId: string): string
  getConfiguredSession(providerId: string): Promise<ConfiguredSession>
  configurePopupPolicy(wc: Electron.WebContents, partition: string, cleanUserAgent: string): void
  emitAuthChange(providerId: string): void
  reloadProviderViews(providerId: string): Promise<number>
  destroyView(key: string): Promise<void>
}

export async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T | Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          try {
            Promise.resolve(onTimeout()).then(resolve, reject)
          } catch (err) {
            reject(err)
          }
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function isTestLoopbackAllowed(): boolean {
  if (process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW === '0') return false
  return (
    process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW === '1' ||
    process.env.AEXUS_BOT_HIDDEN === '1' ||
    process.env.AEXUS_BOT_HEADLESS === '1' ||
    process.env.AEXUS_BOT_CHATS_FIXTURE === '1'
  )
}

export function isLoopbackOrPrivateHost(rawHostname: string): boolean {
  const host = String(rawHostname ?? '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const ipKind = net.isIP(host)
  if (ipKind === 4) {
    return (
      /^127\./.test(host) ||
      /^0\./.test(host) ||
      /^10\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
    )
  }
  if (ipKind === 6) {
    return (
      host === '::1' ||
      host === '::' ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('::ffff:')
    )
  }
  return false
}

export function assertValidNavigationUrl(url: string, providerId?: string): string {
  const trimmed = String(url ?? '').trim()
  if (trimmed === 'about:blank') return 'about:blank'
  const check = validateNativeUrl(trimmed, providerId, { allowLoopback: isTestLoopbackAllowed() })
  if (!check.ok || !check.normalized) {
    throw new Error(check.reason || `Blocked disallowed URL: ${trimmed}`)
  }
  return check.normalized
}

export function isAllowedOAuthPopupUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(String(rawUrl ?? '').trim())
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (!host || net.isIP(host) !== 0 || isLoopbackOrPrivateHost(host)) return false
    return ALLOWED_OAUTH_HOST_PATTERNS.some((re) => re.test(host))
  } catch {
    return false
  }
}

export type NavigationGuardMode = 'provider' | 'oauth'

export type NavigationGuardEventLike = {
  preventDefault: () => void
  url?: string
  isMainFrame?: boolean
}

export type GuardableWebContents = {
  on(
    event: 'will-navigate' | 'will-redirect',
    listener: (
      event: NavigationGuardEventLike,
      url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ) => void,
  ): unknown
  listenerCount?: (event: string) => number
  emit?: (event: string, ...args: unknown[]) => boolean
}

function isSubframeRedirectSafe(rawUrl: string, mode: NavigationGuardMode): boolean {
  try {
    const parsed = new URL(String(rawUrl ?? '').trim())
    if (parsed.username || parsed.password) return false
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (mode === 'oauth') {
      return parsed.protocol === 'https:' && net.isIP(host) === 0 && !isLoopbackOrPrivateHost(host)
    }
    if (parsed.protocol === 'http:') {
      return isTestLoopbackAllowed() && (host === '127.0.0.1' || host === 'localhost' || host === '::1')
    }
    if (parsed.protocol !== 'https:') return false
    if (!isTestLoopbackAllowed() && isLoopbackOrPrivateHost(host)) return false
    return true
  } catch {
    return false
  }
}

export function attachNavigationGuard(
  wc: GuardableWebContents,
  mode: NavigationGuardMode,
  providerId?: string,
): void {
  const handleNavigation = (
    event: NavigationGuardEventLike,
    urlArg?: string,
    _isInPlace?: boolean,
    isMainFrameArg?: boolean,
  ) => {
    const targetUrl =
      typeof urlArg === 'string' && urlArg
        ? urlArg
        : typeof event?.url === 'string'
          ? event.url
          : ''
    const isMainFrame =
      typeof isMainFrameArg === 'boolean'
        ? isMainFrameArg
        : typeof event?.isMainFrame === 'boolean'
          ? event.isMainFrame
          : true

    let allowed = false
    if (!isMainFrame) {
      allowed = isSubframeRedirectSafe(targetUrl, mode)
    } else if (mode === 'oauth') {
      allowed = isAllowedOAuthPopupUrl(targetUrl)
    } else {
      try {
        assertValidNavigationUrl(targetUrl, providerId)
        allowed = true
      } catch {
        allowed = false
      }
    }

    if (!allowed) {
      event.preventDefault()
      if (
        isMainFrame &&
        typeof wc.listenerCount === 'function' &&
        typeof wc.emit === 'function' &&
        wc.listenerCount('aexus:navigation-blocked') > 0
      ) {
        wc.emit('aexus:navigation-blocked', targetUrl)
      }
    }
  }

  wc.on('will-navigate', handleNavigation)
  wc.on('will-redirect', handleNavigation)
}

export function buildCleanUserAgent(rawUa: string): string {
  const cleaned = rawUa
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*Aexus(?:%20|\s|-)?Bot\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return cleaned || rawUa
}

export function stripElectronFromClientHints(raw: string): string {
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p && !/electron|aexus/i.test(p))
  return parts.length > 0 ? parts.join(', ') : raw
}

export function sameNormalizedUrl(a?: string, b?: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  try {
    const ua = new URL(a)
    const ub = new URL(b)
    if (ua.origin !== ub.origin || ua.search !== ub.search) return false
    const pa = ua.pathname.replace(/\/+$/, '') || '/'
    const pb = ub.pathname.replace(/\/+$/, '') || '/'
    return pa === pb
  } catch {
    return a.replace(/\/+$/, '') === b.replace(/\/+$/, '')
  }
}

export function matchesUrlPatterns(url: string, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0) return true
  return patterns.some((pattern) => {
    if (!pattern) return true
    if (!pattern.includes('*')) return url.includes(pattern)
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    try {
      return new RegExp(escaped, 'i').test(url)
    } catch {
      return url.includes(pattern)
    }
  })
}

export function sanitizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (SENSITIVE_HEADER_PATTERN.test(k)) continue
    if (typeof v === 'string') out[k.toLowerCase()] = v
    else if (typeof v === 'number' || typeof v === 'boolean') out[k.toLowerCase()] = String(v)
  }
  return out
}

export function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

export function toFetchBody(body?: string | Uint8Array): BodyInit | undefined {
  if (body === undefined || typeof body === 'string') return body
  return new Uint8Array(body)
}

export function clampBounds(
  bounds: NativeViewBounds,
  contentBounds: Electron.Rectangle,
  zoomFactor = 1,
): NativeViewBounds {
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  const maxWidth = Math.max(0, Math.floor(contentBounds.width))
  const maxHeight = Math.max(0, Math.floor(contentBounds.height))
  const x = Math.max(0, Math.min(maxWidth, Math.round(bounds.x * zoom)))
  const y = Math.max(0, Math.min(maxHeight, Math.round(bounds.y * zoom)))
  const width = Math.max(0, Math.min(maxWidth - x, Math.round(bounds.width * zoom)))
  const height = Math.max(0, Math.min(maxHeight - y, Math.round(bounds.height * zoom)))
  return { x, y, width, height }
}

export function defaultUrlForProvider(providerId: string): string {
  return PROVIDER_META[providerId]?.defaultUrl ?? 'about:blank'
}

export function normalizeCookieSameSite(
  raw?: string,
): 'unspecified' | 'no_restriction' | 'lax' | 'strict' {
  const normalized = String(raw ?? '').trim().toLowerCase()
  if (normalized === 'no_restriction' || normalized === 'none') return 'no_restriction'
  if (normalized === 'lax') return 'lax'
  if (normalized === 'strict') return 'strict'
  return 'unspecified'
}

export function decodeJwtPayloadMeta(rawToken: string): { type?: string; exp?: number } | null {
  try {
    let decoded = rawToken
    try {
      decoded = decodeURIComponent(rawToken)
    } catch {
      // Keep raw token if it contains unescaped '%' sequences.
    }
    const jwt = (decoded.includes('::') ? decoded.split('::').slice(1).join('::') : decoded).trim()
    const parts = jwt.split('.')
    if (parts.length !== 3 || !parts[1]) return null
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as Record<string, unknown>
    return {
      type: typeof payload.type === 'string' ? payload.type : undefined,
      exp: typeof payload.exp === 'number' ? payload.exp : undefined,
    }
  } catch {
    return null
  }
}

export function hasStoredGrokBotSessionToken(): boolean {
  try {
    const appHome = process.env.AEXUS_BOT_HOME || APP_HOME
    const sessionPath = path.join(appHome, 'grokbot-session.json')
    if (!fs.existsSync(sessionPath)) return false
    const parsed = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as Record<string, unknown>
    const raw =
      (typeof parsed.sessionToken === 'string' && parsed.sessionToken.trim()) ||
      (typeof parsed.accessToken === 'string' && parsed.accessToken.trim()) ||
      (typeof parsed.token === 'string' && parsed.token.trim()) ||
      ''
    if (!raw) return false
    const meta = decodeJwtPayloadMeta(raw)
    if (meta?.exp && meta.exp <= Math.floor(Date.now() / 1000)) return false
    if (meta?.type === 'web') return false
    return true
  } catch {
    return false
  }
}
