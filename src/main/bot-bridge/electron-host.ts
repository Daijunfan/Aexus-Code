import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BrowserWindow, WebContentsView, session, type Session } from 'electron'
import { APP_HOME, DEFAULT_APP_HOME } from '../../shared/core-paths'
import { buildNetStreamTapBody } from '../../shared/net-stream-tap'
import {
  validateNativeUrl,
  type NativeActiveViewState,
  type NativeAttachViewOptions,
  type NativeAuthState,
  type NativeAuthStatus,
  type NativeBinaryFetchResponse,
  type NativeCookie,
  type NativeFetchInit,
  type NativeFetchResponse,
  type NativeImportCookie,
  type NativeNetworkTapEvent,
  type NativeNetworkTapFilter,
  type NativeStreamResponseMeta,
  type NativeViewBounds,
  type NativeViewHandle,
  type NativeWebHost,
  type NativeWebSocketCallbacks,
  type NativeWebSocketHandle,
  type NativeWebSocketOptions,
} from './native-host'
import { buildElectronProxyConfig, detectSystemProxyAsync } from './proxy-env'

export type ElectronNativeWebHostOptions = {
  getMainWindow: () => BrowserWindow | undefined
  isHiddenMode: () => boolean
  getPreloadPath?: () => string | undefined
}

type ProviderMeta = {
  defaultUrl: string
  origin: string
  cookieUrls: string[]
  authCookieNames: string[]
  loginUrlPatterns: RegExp[]
}

const PROVIDER_META: Record<string, ProviderMeta> = {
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
    cookieUrls: ['https://grok.com', 'https://accounts.x.ai', 'https://x.ai'],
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
    cookieUrls: ['https://www.qianwen.com', 'https://qianwen.com', 'https://chat2-api.qianwen.com', 'https://chat2.qianwen.com', 'https://api.qianwen.com', 'https://tongyi.aliyun.com', 'https://chat.qwen.ai'],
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

const ALLOWED_OAUTH_HOST_PATTERNS: RegExp[] = [
  /(^|\.)accounts\.google\.com$/i,
  /(^|\.)apis\.google\.com$/i,
  /(^|\.)auth\.openai\.com$/i,
  /(^|\.)auth0\.openai\.com$/i,
  /(^|\.)chatgpt\.com$/i,
  /(^|\.)accounts\.x\.ai$/i,
  /(^|\.)x\.ai$/i,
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
  /(^|\.)douyin\.com$/i,
  /(^|\.)qianwen\.com$/i,
  /(^|\.)aliyun\.com$/i,
  /(^|\.)taobao\.com$/i,
  /(^|\.)qwen\.ai$/i,
  /(^|\.)kimi\.com$/i,
  /(^|\.)kimi\.ai$/i,
  /(^|\.)moonshot\.cn$/i,
  /(^|\.)claude\.ai$/i,
  /(^|\.)claude\.com$/i,
  /(^|\.)anthropic\.com$/i,
  /(^|\.)deepseek\.com$/i,
  /^127\.0\.0\.1$/i,
  /^localhost$/i,
]

const CHALLENGE_TITLE_PATTERN = /just a moment|performing security verification|attention required|verify you are human|cloudflare|checking your browser/i
const CHALLENGE_URL_PATTERN = /\/cdn-cgi\/challenge-platform|challenges\.cloudflare\.com/i
const SENSITIVE_HEADER_PATTERN = /^(authorization|cookie|set-cookie|x-csrf-token|x-xsrf-token|proxy-authorization)$/i
const SKIP_IMPORT_COOKIE_NAMES = new Set(['cf_clearance', '__cf_bm', '_cfuvid'])
const GEMINI_SIGNED_OUT_DETECT_EXPR = `(() => {
  if (document.querySelector('[data-test-id="sign-out-banner"], [data-test-id="mode-picker-sign-in-button"]')) return true;
  const hasGoogleAccount = Boolean(document.querySelector('a[aria-label*="Google Account"], a[aria-label*="Google 账号"], a[aria-label*="Google 账户"], img[alt*="Google Account"], a[href*="SignOutOptions"]'));
  if (hasGoogleAccount) return false;
  const isVis = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const loginLink = [...document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/signin"], a[href*="accounts.google.com/InteractiveLogin"]')].find(isVis);
  if (loginLink) return true;
  const signInBtn = [...document.querySelectorAll('header a, header button, nav a, nav button, [role="navigation"] a, [role="navigation"] button, side-navigation-v2 a, side-navigation-v2 button')].find((el) => {
    if (!isVis(el)) return false;
    const t = (el.innerText || el.getAttribute('aria-label') || '').trim();
    return /^(?:sign\\s*in|log\\s*in|登录|登入)$/i.test(t);
  });
  if (signInBtn) return true;
  const bodyText = (document.body?.innerText || '').slice(0, 1200);
  return /Sign in to save activity|登录即可保存活动记录/i.test(bodyText);
})()`
const PROXY_REFRESH_INTERVAL_MS = 60_000
const DEFAULT_NAV_TIMEOUT_MS = 15_000
const MAX_TRACKED_REQUESTS = 2_000
const MAX_BACKGROUND_VIEWS = 24
const WS_BINDING_NAME = '__aexusNativeWsBridge'
const NET_STREAM_BINDING_NAME = '__aexusNativeNetStreamBridge'

type TapRegistration = {
  id: string
  filter: NativeNetworkTapFilter
  onEvent: (event: NativeNetworkTapEvent) => void
}

type ActiveWsEntry = {
  id: string
  callbacks: NativeWebSocketCallbacks
}

type TrackedRequest = {
  url: string
  method?: string
}

type ManagedView = {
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
  debuggerListener?: (_event: Electron.Event, method: string, params: Record<string, unknown>) => void
  detachListener?: (_event: Electron.Event, reason: string) => void
}

type ConfiguredSession = {
  session: Session
  cleanUserAgent: string
  proxyAppliedAt: number
  proxyActive: boolean
  lastProxySignature: string | null
  headerHygieneInstalled: boolean
}

function isTestLoopbackAllowed(): boolean {
  return (
    process.env.AEXUS_BOT_TEST_ALLOW_LOOPBACK_WEBVIEW === '1' ||
    process.env.AEXUS_BOT_HIDDEN === '1' ||
    process.env.AEXUS_BOT_HEADLESS === '1' ||
    process.env.AEXUS_BOT_CHATS_FIXTURE === '1'
  )
}

function assertValidNavigationUrl(url: string, providerId?: string): string {
  const trimmed = String(url ?? '').trim()
  if (trimmed === 'about:blank') return 'about:blank'
  const check = validateNativeUrl(trimmed, providerId, { allowLoopback: isTestLoopbackAllowed() })
  if (!check.ok || !check.normalized) {
    throw new Error(check.reason || `Blocked disallowed URL: ${trimmed}`)
  }
  return check.normalized
}

function buildCleanUserAgent(rawUa: string): string {
  const cleaned = rawUa
    .replace(/\s*Electron\/[^\s]+/gi, '')
    .replace(/\s*Aexus(?:%20|\s|-)?Bot\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return cleaned || rawUa
}

function stripElectronFromClientHints(raw: string): string {
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p && !/electron|aexus/i.test(p))
  return parts.length > 0 ? parts.join(', ') : raw
}

function sameNormalizedUrl(a?: string, b?: string): boolean {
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

function isAllowedOAuthPopupUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    return ALLOWED_OAUTH_HOST_PATTERNS.some((re) => re.test(parsed.hostname))
  } catch {
    return false
  }
}

function matchesUrlPatterns(url: string, patterns?: string[]): boolean {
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

function sanitizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (SENSITIVE_HEADER_PATTERN.test(k)) continue
    if (typeof v === 'string') out[k.toLowerCase()] = v
    else if (typeof v === 'number' || typeof v === 'boolean') out[k.toLowerCase()] = String(v)
  }
  return out
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

function toFetchBody(body?: string | Uint8Array): BodyInit | undefined {
  if (body === undefined || typeof body === 'string') return body
  return new Uint8Array(body)
}

function clampBounds(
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

function defaultUrlForProvider(providerId: string): string {
  return PROVIDER_META[providerId]?.defaultUrl ?? 'about:blank'
}

function normalizeCookieSameSite(
  raw?: string,
): 'unspecified' | 'no_restriction' | 'lax' | 'strict' {
  const normalized = String(raw ?? '').trim().toLowerCase()
  if (normalized === 'no_restriction' || normalized === 'none') return 'no_restriction'
  if (normalized === 'lax') return 'lax'
  if (normalized === 'strict') return 'strict'
  return 'unspecified'
}

function decodeJwtPayloadMeta(rawToken: string): { type?: string; exp?: number } | null {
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

function hasStoredGrokBotSessionToken(): boolean {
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

function buildFetchStreamTapScript(): string {
  return `(() => {
    window.__aexusNetStreamTapActive = true;
    ${buildNetStreamTapBody(NET_STREAM_BINDING_NAME)}
    return true;
  })()`
}

export class ElectronNativeWebHost implements NativeWebHost {
  private readonly getMainWindow: () => BrowserWindow | undefined
  private readonly isHiddenMode: () => boolean
  private readonly getPreloadPath?: () => string | undefined

  private readonly sessions = new Map<string, ConfiguredSession>()
  private readonly views = new Map<string, ManagedView>()
  private readonly authWindows = new Map<string, BrowserWindow>()
  private readonly openPopups = new Set<BrowserWindow>()
  private activeView: NativeActiveViewState | null = null
  private lastRawBounds: NativeViewBounds | null = null
  private attachSeq = 0
  private disposed = false

  constructor(options: ElectronNativeWebHostOptions) {
    this.getMainWindow = options.getMainWindow
    this.isHiddenMode = options.isHiddenMode
    this.getPreloadPath = options.getPreloadPath
  }

  isAvailable(): boolean {
    return !this.disposed
  }

  getPartitionName(providerId: string): string {
    const id = String(providerId || '').trim().toLowerCase()
    if (id === 'chatgpt' || id === 'dots') return 'persist:chats-chatgpt'
    if (id === 'grok') return 'persist:chats-grok'
    if (id === 'grokbot') return 'persist:chats-grokbot'
    if (id === 'gemini') return 'persist:chats-gemini'
    const safe = id.replace(/[^a-z0-9_-]/g, '_') || 'default'
    return `persist:chats-${safe}`
  }

  private async getConfiguredSession(providerId: string): Promise<ConfiguredSession> {
    if (this.disposed) throw new Error('ElectronNativeWebHost is disposed')
    const partition = this.getPartitionName(providerId)
    let entry = this.sessions.get(partition)
    const now = Date.now()

    if (!entry) {
      const sess = session.fromPartition(partition)
      const cleanUserAgent = buildCleanUserAgent(sess.getUserAgent())
      sess.setUserAgent(cleanUserAgent)
      entry = {
        session: sess,
        cleanUserAgent,
        proxyAppliedAt: 0,
        proxyActive: false,
        lastProxySignature: null,
        headerHygieneInstalled: false,
      }
      // Ensure Chromium client hints (Sec-CH-UA / User-Agent / Accept-Language) never leak
      // synthetic Electron tokens into session.fetch or WebContentsView requests.
      if (sess.webRequest && typeof sess.webRequest.onBeforeSendHeaders === 'function') {
        sess.webRequest.onBeforeSendHeaders((details, callback) => {
          const headers = { ...details.requestHeaders }
          let hasAcceptLang = false
          for (const key of Object.keys(headers)) {
            const lower = key.toLowerCase()
            if (lower === 'user-agent' && typeof headers[key] === 'string' && /electron|aexus/i.test(headers[key])) {
              headers[key] = cleanUserAgent
            } else if (
              (lower === 'sec-ch-ua' || lower === 'sec-ch-ua-full-version-list') &&
              typeof headers[key] === 'string' &&
              /electron|aexus/i.test(headers[key])
            ) {
              headers[key] = stripElectronFromClientHints(headers[key])
            } else if (lower === 'accept-language') {
              hasAcceptLang = true
            }
          }
          if (!hasAcceptLang) {
            headers['Accept-Language'] = 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7'
          }
          callback({ requestHeaders: headers })
        })
        entry.headerHygieneInstalled = true
      }
      this.sessions.set(partition, entry)
    }

    if (now - entry.proxyAppliedAt >= PROXY_REFRESH_INTERVAL_MS) {
      const proxyInfo = await detectSystemProxyAsync()
      const proxyCfg = buildElectronProxyConfig(proxyInfo)
      const nextSig = JSON.stringify(proxyCfg)
      entry.proxyActive = proxyInfo.active
      entry.proxyAppliedAt = Date.now()
      // Only call session.setProxy when config actually changed so Chromium keeps warm
      // HTTP/2 + TLS keep-alive sockets intact across requests (zero handshake churn).
      if (nextSig !== entry.lastProxySignature) {
        entry.lastProxySignature = nextSig
        try {
          await entry.session.setProxy(proxyCfg)
        } catch {
          // Best-effort proxy sync; never crash session creation if network settings change mid-flight.
        }
      }
    }

    return entry
  }

  private configurePopupPolicy(wc: Electron.WebContents, partition: string, cleanUserAgent: string): void {
    wc.setWindowOpenHandler(({ url }) => {
      if (this.isHiddenMode() || this.disposed) {
        return { action: 'deny' }
      }
      if (!isAllowedOAuthPopupUrl(url)) {
        return { action: 'deny' }
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          show: true,
          autoHideMenuBar: true,
          webPreferences: {
            partition,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: false,
          },
        },
      }
    })

    wc.on('did-create-window', (childWindow) => {
      if (this.isHiddenMode() || this.disposed) {
        if (!childWindow.isDestroyed()) childWindow.destroy()
        return
      }
      this.openPopups.add(childWindow)
      if (!childWindow.webContents.isDestroyed()) {
        childWindow.webContents.setUserAgent(cleanUserAgent)
      }
      childWindow.on('closed', () => {
        this.openPopups.delete(childWindow)
      })
    })
  }

  private closeAllWebSocketsOnView(entry: ManagedView, code: number, reason: string): void {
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
    this.maybeReleaseDebugger(entry)
  }

  private async loadUrlWithTimeout(wc: Electron.WebContents, targetUrl: string, timeoutMs = DEFAULT_NAV_TIMEOUT_MS): Promise<void> {
    if (wc.isDestroyed()) throw new Error('WebContents is destroyed')
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let committed = false
      let domReadyTimer: ReturnType<typeof setTimeout> | undefined
      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (domReadyTimer) clearTimeout(domReadyTimer)
        if (!wc.isDestroyed()) {
          wc.removeListener('did-navigate', onCommit)
          wc.removeListener('did-navigate-in-page', onInPageCommit)
          wc.removeListener('dom-ready', onDomReady)
          wc.removeListener('did-finish-load', onFinishLoad)
          wc.removeListener('did-fail-load', onFail)
          wc.removeListener('destroyed', onDestroyed)
        }
        if (err) reject(err)
        else resolve()
      }
      const onCommit = () => {
        committed = true
      }
      const onDomReady = () => {
        if (!committed || domReadyTimer) return
        // Heavy SPAs like Gemini keep analytics/fonts open long after DOM is interactive;
        // don't stall for the entire 15s navigation timeout once dom-ready has fired.
        domReadyTimer = setTimeout(() => {
          finish()
        }, 1800)
      }
      const onInPageCommit = (_e: Electron.Event, _url: string, isMainFrame: boolean) => {
        if (isMainFrame) {
          committed = true
          finish()
        }
      }
      const onFinishLoad = () => {
        if (committed) finish()
      }
      const onFail = (_e: Electron.Event, errorCode: number, errorDescription: string, _validatedURL: string, isMainFrame: boolean) => {
        // Ignore ERR_ABORTED (-3) which happens normally on SPA/OAuth redirects.
        if (!isMainFrame || errorCode === -3) return
        finish(new Error(`Navigation failed (${errorCode}): ${errorDescription}`))
      }
      const onDestroyed = () => {
        finish(new Error('WebContents destroyed during navigation'))
      }
      const timer = setTimeout(() => {
        if (committed) finish()
        else finish(new Error(`Navigation timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      wc.on('did-navigate', onCommit)
      wc.on('did-navigate-in-page', onInPageCommit)
      wc.on('dom-ready', onDomReady)
      wc.on('did-finish-load', onFinishLoad)
      wc.on('did-fail-load', onFail)
      wc.once('destroyed', onDestroyed)
      void wc
        .loadURL(targetUrl)
        .then(() => {
          if (committed) finish()
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.includes('ERR_ABORTED') || msg.includes('-3')) {
            if (committed) finish()
            return
          }
          finish(err instanceof Error ? err : new Error(msg))
        })
    })
  }

  private evictIdleBackgroundViews(): void {
    const background = [...this.views.values()].filter(
      (v) => !v.attached && v.taps.size === 0 && v.webSockets.size === 0 && !v.view.webContents.isDestroyed(),
    )
    if (background.length <= MAX_BACKGROUND_VIEWS) return
    background.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    const excess = background.length - MAX_BACKGROUND_VIEWS
    for (let i = 0; i < excess; i += 1) {
      const victim = background[i]
      if (victim) void this.destroyView(victim.key)
    }
  }

  async ensureView(key: string, providerId: string, url?: string): Promise<NativeViewHandle> {
    if (this.disposed) throw new Error('ElectronNativeWebHost is disposed')
    const validatedUrl = url ? assertValidNavigationUrl(url, providerId) : undefined
    const configured = await this.getConfiguredSession(providerId)
    const partition = this.getPartitionName(providerId)
    const existing = this.views.get(key)

    if (existing && !existing.view.webContents.isDestroyed()) {
      existing.lastUsedAt = Date.now()
      const liveUrl = existing.view.webContents.getURL() || existing.url
      if (validatedUrl && !sameNormalizedUrl(validatedUrl, liveUrl)) {
        await this.loadUrlWithTimeout(existing.view.webContents, validatedUrl)
        existing.url = existing.view.webContents.getURL() || validatedUrl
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

    this.evictIdleBackgroundViews()

    const rawPreloadPath = this.getPreloadPath?.()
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
    // Give every background/unattached WebContentsView a full desktop viewport so ChatGPT/Grok/Gemini
    // never render in collapsed 0x0 mobile layout where buttons/toolbars have 0x0 bounding rects.
    view.setBounds({ x: 0, y: 0, width: 1280, height: 860 })

    const wc = view.webContents
    wc.setUserAgent(configured.cleanUserAgent)
    wc.setBackgroundThrottling(false)
    this.configurePopupPolicy(wc, partition, configured.cleanUserAgent)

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
    }

    const syncUrl = (_event: Electron.Event, nextUrl: string) => {
      entry.url = nextUrl
      if (this.activeView && this.activeView.key === key) {
        this.activeView = { ...this.activeView, url: nextUrl }
      }
    }
    wc.on('did-navigate', (event, nextUrl) => {
      syncUrl(event, nextUrl)
      entry.streamTapInjected = false
      entry.requestsById.clear()
      entry.wsUrlsById.clear()
      entry.activeTapStreamsByUrl.clear()
      entry.recentTapUrls.clear()
      this.closeAllWebSocketsOnView(entry, 1006, 'Page navigated')
    })
    wc.on('did-navigate-in-page', syncUrl)
    wc.on('dom-ready', () => {
      if (entry.taps.size > 0 && !entry.streamTapInjected && !wc.isDestroyed()) {
        void this.injectFetchStreamTap(entry).catch(() => {})
      }
    })
    wc.on('render-process-gone', () => {
      entry.wsBridgeReady = false
      entry.streamTapBindingReady = false
      entry.streamTapInjected = false
      entry.requestsById.clear()
      entry.wsUrlsById.clear()
      this.closeAllWebSocketsOnView(entry, 1006, 'Renderer process exited')
    })
    wc.on('destroyed', () => {
      this.closeAllWebSocketsOnView(entry, 1006, 'View destroyed')
      entry.taps.clear()
      entry.requestsById.clear()
      entry.wsUrlsById.clear()
      this.views.delete(key)
      if (this.activeView?.key === key) {
        this.activeView = null
        this.lastRawBounds = null
      }
    })

    this.views.set(key, entry)

    if (initialUrl && initialUrl !== 'about:blank') {
      await this.loadUrlWithTimeout(wc, initialUrl)
      entry.url = wc.getURL() || initialUrl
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

  async destroyView(key: string): Promise<void> {
    const entry = this.views.get(key)
    if (!entry) return
    if (this.activeView?.key === key) {
      this.attachSeq += 1
    }
    this.detachViewInternal(key)
    entry.taps.clear()
    this.closeAllWebSocketsOnView(entry, 1000, 'View destroyed')
    entry.requestsById.clear()
    entry.wsUrlsById.clear()

    const wc = entry.view.webContents
    if (!wc.isDestroyed()) {
      this.detachDebuggerSync(entry)
      try {
        wc.close({ waitForBeforeUnload: false })
      } catch {
        // Safe ignore during teardown.
      }
    }
    this.views.delete(key)
  }

  private async executeJsWithGuard<T = unknown>(
    wc: Electron.WebContents,
    script: string,
    opts?: { timeoutMs?: number; abortOnNavigate?: boolean },
  ): Promise<T> {
    if (wc.isDestroyed()) throw new Error('Native view is destroyed')
    const timeoutMs = Math.max(1000, opts?.timeoutMs ?? 30_000)
    const abortOnNavigate = opts?.abortOnNavigate !== false
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        if (!wc.isDestroyed()) {
          if (abortOnNavigate) wc.removeListener('did-navigate', onNav)
          wc.removeListener('render-process-gone', onGone)
          wc.removeListener('destroyed', onDestroyed)
        }
      }
      const finishResolve = (val: T) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(val)
      }
      const finishReject = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const onNav = (_ev: Electron.Event, nextUrl: string) => {
        finishReject(
          Object.assign(new Error(`Native view navigated during script execution (${nextUrl})`), {
            code: 'VIEW_NAVIGATED',
            url: nextUrl,
          }),
        )
      }
      const onGone = () => {
        finishReject(Object.assign(new Error('Native view renderer process exited during script execution'), { code: 'VIEW_CRASHED' }))
      }
      const onDestroyed = () => {
        finishReject(Object.assign(new Error('Native view destroyed during script execution'), { code: 'VIEW_DESTROYED' }))
      }
      const timer = setTimeout(() => {
        finishReject(
          Object.assign(new Error(`Native view script execution timed out after ${timeoutMs}ms`), {
            code: 'VIEW_EXEC_TIMEOUT',
          }),
        )
      }, timeoutMs)
      if (abortOnNavigate) wc.once('did-navigate', onNav)
      wc.once('render-process-gone', onGone)
      wc.once('destroyed', onDestroyed)
      wc.executeJavaScript(script, true).then(
        (res) => finishResolve(res as T),
        (err) => finishReject(err instanceof Error ? err : new Error(String(err))),
      )
    })
  }

  private async sendDebuggerCommandWithTimeout<T = unknown>(
    wc: Electron.WebContents,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<T> {
    if (wc.isDestroyed()) throw new Error(`WebContents destroyed before CDP ${method}`)
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        if (!wc.isDestroyed()) {
          wc.removeListener('render-process-gone', onGone)
          wc.removeListener('destroyed', onDestroyed)
          wc.debugger.removeListener('detach', onDetach)
        }
      }
      const finishResolve = (val: T) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(val)
      }
      const finishReject = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const onGone = () => finishReject(new Error(`Renderer exited during CDP ${method}`))
      const onDestroyed = () => finishReject(new Error(`WebContents destroyed during CDP ${method}`))
      const onDetach = () => finishReject(new Error(`Debugger detached during CDP ${method}`))
      const timer = setTimeout(() => {
        finishReject(Object.assign(new Error(`CDP ${method} timed out after ${timeoutMs}ms`), { code: 'CDP_TIMEOUT' }))
      }, timeoutMs)
      wc.once('render-process-gone', onGone)
      wc.once('destroyed', onDestroyed)
      wc.debugger.once('detach', onDetach)
      wc.debugger.sendCommand(method, params).then(
        (res) => finishResolve(res as T),
        (err) => finishReject(err instanceof Error ? err : new Error(String(err))),
      )
    })
  }

  async executeInView<T = unknown>(key: string, script: string): Promise<T> {
    const entry = this.views.get(key)
    if (!entry || entry.view.webContents.isDestroyed()) {
      throw new Error(`Native view "${key}" is not initialized`)
    }
    return await this.executeJsWithGuard<T>(entry.view.webContents, script, { timeoutMs: 30_000, abortOnNavigate: true })
  }

  async executeInSubframes<T = unknown>(
    key: string,
    filter: { urlIncludes?: string; origin?: string },
    script: string,
  ): Promise<Array<{ url: string; result: T }>> {
    const entry = this.views.get(key)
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
        const result = (await Promise.race([
          frame.executeJavaScript(script, true),
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error('Subframe executeJavaScript timed out')), 6000),
          ),
        ])) as T
        if (result !== null && result !== undefined) {
          out.push({ url: frameUrl, result })
        }
      } catch {
        // Ignore detached or cross-origin frames that disappear mid-inspection.
      }
    }
    return out
  }

  async setViewFocusEmulation(key: string, enabled: boolean): Promise<void> {
    const entry = this.views.get(key)
    if (!entry || entry.view.webContents.isDestroyed()) return
    const wc = entry.view.webContents
    if (enabled) {
      this.ensureDebuggerAttached(entry)
      entry.focusEmulationHeld += 1
      await this.sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 6000).catch(() => {})
      return
    }
    entry.focusEmulationHeld = Math.max(0, entry.focusEmulationHeld - 1)
    if (entry.focusEmulationHeld === 0) {
      if (!wc.isDestroyed() && entry.debuggerAttached) {
        await this.sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 4000).catch(() => {})
      }
      this.maybeReleaseDebugger(entry)
    }
  }

  async replaceFocusedTextInView(
    key: string,
    text: string,
    selector?: string,
    opts?: { append?: boolean; skipClick?: boolean },
  ): Promise<void> {
    const entry = this.views.get(key)
    if (!entry || entry.view.webContents.isDestroyed()) {
      throw new Error(`Native view "${key}" is not initialized`)
    }
    const wc = entry.view.webContents
    const hadDebugger = entry.debuggerAttached
    this.ensureDebuggerAttached(entry)
    try {
      // Emulate page focus strictly inside Blink (zero OS window focus/show!) BEFORE focusing/clicking
      // the editor so ProseMirror/TipTap/Quill transition into an active EditorView state on Turn 2+.
      await this.sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 6000).catch(() => {})

      const appendMode = Boolean(opts?.append)
      // When appending (e.g. typing a filter after `@`), skip dispatching a mouse click on the editor
      // so Angular CDK / Radix OutsideClickDispatcher does NOT dismiss an open `@` mention popover!
      const shouldClick = opts?.skipClick === true ? false : !appendMode
      const clickPos = shouldClick
        ? await this.executeJsWithGuard<{ x: number; y: number } | null>(
            wc,
            `(() => {
                const sel = ${JSON.stringify(selector || '')};
                const append = ${JSON.stringify(appendMode)};
                const isVis = (n) => {
                  if (!n || !(n instanceof HTMLElement)) return false;
                  const r = n.getBoundingClientRect();
                  const st = getComputedStyle(n);
                  return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && parseFloat(st.opacity || '1') > 0 && !n.closest('[hidden],[inert],[aria-hidden="true"]');
                };
                const pick = () => {
                  if (!sel) return document.activeElement;
                  const all = [...document.querySelectorAll(sel)];
                  return all.find(isVis) || all[0] || document.activeElement;
                };
                const el = pick();
                if (!el || !(el instanceof HTMLElement)) return null;
                try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
                const r = el.getBoundingClientRect();
                el.focus();
                const clickX = append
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
        await this.sendDebuggerCommandWithTimeout(
          wc,
          'Input.dispatchMouseEvent',
          {
            type: 'mousePressed',
            x: clickPos.x,
            y: clickPos.y,
            button: 'left',
            buttons: 1,
            clickCount: 1,
          },
          6000,
        ).catch(() => {})
        await this.sendDebuggerCommandWithTimeout(
          wc,
          'Input.dispatchMouseEvent',
          {
            type: 'mouseReleased',
            x: clickPos.x,
            y: clickPos.y,
            button: 'left',
            clickCount: 1,
          },
          6000,
        ).catch(() => {})
      }

      // Select all contents (or collapse caret to end of last paragraph when append=true) while Blink focus emulation is active.
      await this.executeJsWithGuard<boolean>(
        wc,
        `(() => {
            const sel = ${JSON.stringify(selector || '')};
            const append = ${JSON.stringify(appendMode)};
            const isVis = (n) => {
              if (!n || !(n instanceof HTMLElement)) return false;
              const r = n.getBoundingClientRect();
              const st = getComputedStyle(n);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && parseFloat(st.opacity || '1') > 0 && !n.closest('[hidden],[inert],[aria-hidden="true"]');
            };
            const pick = () => {
              if (!sel) return document.activeElement;
              const all = [...document.querySelectorAll(sel)];
              return all.find(isVis) || all[0] || document.activeElement;
            };
            const el = pick();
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
        await this.sendDebuggerCommandWithTimeout(
          wc,
          'Input.dispatchKeyEvent',
          {
            type: 'rawKeyDown',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          },
          6000,
        ).catch(() => {})
        await this.sendDebuggerCommandWithTimeout(
          wc,
          'Input.dispatchKeyEvent',
          {
            type: 'keyUp',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          },
          6000,
        ).catch(() => {})
      }
      if (text) {
        await this.sendDebuggerCommandWithTimeout(wc, 'Input.insertText', { text }, 8000).catch(() => {})
      }
    } finally {
      if (!wc.isDestroyed() && entry.debuggerAttached && entry.focusEmulationHeld === 0) {
        await this.sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 4000).catch(() => {})
      }
      if (!hadDebugger && entry.focusEmulationHeld === 0) {
        this.maybeReleaseDebugger(entry)
      }
    }
  }

  async pressKeyInView(key: string, keyName: 'Enter' | 'Escape', selector?: string): Promise<void> {
    const entry = this.views.get(key)
    if (!entry || entry.view.webContents.isDestroyed()) {
      throw new Error(`Native view "${key}" is not initialized`)
    }
    const wc = entry.view.webContents
    const hadDebugger = entry.debuggerAttached
    this.ensureDebuggerAttached(entry)
    try {
      await this.sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 6000).catch(() => {})
      if (selector) {
        await this.executeJsWithGuard(
          wc,
          `(() => {
              const all = [...document.querySelectorAll(${JSON.stringify(selector)})];
              const el = all.find(n => {
                if (!(n instanceof HTMLElement)) return false;
                const r = n.getBoundingClientRect();
                const st = getComputedStyle(n);
                return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
              }) || all[0];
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
      await this.sendDebuggerCommandWithTimeout(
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
        await this.sendDebuggerCommandWithTimeout(
          wc,
          'Input.dispatchKeyEvent',
          {
            type: 'char',
            text: '\r',
            unmodifiedText: '\r',
          },
          6000,
        ).catch(() => {})
      }
      await this.sendDebuggerCommandWithTimeout(
        wc,
        'Input.dispatchKeyEvent',
        {
          type: 'keyUp',
          key: keyName,
          code: keyName,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
        },
        6000,
      ).catch(() => {})
    } finally {
      if (!wc.isDestroyed() && entry.debuggerAttached && entry.focusEmulationHeld === 0) {
        await this.sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 4000).catch(() => {})
      }
      if (!hadDebugger && entry.focusEmulationHeld === 0) {
        this.maybeReleaseDebugger(entry)
      }
    }
  }

  async clickInView(key: string, selector: string): Promise<boolean> {
    const entry = this.views.get(key)
    if (!entry || entry.view.webContents.isDestroyed()) {
      throw new Error(`Native view "${key}" is not initialized`)
    }
    const wc = entry.view.webContents
    const hadDebugger = entry.debuggerAttached
    this.ensureDebuggerAttached(entry)
    try {
      await this.sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 6000).catch(() => {})
      const clickPos = await this.executeJsWithGuard<{ x: number; y: number } | null>(
        wc,
        `(() => {
            const sel = ${JSON.stringify(selector || '')};
            if (!sel) return null;
            const isVis = (n) => {
              if (!n || !(n instanceof HTMLElement)) return false;
              const r = n.getBoundingClientRect();
              const st = getComputedStyle(n);
              return (
                r.width > 0 &&
                r.height > 0 &&
                st.visibility !== 'hidden' &&
                st.display !== 'none' &&
                parseFloat(st.opacity || '1') > 0 &&
                st.pointerEvents !== 'none' &&
                !n.closest('[hidden],[inert],[aria-hidden="true"]')
              );
            };
            const isEnabled = (n) =>
              !n.disabled &&
              n.getAttribute('aria-disabled') !== 'true' &&
              !n.classList?.contains('mat-mdc-button-disabled');
            const all = [...document.querySelectorAll(sel)];
            const el = all.find((n) => isVis(n) && isEnabled(n)) || all.find(isVis);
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
      await this.sendDebuggerCommandWithTimeout(
        wc,
        'Input.dispatchMouseEvent',
        {
          type: 'mouseMoved',
          x: clickPos.x,
          y: clickPos.y,
        },
        6000,
      ).catch(() => {})
      await this.sendDebuggerCommandWithTimeout(
        wc,
        'Input.dispatchMouseEvent',
        {
          type: 'mousePressed',
          x: clickPos.x,
          y: clickPos.y,
          button: 'left',
          buttons: 1,
          clickCount: 1,
        },
        6000,
      ).catch(() => {})
      await this.sendDebuggerCommandWithTimeout(
        wc,
        'Input.dispatchMouseEvent',
        {
          type: 'mouseReleased',
          x: clickPos.x,
          y: clickPos.y,
          button: 'left',
          clickCount: 1,
        },
        6000,
      ).catch(() => {})
      return true
    } finally {
      if (!wc.isDestroyed() && entry.debuggerAttached && entry.focusEmulationHeld === 0) {
        await this.sendDebuggerCommandWithTimeout(wc, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 4000).catch(() => {})
      }
      if (!hadDebugger && entry.focusEmulationHeld === 0) {
        this.maybeReleaseDebugger(entry)
      }
    }
  }

  async fetchInSession(
    providerId: string,
    url: string,
    init?: NativeFetchInit,
  ): Promise<NativeFetchResponse> {
    const configured = await this.getConfiguredSession(providerId)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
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
      try { init?.onResponseHeaders?.() } catch { /* non-fatal */ }
      const bodyText = await response.text()
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        url: response.url || url,
        headers: headersToRecord(response.headers),
        bodyText,
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async fetchBinaryInSession(
    providerId: string,
    url: string,
    init?: NativeFetchInit,
  ): Promise<NativeBinaryFetchResponse> {
    const configured = await this.getConfiguredSession(providerId)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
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
      try { init?.onResponseHeaders?.() } catch { /* non-fatal */ }
      const arrayBuf = await response.arrayBuffer()
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        url: response.url || url,
        headers: headersToRecord(response.headers),
        data: new Uint8Array(arrayBuf),
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async streamFetchInSession(
    providerId: string,
    url: string,
    init: NativeFetchInit | undefined,
    onChunk: (chunk: string | Uint8Array) => void,
    signal?: AbortSignal,
  ): Promise<NativeStreamResponseMeta> {
    const configured = await this.getConfiguredSession(providerId)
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
      try { init?.onResponseHeaders?.() } catch { /* non-fatal */ }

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
          await body.cancel().catch(() => {})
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

  private dispatchTapEvent(entry: ManagedView, tapEvent: NativeNetworkTapEvent): void {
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

  private ensureDebuggerAttached(entry: ManagedView): void {
    const wc = entry.view.webContents
    if (wc.isDestroyed()) throw new Error(`Native view "${entry.key}" is destroyed`)
    if (entry.debuggerAttached) return

    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach('1.3')
      }
      entry.debuggerAttached = true
    } catch (err) {
      throw new Error(`Failed to attach internal debugger on view "${entry.key}": ${err instanceof Error ? err.message : String(err)}`)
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
              this.maybeReleaseDebugger(entry)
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
              entry.recentTapUrls.set(msg.url, Date.now())
              if (msg.type === 'start') return
            } else if (msg.type === 'finished' || msg.type === 'failed') {
              const set = entry.activeTapStreamsByUrl.get(msg.url)
              if (set) {
                set.delete(reqKey)
                if (set.size === 0) entry.activeTapStreamsByUrl.delete(msg.url)
              }
              entry.recentTapUrls.set(msg.url, Date.now())
            }
            this.dispatchTapEvent(entry, {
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
            // Best-effort CDP response body delivery ONLY if page-level fetch/XHR stream tap missed the POST body
            void wc.debugger
              .sendCommand('Network.getResponseBody', { requestId })
              .then((res: { body?: string; base64Encoded?: boolean } | undefined) => {
                const stillUntapped =
                  (entry.activeTapStreamsByUrl.get(tracked.url)?.size ?? 0) === 0 &&
                  Date.now() - (entry.recentTapUrls.get(tracked.url) ?? 0) >= 2500
                if (
                  stillUntapped &&
                  res &&
                  typeof res.body === 'string' &&
                  res.body &&
                  !res.base64Encoded
                ) {
                  this.dispatchTapEvent(entry, {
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
                  this.dispatchTapEvent(entry, {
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
            // Only forward CDP loadingFinished when net-stream-tap is NOT actively draining this URL
            // (prevents premature sseParser.end() before net-stream-tap flushes its tail chunk).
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
        if (requestId) entry.requestsById.delete(requestId)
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
          entry.wsUrlsById.set(requestId, wsUrl)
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
        this.dispatchTapEvent(entry, tapEvent)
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

  private detachDebuggerSync(entry: ManagedView): void {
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

  private maybeReleaseDebugger(entry: ManagedView): void {
    if (entry.taps.size > 0 || entry.webSockets.size > 0 || entry.focusEmulationHeld > 0) return
    if (!entry.debuggerAttached) return
    this.detachDebuggerSync(entry)
  }

  private async injectFetchStreamTap(entry: ManagedView): Promise<void> {
    const wc = entry.view.webContents
    if (wc.isDestroyed()) return
    await this.executeJsWithGuard(wc, buildFetchStreamTapScript(), { timeoutMs: 8000 })
    entry.streamTapInjected = true
  }

  async openWebSocketInView(
    key: string,
    url: string,
    options: NativeWebSocketOptions | undefined,
    callbacks: NativeWebSocketCallbacks,
  ): Promise<NativeWebSocketHandle> {
    const entry = this.views.get(key)
    if (!entry || entry.view.webContents.isDestroyed()) {
      throw new Error(`Native view "${key}" is not initialized`)
    }

    this.ensureDebuggerAttached(entry)
    const wc = entry.view.webContents

    if (!entry.wsBridgeReady) {
      await this.sendDebuggerCommandWithTimeout(wc, 'Runtime.enable', undefined, 8000)
      await this.sendDebuggerCommandWithTimeout(wc, 'Runtime.addBinding', { name: WS_BINDING_NAME }, 8000)
      entry.wsBridgeReady = true
    }

    const wsId = `ws_${randomUUID()}`
    entry.webSockets.set(wsId, { id: wsId, callbacks })

    const protocolsJson = JSON.stringify(options?.protocols ?? [])
    const openScript = `(() => {
      const store = (window.__aexusNativeWsMap = window.__aexusNativeWsMap || new Map());
      const decoder = new TextDecoder('utf-8', { fatal: false });
      const emit = (payload) => {
        try {
          if (typeof window.${WS_BINDING_NAME} === 'function') {
            window.${WS_BINDING_NAME}(JSON.stringify(payload));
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
      await this.executeJsWithGuard(wc, openScript, { timeoutMs: 10_000 })
    } catch (err) {
      entry.webSockets.delete(wsId)
      this.maybeReleaseDebugger(entry)
      throw err
    }

    return {
      id: wsId,
      send: async (data: string | Uint8Array) => {
        if (wc.isDestroyed()) throw new Error('WebSocket view is destroyed')
        if (typeof data === 'string') {
          await this.executeJsWithGuard(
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
          await this.executeJsWithGuard(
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
          await this.executeJsWithGuard(
            wc,
            `(() => {
              const store = window.__aexusNativeWsMap;
              const ws = store?.get(${JSON.stringify(wsId)});
              if (ws) {
                store.delete(${JSON.stringify(wsId)});
                try { ws.close(${code !== undefined ? Number(code) : 1000}, ${JSON.stringify(reason ?? '')}); } catch {}
              }
            })()`,
            { timeoutMs: 5000 },
          ).catch(() => {})
        }
        this.maybeReleaseDebugger(entry)
      },
    }
  }

  async installNetworkTap(
    key: string,
    filter: NativeNetworkTapFilter,
    onEvent: (event: NativeNetworkTapEvent) => void,
  ): Promise<() => void> {
    const entry = this.views.get(key)
    if (!entry || entry.view.webContents.isDestroyed()) {
      throw new Error(`Native view "${key}" is not initialized`)
    }

    this.ensureDebuggerAttached(entry)
    const wc = entry.view.webContents

    if (!entry.networkEnabled) {
      await this.sendDebuggerCommandWithTimeout(wc, 'Network.enable', undefined, 8000)
      entry.networkEnabled = true
    }

    if (!entry.streamTapBindingReady) {
      await this.sendDebuggerCommandWithTimeout(wc, 'Runtime.enable', undefined, 8000)
      await this.sendDebuggerCommandWithTimeout(wc, 'Runtime.addBinding', { name: NET_STREAM_BINDING_NAME }, 8000)
      entry.streamTapBindingReady = true
    }

    if (!entry.streamTapInjected) {
      await this.injectFetchStreamTap(entry).catch(() => {})
    } else if (!wc.isDestroyed()) {
      await this.executeJsWithGuard(wc, 'window.__aexusNetStreamTapActive = true', { timeoutMs: 5000 }).catch(() => {})
    }

    const tapId = `tap_${randomUUID()}`
    if (entry.taps.size === 0) {
      entry.activeTapStreamsByUrl.clear()
      entry.recentTapUrls.clear()
    }
    entry.taps.set(tapId, { id: tapId, filter, onEvent })

    let removed = false
    return () => {
      if (removed) return
      removed = true
      entry.taps.delete(tapId)
      if (entry.taps.size === 0) {
        entry.activeTapStreamsByUrl.clear()
        entry.recentTapUrls.clear()
      }
      if (entry.taps.size === 0 && !wc.isDestroyed()) {
        void wc.executeJavaScript('window.__aexusNetStreamTapActive = false', true).catch(() => {})
        if (entry.networkEnabled && entry.debuggerAttached) {
          entry.networkEnabled = false
          void wc.debugger.sendCommand('Network.disable').catch(() => {})
        }
      }
      this.maybeReleaseDebugger(entry)
    }
  }

  async getCookies(providerId: string, url?: string): Promise<NativeCookie[]> {
    const configured = await this.getConfiguredSession(providerId)
    const rawCookies = await configured.session.cookies.get(url ? { url } : {})
    return rawCookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      expirationDate: c.expirationDate,
    }))
  }

  async importCookies(
    providerId: string,
    cookies: NativeImportCookie[],
  ): Promise<{ imported: number; skipped: number; failed: number; changed: number }> {
    const configured = await this.getConfiguredSession(providerId)
    const sess = configured.session
    let imported = 0
    let skipped = 0
    let failed = 0
    let changed = 0
    const nowSec = Date.now() / 1000
    const existingByKey = new Map<string, string>()
    try {
      const existing = await sess.cookies.get({})
      for (const c of existing) {
        const d = String(c.domain || '').trim().toLowerCase().replace(/^\.+/, '')
        existingByKey.set(`${d}|${c.path || '/'}|${c.name}`, c.value || '')
      }
    } catch {
      // Best-effort diff map.
    }

    for (const cookie of cookies) {
      if (!cookie || typeof cookie.name !== 'string' || !cookie.name || typeof cookie.domain !== 'string') {
        skipped += 1
        continue
      }
      if (SKIP_IMPORT_COOKIE_NAMES.has(cookie.name)) {
        skipped += 1
        continue
      }
      const trimmedDomain = cookie.domain.trim()
      const cleanDomain = trimmedDomain.replace(/^\.+/, '')
      if (!cleanDomain) {
        skipped += 1
        continue
      }

      const cookiePath = cookie.path?.startsWith('/') ? cookie.path : '/'
      const isHostPrefix = cookie.name.startsWith('__Host-')
      const isSecurePrefix = cookie.name.startsWith('__Secure-')
      const sameSite = normalizeCookieSameSite(cookie.sameSite)
      // Preserve non-secure cookies (e.g. Google SID/HSID/APISID with secure:false, sameSite:unspecified|lax);
      // only force secure:true when required by cookie prefix or SameSite=None.
      const secure = Boolean(cookie.secure || isHostPrefix || isSecurePrefix || sameSite === 'no_restriction')
      const effectivePath = isHostPrefix ? '/' : cookiePath
      const url = `${secure ? 'https' : 'http'}://${cleanDomain}${effectivePath}`
      const nextValue = typeof cookie.value === 'string' ? cookie.value : ''
      const diffKey = `${cleanDomain.toLowerCase()}|${effectivePath}|${cookie.name}`
      const prevValue = existingByKey.get(diffKey)
      if (prevValue !== undefined && prevValue === nextValue) {
        imported += 1
        continue
      }

      const details: Electron.CookiesSetDetails = {
        url,
        name: cookie.name,
        value: nextValue,
        path: effectivePath,
        secure,
        httpOnly: Boolean(cookie.httpOnly),
        sameSite,
      }

      if (!cookie.hostOnly && !isHostPrefix) {
        details.domain = trimmedDomain
      }
      if (!cookie.session && typeof cookie.expirationDate === 'number' && cookie.expirationDate > nowSec) {
        details.expirationDate = cookie.expirationDate
      } else if (cookie.session) {
        // Persist imported browser session cookies across Electron restarts so logins survive reloads.
        details.expirationDate = Math.floor(nowSec + 7 * 86400)
      }

      try {
        await sess.cookies.set(details)
        imported += 1
        changed += 1
      } catch {
        // Never log cookie values on failure.
        failed += 1
      }
    }

    if (changed > 0 && typeof sess.cookies.flushStore === 'function') {
      await sess.cookies.flushStore()
    }

    return { imported, skipped, failed, changed }
  }

  async reloadProviderViews(providerId: string): Promise<number> {
    if (this.disposed) return 0
    const targetPartition = this.getPartitionName(providerId)
    let reloaded = 0
    for (const entry of this.views.values()) {
      if (entry.partition !== targetPartition || entry.view.webContents.isDestroyed()) continue
      // Never reload views that have active streaming taps, WebSockets, or held focus interactions!
      if (entry.taps.size > 0 || entry.webSockets.size > 0 || entry.focusEmulationHeld > 0) continue
      const currentUrl = entry.view.webContents.getURL() || entry.url
      if (!currentUrl || currentUrl === 'about:blank') continue
      try {
        // If view was stuck on a login/redirect URL, reload back to the provider's app URL.
        const meta = PROVIDER_META[String(entry.providerId)]
        const onLogin = Boolean(meta?.loginUrlPatterns.some((re) => re.test(currentUrl)))
        if (onLogin && meta?.defaultUrl) {
          void this.loadUrlWithTimeout(entry.view.webContents, meta.defaultUrl).catch(() => {})
        } else {
          entry.view.webContents.reload()
        }
        reloaded += 1
      } catch {
        // Best-effort view reload.
      }
    }
    return reloaded
  }

  async getAuthStatus(providerId: string): Promise<NativeAuthStatus> {
    const checkedAt = new Date().toISOString()
    if (this.disposed) {
      return {
        providerId,
        authenticated: false,
        state: 'unavailable',
        checkedAt,
        detail: 'Native WebHost is disposed',
      }
    }

    const id = String(providerId)
    const meta = PROVIDER_META[id]
    const configured = await this.getConfiguredSession(providerId)
    const proxyInfo = await detectSystemProxyAsync()

    // Check if any warm view for this provider is currently blocked on a login or challenge page.
    let warmViewUrl: string | undefined
    let warmViewOnLoginPage = false
    for (const entry of this.views.values()) {
      if (String(entry.providerId) !== id || entry.view.webContents.isDestroyed()) continue
      const currentUrl = entry.view.webContents.getURL() || entry.url
      const title = entry.view.webContents.getTitle() || ''
      if (currentUrl && !/\/robots\.txt(?:$|\?)/i.test(currentUrl)) {
        warmViewUrl = currentUrl
      }
      if (CHALLENGE_URL_PATTERN.test(currentUrl) || CHALLENGE_TITLE_PATTERN.test(title)) {
        return {
          providerId,
          authenticated: false,
          state: 'challenge_required',
          url: currentUrl,
          proxyActive: proxyInfo.active,
          checkedAt,
          detail:
            id === 'grok'
              ? 'Grok requires a one-time security verification in app'
              : 'Interactive verification is required in app.',
        }
      }
      if (meta?.loginUrlPatterns.some((re) => re.test(currentUrl))) {
        warmViewOnLoginPage = true
      }
      if (
        id === 'gemini' &&
        currentUrl &&
        currentUrl !== 'about:blank' &&
        entry.taps.size === 0 &&
        entry.focusEmulationHeld === 0
      ) {
        try {
          const signedOut = await Promise.race<boolean>([
            entry.view.webContents
              .executeJavaScript(GEMINI_SIGNED_OUT_DETECT_EXPR, true)
              .then((val) => Boolean(val)),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
          ])
          if (signedOut) {
            return {
              providerId,
              authenticated: false,
              state: 'login_required',
              url: currentUrl,
              proxyActive: proxyInfo.active,
              checkedAt,
              detail: 'Sign in to Google in app',
            }
          }
        } catch {
          // Ignore transient DOM evaluation failures on navigating views.
        }
      }
    }

    // Inspect cookie presence/names ONLY (never log or expose cookie values).
    const cookieNames = new Set<string>()
    let grokBotWorkosJwtType: string | undefined
    const urlsToCheck = new Set<string>(meta?.cookieUrls ?? [])
    if (warmViewUrl && /^https?:\/\//i.test(warmViewUrl)) {
      urlsToCheck.add(warmViewUrl)
    }
    for (const targetUrl of urlsToCheck) {
      try {
        const list = await configured.session.cookies.get({ url: targetUrl })
        for (const c of list) {
          if (c.name && c.value) {
            cookieNames.add(c.name)
            if (id === 'grokbot' && c.name === 'WorkosCursorSessionToken' && !grokBotWorkosJwtType) {
              grokBotWorkosJwtType = decodeJwtPayloadMeta(c.value)?.type
            }
          }
        }
      } catch {
        // Ignore individual URL lookup failures.
      }
    }

    let state: NativeAuthState = 'login_required'
    let authenticated = false
    let detail = warmViewOnLoginPage
      ? 'Sign in inside Aexus Bot to continue.'
      : 'Sign in required'

    if (id === 'gemini') {
      const hasGeminiSignedInCookies =
        cookieNames.has('__Secure-1PSID') &&
        (cookieNames.has('SID') || cookieNames.has('HSID') || cookieNames.has('APISID'))
      if (hasGeminiSignedInCookies && !warmViewOnLoginPage) {
        state = 'ready'
        authenticated = true
        detail = 'Signed in'
      } else {
        state = 'login_required'
        authenticated = false
        detail = 'Sign in to Google in app'
      }
    } else if (id === 'grokbot') {
      const hasStoredSession = hasStoredGrokBotSessionToken()
      const envHome = process.env.AEXUS_BOT_HOME?.trim()
      const isolatedHome = Boolean(envHome && path.resolve(envHome) !== path.resolve(DEFAULT_APP_HOME))
      const hasLocalAppSecrets =
        process.platform === 'darwin' &&
        !isolatedHome &&
        process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS !== '1' &&
        fs.existsSync(path.join(process.env.HOME || '', 'Library', 'Application Support', 'Grok Bot', 'sand-secrets.json'))
      const hasSessionCookie = Boolean(meta?.authCookieNames.some((name) => cookieNames.has(name)))
      if (hasStoredSession || hasLocalAppSecrets) {
        state = 'ready'
        authenticated = true
        detail = hasStoredSession ? 'Grok Bot client session ready' : 'Grok Bot local client session ready'
      } else if (hasSessionCookie) {
        state = 'ready'
        authenticated = true
        detail =
          grokBotWorkosJwtType === 'web'
            ? 'Web credentials only (type=web); client sign-in required for full RPC session (BOT_SESSION_LOGIN_REQUIRED)'
            : 'Signed in'
      }
    } else if (id === 'claude_code') {
      const envHome = process.env.AEXUS_BOT_HOME?.trim()
      const isolatedHome = Boolean(envHome && path.resolve(envHome) !== path.resolve(DEFAULT_APP_HOME))
      if (!isolatedHome && process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS !== '1') {
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 1500)
          const res = await fetch('http://127.0.0.1:8766/api/status', { signal: controller.signal }).finally(() =>
            clearTimeout(timer),
          )
          if (res.ok) {
            const data = (await res.json().catch(() => null)) as { pools?: Array<{ connected?: boolean; label?: string }> } | null
            const connectedPools = (data?.pools ?? []).filter((p) => p?.connected)
            if (connectedPools.length > 0) {
              state = 'ready'
              authenticated = true
              detail = `Local Claude portal connected (${connectedPools.map((p) => p.label).filter(Boolean).join(', ')})`
            } else {
              detail = 'Local Claude portal running; sign in to connect an account'
            }
          }
        } catch {
          detail = 'Local Claude portal (127.0.0.1:8766) is not running'
        }
      }
    } else if (meta && meta.authCookieNames.length > 0) {
      const hasSessionCookie = meta.authCookieNames.some((name) => cookieNames.has(name))
      if (hasSessionCookie) {
        state = 'ready'
        authenticated = true
        detail = 'Signed in'
      }
    } else if (cookieNames.size > 0) {
      state = 'ready'
      authenticated = true
      detail = 'Session active'
    }

    return {
      providerId,
      authenticated,
      state,
      url: warmViewUrl ?? meta?.defaultUrl,
      proxyActive: proxyInfo.active,
      checkedAt,
      detail,
    }
  }

  private getWindowZoomFactor(win: BrowserWindow): number {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return 1
    try {
      const z = win.webContents.getZoomFactor()
      return Number.isFinite(z) && z > 0 ? z : 1
    } catch {
      return 1
    }
  }

  private detachViewInternal(key?: string): { detached: boolean; key?: string } {
    const targetKey = key ?? this.activeView?.key
    if (!targetKey) return { detached: false }
    if (key && this.activeView && this.activeView.key !== key) {
      const targetEntry = this.views.get(key)
      if (!targetEntry || !targetEntry.attached) {
        return { detached: false, key }
      }
    }

    const entry = this.views.get(targetKey)
    const win = this.getMainWindow()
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

    if (this.activeView?.key === targetKey) {
      this.activeView = null
      this.lastRawBounds = null
    }

    return { detached: Boolean(entry), key: targetKey }
  }

  async attachView(opts: NativeAttachViewOptions): Promise<NativeActiveViewState> {
    if (this.disposed) throw new Error('ElectronNativeWebHost is disposed')
    const seq = ++this.attachSeq
    const providerId = opts.providerId ?? 'gemini'
    const handle = await this.ensureView(opts.key, providerId, opts.url)
    const entry = this.views.get(opts.key)

    // If a newer attachView, detachView, or dispose() occurred while awaiting navigation,
    // abort without attaching so stale WebContentsViews can never trap over HTML overlays.
    if (seq !== this.attachSeq || this.disposed) {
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

    const win = this.getMainWindow()
    if (this.activeView && this.activeView.key !== opts.key) {
      this.detachViewInternal(this.activeView.key)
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
        this.lastRawBounds = { ...opts.bounds }
        const clamped = clampBounds(opts.bounds, win.getContentBounds(), this.getWindowZoomFactor(win))
        entry.view.setBounds(clamped)
        appliedBounds = clamped
      } else {
        this.lastRawBounds = null
      }
    }

    this.activeView = {
      key: opts.key,
      target: opts.target,
      id: opts.id,
      providerId,
      visible: entry.attached,
      url: entry.url || handle.url,
      bounds: appliedBounds,
    }

    return { ...this.activeView }
  }

  async setBounds(bounds: NativeViewBounds): Promise<NativeActiveViewState | null> {
    if (!this.activeView) return null
    const entry = this.views.get(this.activeView.key)
    const win = this.getMainWindow()
    if (!entry || !entry.attached || !win || win.isDestroyed() || entry.view.webContents.isDestroyed()) {
      return null
    }
    this.lastRawBounds = { ...bounds }
    const clamped = clampBounds(bounds, win.getContentBounds(), this.getWindowZoomFactor(win))
    entry.view.setBounds(clamped)
    this.activeView = { ...this.activeView, bounds: clamped }
    return { ...this.activeView }
  }

  reapplyBoundsForZoom(): void {
    if (!this.activeView || !this.lastRawBounds) return
    const entry = this.views.get(this.activeView.key)
    const win = this.getMainWindow()
    if (!entry || !entry.attached || !win || win.isDestroyed() || entry.view.webContents.isDestroyed()) {
      return
    }
    const clamped = clampBounds(this.lastRawBounds, win.getContentBounds(), this.getWindowZoomFactor(win))
    entry.view.setBounds(clamped)
    this.activeView = { ...this.activeView, bounds: clamped }
  }

  async detachView(key?: string): Promise<{ detached: boolean; key?: string }> {
    // Always bump attachSeq so any in-flight attachView() aborts even if nothing is attached yet.
    this.attachSeq += 1
    return this.detachViewInternal(key)
  }

  async navigateView(key: string, url: string): Promise<{ key: string; url: string }> {
    const entry = this.views.get(key)
    if (!entry || entry.view.webContents.isDestroyed()) {
      throw new Error(`Native view "${key}" is not initialized`)
    }
    const validatedUrl = assertValidNavigationUrl(url, entry.providerId)
    await this.loadUrlWithTimeout(entry.view.webContents, validatedUrl)
    entry.url = entry.view.webContents.getURL() || validatedUrl
    if (this.activeView?.key === key) {
      this.activeView = { ...this.activeView, url: entry.url }
    }
    return { key, url: entry.url }
  }

  getActiveViewState(): NativeActiveViewState | null {
    return this.activeView ? { ...this.activeView } : null
  }

  async openAuthWindow(
    providerId: string,
    url?: string,
  ): Promise<{ opened: boolean; providerId: string; url: string; auth?: NativeAuthStatus }> {
    let resolvedTargetUrl = url || defaultUrlForProvider(String(providerId))
    let pkceSession: { cancel: () => void; pollPromise: Promise<unknown> } | null = null

    if (String(providerId) === 'grokbot' && !url && !this.disposed && !this.isHiddenMode() && !hasStoredGrokBotSessionToken()) {
      try {
        const mod = await import('../bot-bridge/grok-bot-native')
        const started = mod.startGrokBotPkceLogin()
        resolvedTargetUrl = started.loginUrl
        pkceSession = { cancel: started.cancel, pollPromise: started.pollPromise }
      } catch {
        // Fall back to default Cursor URL if PKCE helper cannot start.
      }
    }

    const targetUrl = assertValidNavigationUrl(resolvedTargetUrl, providerId)
    if (this.disposed || this.isHiddenMode()) {
      pkceSession?.cancel()
      const auth = await this.getAuthStatus(providerId).catch(() => undefined)
      return { opened: false, providerId, url: targetUrl, auth }
    }

    const configured = await this.getConfiguredSession(providerId)
    const partition = this.getPartitionName(providerId)
    const existing = this.authWindows.get(partition)
    if (existing && !existing.isDestroyed()) {
      if ((url || pkceSession) && existing.webContents.getURL() !== targetUrl) {
        void existing.loadURL(targetUrl).catch(() => {})
      }
      if (pkceSession) {
        const activePkce = pkceSession
        existing.once('closed', () => activePkce.cancel())
        void activePkce.pollPromise
          .then(() => {
            if (!existing.isDestroyed()) existing.close()
          })
          .catch(() => {})
      }
      existing.show()
      existing.focus()
      const auth = await this.getAuthStatus(providerId).catch(() => undefined)
      return { opened: true, providerId, url: targetUrl, auth }
    }

    const authWin = new BrowserWindow({
      width: 960,
      height: 760,
      minWidth: 520,
      minHeight: 540,
      show: true,
      title: `Sign in — ${String(providerId)}`,
      autoHideMenuBar: true,
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    })

    authWin.webContents.setUserAgent(configured.cleanUserAgent)
    this.configurePopupPolicy(authWin.webContents, partition, configured.cleanUserAgent)
    this.authWindows.set(partition, authWin)

    authWin.on('closed', () => {
      pkceSession?.cancel()
      if (this.authWindows.get(partition) === authWin) {
        this.authWindows.delete(partition)
      }
      void this.reloadProviderViews(providerId).catch(() => {})
    })

    if (pkceSession) {
      const activePkce = pkceSession
      void activePkce.pollPromise
        .then(() => {
          if (!authWin.isDestroyed()) authWin.close()
        })
        .catch(() => {})
    }

    void authWin.loadURL(targetUrl).catch(() => {})
    const auth = await this.getAuthStatus(providerId).catch(() => undefined)
    return { opened: true, providerId, url: targetUrl, auth }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.attachSeq += 1
    this.lastRawBounds = null

    const win = this.getMainWindow()
    for (const entry of this.views.values()) {
      entry.taps.clear()
      this.closeAllWebSocketsOnView(entry, 1000, 'Host disposed')
      entry.requestsById.clear()
      entry.wsUrlsById.clear()
      if (entry.attached && win && !win.isDestroyed()) {
        try {
          win.contentView.removeChildView(entry.view)
        } catch {
          // Ignore teardown errors.
        }
      }
      entry.attached = false

      const wc = entry.view.webContents
      if (!wc.isDestroyed()) {
        this.detachDebuggerSync(entry)
        try {
          wc.close({ waitForBeforeUnload: false })
        } catch {
          // Ignore close errors during quit.
        }
      }
    }
    this.views.clear()
    this.activeView = null

    for (const authWin of this.authWindows.values()) {
      if (!authWin.isDestroyed()) {
        try {
          authWin.destroy()
        } catch {
          // Ignore destroy errors.
        }
      }
    }
    this.authWindows.clear()

    for (const popup of this.openPopups) {
      if (!popup.isDestroyed()) {
        try {
          popup.destroy()
        } catch {
          // Ignore destroy errors.
        }
      }
    }
    this.openPopups.clear()
  }
}
