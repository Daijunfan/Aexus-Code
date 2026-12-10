import { execFileSync } from 'node:child_process'
import { createDecipheriv, createHash, pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { APP_HOME, DEFAULT_APP_HOME } from '../../shared/core-paths'
import type { BotBinding, BotFile, BotProvider } from '../../shared/bot-workers'
import type { ChatComposerChoice } from '../../shared/bot-skills'
import { getNativeWebHost } from './native-host'
import { withProviderSend } from './provider-send'
import type {
  BotStreamEvent,
  BotTransport,
  BotTransportAgentLiveStatus,
  BotTransportConfigurePatch,
  BotTransportControlAction,
  BotTransportDirectoryItem,
  BotTransportMessage,
  BotTransportSendFile,
  BotTransportUploadSource,
  BotTransportWatchOptions,
} from './transport'

const DEFAULT_RPC_BASE = 'https://api2.cursor.sh/aiserver.v1.GrokBotService'
const DEFAULT_ONBOARDING_ORIGIN = 'https://cursor.com'
const DEFAULT_PKCE_LOGIN_ORIGIN = 'https://www.cursor.com'
const CURSOR_API_ORIGIN = 'https://api2.cursor.sh'
const GROKBOT_PARTITION_PROVIDER = 'grokbot' as const
const CONNECT_MAX_FRAME_BYTES = 32 * 1024 * 1024
const WATCH_QUIET_MS = 3_000
const BACKOFF_BASE_MS = 1_000
const BACKOFF_MAX_MS = 30_000
const POLL_MS = 1_500
const AGENTS_CACHE_TTL_MS = 10_000
const TOKEN_EXPIRY_BUFFER_MS = 30_000

const SESSION_REQUIRED_METHODS = new Set([
  'ListGrokBotTranscriptEntries',
  'ListGrokBotAgentStatuses',
  'SendGrokBotUserMessage',
  'WatchGrokBotTranscripts',
  'InterruptGrokBotAgentRun',
  'CreateGrokBotAgent',
  'CreateGrokBotTemporalAgent',
  'CreateGrokBotRoom',
  'DeleteGrokBotAgent',
  'UpdateGrokBotAgent',
  'DuplicateGrokBotAgent',
  'SetGrokBotMainAgent',
  'StartFreshGrokBotConversation',
  'SetGrokBotRoomMembers',
  'BeginGrokBotAttachmentUpload',
  'UploadGrokBotAgentAttachmentChunk',
  'CompleteGrokBotAttachmentUpload',
  'ReadGrokBotAgentAttachmentChunk',
  'ListGrokBotAgentSkills',
])

const BOT_SESSION_LOGIN_REQUIRED_MESSAGE =
  'BOT_SESSION_LOGIN_REQUIRED: Grok Bot 需在应用内完成一次 Cursor 客户端授权（Chrome 网页 Cookie 仅支持目录列表）'

export type GrokBotJwtClaims = {
  type?: string
  exp?: number
}

/**
 * Decode ONLY `.type` and `.exp` from a JWT payload segment without logging or exposing the token.
 */
export function inspectJwtClaims(token: string | undefined | null): GrokBotJwtClaims | null {
  if (typeof token !== 'string') return null
  const parts = token.trim().split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const parsed = JSON.parse(json)
    if (!parsed || typeof parsed !== 'object') return null
    return {
      type: typeof parsed.type === 'string' ? parsed.type : undefined,
      exp: typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp : undefined,
    }
  } catch {
    return null
  }
}

function isTokenExpired(claims: GrokBotJwtClaims | null): boolean {
  if (!claims || typeof claims.exp !== 'number') return false
  return Date.now() >= claims.exp * 1000 - TOKEN_EXPIRY_BUFFER_MS
}

export type GrokBotPersistedSession = {
  accessToken: string
  refreshToken?: string
  updatedAt: string
}

export function getGrokBotSessionStorePath(): string {
  const home = process.env.AEXUS_BOT_HOME?.trim() || APP_HOME
  return path.join(home, 'grokbot-session.json')
}

export function readPersistedGrokBotSession(): GrokBotPersistedSession | null {
  const filePath = getGrokBotSessionStorePath()
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    const accessToken = typeof parsed?.accessToken === 'string' ? parsed.accessToken.trim() : ''
    if (!accessToken) return null
    const refreshToken =
      typeof parsed?.refreshToken === 'string' && parsed.refreshToken.trim()
        ? parsed.refreshToken.trim()
        : undefined
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : '',
    }
  } catch {
    return null
  }
}

export function savePersistedGrokBotSession(session: {
  accessToken: string
  refreshToken?: string
}): void {
  const accessToken = session.accessToken?.trim()
  if (!accessToken) {
    throw new Error('Cannot save empty Grok Bot session token.')
  }
  const filePath = getGrokBotSessionStorePath()
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const payload: GrokBotPersistedSession = {
    accessToken,
    ...(session.refreshToken?.trim() ? { refreshToken: session.refreshToken.trim() } : {}),
    updatedAt: new Date().toISOString(),
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(tmpPath, 0o600)
  fs.renameSync(tmpPath, filePath)
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    // Best-effort permission hardening on platforms without POSIX chmod semantics.
  }
}

export function clearPersistedGrokBotSession(): void {
  try {
    fs.rmSync(getGrokBotSessionStorePath(), { force: true })
  } catch {
    // Ignore missing file.
  }
}

const GROK_APP_SECRETS_PATH = path.join(os.homedir(), 'Library', 'Application Support', 'Grok Bot', 'sand-secrets.json')
const GROK_APP_KEYCHAIN_SERVICE = 'Grok Bot Safe Storage'
const GROK_APP_KEYCHAIN_ACCOUNT = 'Grok Bot Key'
let localGrokAppTokenCache: { token: string; cachedAt: number } | null = null
let localGrokAppDeniedUntil = 0

function isUsingIsolatedTestHome(): boolean {
  const envHome = process.env.AEXUS_BOT_HOME?.trim()
  if (!envHome) return false
  try {
    return path.resolve(envHome) !== path.resolve(DEFAULT_APP_HOME)
  } catch {
    return true
  }
}

function decryptChromiumSafeStorageV10(blob: string, password: string): string | null {
  if (typeof blob !== 'string' || !blob) return null
  if (blob.startsWith('plaintext:v1:')) {
    return blob.slice('plaintext:v1:'.length).trim() || null
  }
  if (!blob.startsWith('djEw')) return null
  try {
    const padded = blob + '='.repeat((4 - (blob.length % 4)) % 4)
    const raw = Buffer.from(padded, 'base64')
    if (raw.subarray(0, 3).toString('latin1') !== 'v10') return null
    const key = pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
    const iv = Buffer.alloc(16, 0x20)
    const decipher = createDecipheriv('aes-128-cbc', key, iv)
    decipher.setAutoPadding(false)
    const plain = Buffer.concat([decipher.update(raw.subarray(3)), decipher.final()])
    const pad = plain[plain.length - 1]
    if (!pad || pad > 16) return null
    return plain.subarray(0, plain.length - pad).toString('utf8').trim() || null
  } catch {
    return null
  }
}

/**
 * Reuse the locally signed-in official `Grok Bot.app` session in memory via macOS Keychain ACL
 * (never written to disk, never logged, disabled in isolated test homes).
 */
export function readLocalGrokBotAppToken(forceRefresh = false): string | null {
  if (process.platform !== 'darwin') return null
  if (isUsingIsolatedTestHome() || process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS === '1') return null
  if (!forceRefresh && localGrokAppTokenCache && Date.now() - localGrokAppTokenCache.cachedAt < 60_000) {
    const claims = inspectJwtClaims(localGrokAppTokenCache.token)
    if (!isTokenExpired(claims)) return localGrokAppTokenCache.token
    localGrokAppTokenCache = null
  }
  if (!forceRefresh && Date.now() < localGrokAppDeniedUntil) return null
  if (!fs.existsSync(GROK_APP_SECRETS_PATH)) return null

  try {
    const rawJson = JSON.parse(fs.readFileSync(GROK_APP_SECRETS_PATH, 'utf8')) as Record<string, any>
    const accounts =
      typeof rawJson['cursor-accounts'] === 'string'
        ? (JSON.parse(rawJson['cursor-accounts']) as Record<string, any>)
        : (rawJson['cursor-accounts'] as Record<string, any>)
    const activeId = typeof accounts?.active === 'string' ? accounts.active : ''
    const account = activeId ? accounts?.accounts?.[activeId] : null
    const encryptedToken = typeof account?.['cursor-access-token'] === 'string' ? account['cursor-access-token'] : ''
    if (!encryptedToken) return null

    if (encryptedToken.startsWith('plaintext:v1:')) {
      const plain = encryptedToken.slice('plaintext:v1:'.length).trim()
      if (plain && !isTokenExpired(inspectJwtClaims(plain))) {
        localGrokAppTokenCache = { token: plain, cachedAt: Date.now() }
        return plain
      }
      return null
    }

    const password = execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', GROK_APP_KEYCHAIN_SERVICE, '-a', GROK_APP_KEYCHAIN_ACCOUNT, '-w'],
      { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    if (!password) return null

    const token = decryptChromiumSafeStorageV10(encryptedToken, password)
    if (!token || isTokenExpired(inspectJwtClaims(token))) return null
    localGrokAppTokenCache = { token, cachedAt: Date.now() }
    return token
  } catch {
    localGrokAppDeniedUntil = Date.now() + 60_000
    return null
  }
}

export type GrokBotPkceLoginOptions = {
  pollIntervalMs?: number
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  loginOrigin?: string
  apiOrigin?: string
}

export type GrokBotPkceLoginHandle = {
  uuid: string
  loginUrl: string
  /** Promise that resolves once Cursor PKCE login is approved and persisted (alias of waitForToken()). */
  readonly pollPromise: Promise<{ authenticated: true; tokenType?: string }>
  waitForToken: () => Promise<{ authenticated: true; tokenType?: string }>
  cancel: () => void
}

/**
 * Start Cursor's official OAuth PKCE client login flow and persist the approved session token
 * under `$AEXUS_BOT_HOME/grokbot-session.json` (0600) without touching third-party Keychains.
 * Supports both `startGrokBotPkceLogin(openUrl, options?)` and `startGrokBotPkceLogin(options?)`.
 */
export function startGrokBotPkceLogin(
  openUrlOrOptions?: ((url: string) => void | Promise<void>) | GrokBotPkceLoginOptions,
  maybeOptions?: GrokBotPkceLoginOptions,
): GrokBotPkceLoginHandle {
  const openUrl = typeof openUrlOrOptions === 'function' ? openUrlOrOptions : undefined
  const options: GrokBotPkceLoginOptions =
    typeof openUrlOrOptions === 'function' ? (maybeOptions ?? {}) : (openUrlOrOptions ?? {})

  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const uuid = randomUUID()
  const loginOrigin = (options.loginOrigin || DEFAULT_PKCE_LOGIN_ORIGIN).replace(/\/+$/, '')
  const apiOrigin = (options.apiOrigin || CURSOR_API_ORIGIN).replace(/\/+$/, '')
  const loginUrl =
    `${loginOrigin}/loginDeepControl?challenge=${encodeURIComponent(challenge)}` +
    `&uuid=${encodeURIComponent(uuid)}&mode=login`
  const pollUrl =
    `${apiOrigin}/auth/poll?uuid=${encodeURIComponent(uuid)}` +
    `&verifier=${encodeURIComponent(verifier)}`

  const pollIntervalMs = Math.max(250, options.pollIntervalMs ?? 1_500)
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 5 * 60_000)

  let cancelled = false
  let activeAbort: AbortController | null = null
  let waitTimer: ReturnType<typeof setTimeout> | null = null
  let pollPromiseCache: Promise<{ authenticated: true; tokenType?: string }> | null = null

  const cancel = () => {
    cancelled = true
    if (waitTimer) {
      clearTimeout(waitTimer)
      waitTimer = null
    }
    activeAbort?.abort()
    activeAbort = null
  }

  if (options.signal) {
    if (options.signal.aborted) {
      cancel()
    } else {
      options.signal.addEventListener('abort', cancel, { once: true })
    }
  }

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (cancelled) {
        resolve()
        return
      }
      waitTimer = setTimeout(() => {
        waitTimer = null
        resolve()
      }, ms)
    })

  const pollOnce = async (): Promise<{ ok: boolean; status: number; bodyText: string }> => {
    const host = !options.fetchImpl ? getNativeWebHost() : null
    if (host?.isAvailable()) {
      const res = await host.fetchInSession(GROKBOT_PARTITION_PROVIDER, pollUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: 15_000,
      })
      return { ok: res.ok, status: res.status, bodyText: res.bodyText }
    }

    const fetchFn = options.fetchImpl ?? globalThis.fetch
    const controller = new AbortController()
    activeAbort = controller
    const timer = setTimeout(() => controller.abort(), 15_000)
    timer.unref?.()
    try {
      const res = await fetchFn(pollUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      })
      const bodyText = await res.text()
      return { ok: res.ok, status: res.status, bodyText }
    } finally {
      clearTimeout(timer)
      if (activeAbort === controller) activeAbort = null
    }
  }

  const runPoll = async (): Promise<{ authenticated: true; tokenType?: string }> => {
    const deadline = Date.now() + timeoutMs
    while (!cancelled && Date.now() < deadline) {
      try {
        const res = await pollOnce()
        if (res.ok && res.bodyText.trim()) {
          let parsed: any = null
          try {
            parsed = JSON.parse(res.bodyText)
          } catch {
            parsed = null
          }
          const accessToken =
            typeof parsed?.accessToken === 'string'
              ? parsed.accessToken.trim()
              : typeof parsed?.access_token === 'string'
                ? parsed.access_token.trim()
                : ''
          if (accessToken) {
            const refreshToken =
              typeof parsed?.refreshToken === 'string'
                ? parsed.refreshToken.trim()
                : typeof parsed?.refresh_token === 'string'
                  ? parsed.refresh_token.trim()
                  : undefined
            savePersistedGrokBotSession({ accessToken, refreshToken })
            grokBotNativeTransport.setSessionToken(accessToken)
            const claims = inspectJwtClaims(accessToken)
            return { authenticated: true, tokenType: claims?.type }
          }
        }
      } catch {
        // Transient poll network/timeout errors are retried until deadline or cancel.
      }
      if (cancelled || Date.now() >= deadline) break
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())))
    }

    if (cancelled) {
      throw Object.assign(new Error('Grok Bot Cursor PKCE login was cancelled.'), {
        code: 'BOT_LOGIN_CANCELLED',
      })
    }
    throw Object.assign(new Error('Grok Bot Cursor PKCE login timed out before approval.'), {
      code: 'BOT_LOGIN_TIMEOUT',
    })
  }

  const waitForToken = () => {
    if (!pollPromiseCache) {
      pollPromiseCache = runPoll()
    }
    return pollPromiseCache
  }

  if (openUrl) {
    void Promise.resolve(openUrl(loginUrl)).catch(() => {})
    void waitForToken()
  }

  return {
    uuid,
    loginUrl,
    get pollPromise() {
      return waitForToken()
    },
    waitForToken,
    cancel,
  }
}

export type GrokBotNativeOptions = {
  /** Override Connect RPC base URL for deterministic tests. */
  rpcBase?: string
  /** Explicit bearer token for isolated tests (NEVER reads third-party Keychain or sand-secrets.json). */
  accessToken?: string
  /** Optional custom fetch for isolated tests. */
  fetchImpl?: typeof fetch
  /** Force direct Node fetch instead of Electron NativeWebHost. */
  forceDirectNode?: boolean
}

type GrokBotAgentRaw = {
  id?: string
  agentId?: string
  legacyAgentId?: string
  name?: string
  description?: string
  title?: string
  avatarShape?: string
  avatarColor?: string
  avatarUrl?: string
  avatarImageUrl?: string
  profileImageUrl?: string
  avatar?: { shape?: string; color?: string; url?: string; imageUrl?: string }
  role?: string
  isMain?: boolean
  kind?: string | number
  memberAgentIds?: string[]
  viewerIsOwner?: boolean
  viewerCanManage?: boolean
  updatedAtMs?: number | string
}

type GrokBotEntryRaw = {
  seq?: number | string
  updatedSeq?: number | string
  entryId?: string
  entryKind?: string
  agentId?: string
  agent_id?: string
  sessionId?: string
  session_id?: string
  body?: string | Record<string, any>
}

function extractGrokAgentId(obj: unknown): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  const rec = obj as Record<string, any>
  const direct = rec.agentId ?? rec.agent_id ?? rec.botId ?? rec.bot_id
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  if (rec.cursor && typeof rec.cursor === 'object') {
    const nested = rec.cursor.agentId ?? rec.cursor.agent_id
    if (typeof nested === 'string' && nested.trim()) return nested.trim()
  }
  return undefined
}

type GrokBotDecodedBody = {
  kind?: string
  role?: string
  content?: string
  clientNonce?: string
  requestId?: string
  timestampMs?: number | string
  toAgent?: unknown
  fromAgent?: unknown
  author?: {
    id?: string
    agentId?: string
    name?: string
    kind?: string
  }
  message?: {
    type?: string
    content?: string | Array<string | { text?: string; content?: string }>
  }
}

export type ConnectDecodedFrame = {
  flag: number
  json: Record<string, any>
}

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

/**
 * Encode a JSON payload into Connect's 5-byte binary streaming envelope:
 * [flag: 1 byte (0x00=data, 0x02=endStream), length: 4 bytes UInt32BE, UTF-8 JSON bytes].
 */
export function encodeConnectEnvelope(payloadObj: unknown, flag = 0x00): Buffer {
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8')
  const head = Buffer.alloc(5)
  head[0] = flag
  head.writeUInt32BE(payload.length, 1)
  return Buffer.concat([head, payload])
}

/**
 * Stateful incremental decoder for Connect server-streaming 5-byte binary envelopes.
 * Safely handles split TCP/HTTP chunks and multi-frame chunks.
 */
export class ConnectFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)
  private readonly maxFrameBytes: number

  constructor(maxFrameBytes = CONNECT_MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes
  }

  push(chunk: Buffer | Uint8Array | string): ConnectDecodedFrame[] {
    const incoming =
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)

    if (!incoming.length) return []
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, incoming]) : incoming

    const frames: ConnectDecodedFrame[] = []
    while (this.buffer.length >= 5) {
      const flag = this.buffer[0]
      const len = this.buffer.readUInt32BE(1)
      if (len > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0)
        throw new Error(`Grok Bot Connect frame exceeds max size (${len} bytes).`)
      }
      if (this.buffer.length < 5 + len) break

      const rawPayload = this.buffer.subarray(5, 5 + len)
      this.buffer = this.buffer.length === 5 + len ? Buffer.alloc(0) : this.buffer.subarray(5 + len)

      let payload: Buffer = rawPayload
      if ((flag & 0x01) !== 0 && payload.length > 0) {
        try {
          payload = gunzipSync(payload)
        } catch {
          // Leave raw payload if decompression fails so endStream errors are still surfaced.
        }
      }

      let json: Record<string, any> = {}
      if (payload.length > 0) {
        const text = payload.toString('utf8')
        try {
          const parsed = JSON.parse(text)
          if (parsed && typeof parsed === 'object') json = parsed
        } catch {
          if ((flag & 0x02) !== 0) {
            json = { error: { message: text.slice(0, 500) } }
          } else {
            continue
          }
        }
      }
      frames.push({ flag, json })
    }
    return frames
  }

  reset(): void {
    this.buffer = Buffer.alloc(0)
  }
}

export function decodeGrokBotEntryBody(raw: GrokBotEntryRaw): GrokBotDecodedBody | null {
  if (!raw) return null
  if (raw.body && typeof raw.body === 'object') return raw.body as GrokBotDecodedBody
  if (typeof raw.body !== 'string' || !raw.body.trim()) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw.body, 'base64').toString('utf8'))
    return parsed && typeof parsed === 'object' ? (parsed as GrokBotDecodedBody) : null
  } catch {
    return null
  }
}

function extractReplyText(body: GrokBotDecodedBody): string {
  const msg = body?.message
  if (!msg) return ''
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : part?.text || part?.content || ''))
      .join('')
  }
  return ''
}

const DEFAULT_GROK_BOT_CONNECTORS: ChatComposerChoice[] = []

export class GrokBotNativeTransport implements BotTransport {
  readonly id = 'grok-bot-native'

  private readonly options: GrokBotNativeOptions
  private cachedToken: string | null = null
  private agentsCache: { at: number; items: BotTransportDirectoryItem[] } | null = null
  private readonly recentlyCreated = new Map<string, { item: BotTransportDirectoryItem; expiresAt: number }>()
  private readonly skillsCacheByAgent = new Map<string, { at: number; items: ChatComposerChoice[] }>()
  private readonly recentSentAgentByRequestId = new Map<string, string>()

  private rememberSentRequest(requestId: string, agentId: string): void {
    if (!requestId || !agentId) return
    this.recentSentAgentByRequestId.set(requestId, agentId)
    if (this.recentSentAgentByRequestId.size > 500) {
      const oldest = this.recentSentAgentByRequestId.keys().next().value
      if (oldest) this.recentSentAgentByRequestId.delete(oldest)
    }
  }

  constructor(options: GrokBotNativeOptions = {}) {
    this.options = options
  }

  supports(platform: BotProvider): boolean {
    return platform === 'grok'
  }

  private getRpcBase(): string {
    return (
      this.options.rpcBase ||
      process.env.AEXUS_BOT_GROK_RPC_BASE ||
      DEFAULT_RPC_BASE
    ).replace(/\/+$/, '')
  }

  private getExplicitToken(): string | undefined {
    const token =
      this.options.accessToken ||
      process.env.AEXUS_BOT_GROKBOT_TOKEN ||
      process.env.AEXUS_BOT_GROK_TOKEN
    return token?.trim() || undefined
  }

  private useNativeHost(): boolean {
    if (this.options.forceDirectNode || this.options.fetchImpl) return false
    if (this.getExplicitToken()) return false
    const host = getNativeWebHost()
    return Boolean(host?.isAvailable())
  }

  clearAuthCache(): void {
    this.cachedToken = null
    this.agentsCache = null
  }

  setSessionToken(token: string | null): void {
    this.cachedToken = token?.trim() || null
  }

  private readValidPersistedSessionToken(): string | null {
    const persisted = readPersistedGrokBotSession()
    if (!persisted?.accessToken) return null
    const claims = inspectJwtClaims(persisted.accessToken)
    if (isTokenExpired(claims)) return null
    if (claims?.type === 'web') return null
    return persisted.accessToken
  }

  private async tryChromeAuthSync(): Promise<boolean> {
    if (!this.useNativeHost() || this.getExplicitToken()) return false
    try {
      const { syncBotChromeAuth } = await import('./client')
      const res = await syncBotChromeAuth('grok')
      return Boolean(res.ok && (res.authenticated || res.imported > 0))
    } catch {
      return false
    }
  }

  private async resolveToken(forceRefresh = false, allowChromeSync = true): Promise<string> {
    const explicit = this.getExplicitToken()
    if (explicit) return explicit

    if (!forceRefresh && this.cachedToken) {
      const cachedClaims = inspectJwtClaims(this.cachedToken)
      if (!isTokenExpired(cachedClaims)) {
        if (cachedClaims?.type !== 'web') {
          return this.cachedToken
        }
        // If a valid persisted client session token appeared since caching a web cookie token, upgrade immediately.
        const persistedUpgrade = this.readValidPersistedSessionToken()
        if (persistedUpgrade) {
          this.cachedToken = persistedUpgrade
          return persistedUpgrade
        }
        return this.cachedToken
      }
      this.cachedToken = null
    }

    // 1. Prefer Aexus Bot's own persisted official Cursor OAuth PKCE session token (type === 'session').
    const persistedToken = this.readValidPersistedSessionToken()
    if (persistedToken) {
      this.cachedToken = persistedToken
      return persistedToken
    }

    // 2. Reuse locally signed-in official Grok Bot.app session in memory (zero browser login needed).
    if (!this.options.rpcBase && !this.options.fetchImpl) {
      const localAppToken = readLocalGrokBotAppToken(forceRefresh)
      if (localAppToken) {
        this.cachedToken = localAppToken
        return localAppToken
      }
    }

    // 3. Fall back to WorkosCursorSessionToken (type === 'web') from persist:chats-grokbot (works for ListGrokBotAgents).
    if (this.useNativeHost()) {
      const host = getNativeWebHost()!
      const cookieUrls: Array<string | undefined> = [DEFAULT_ONBOARDING_ORIGIN, CURSOR_API_ORIGIN, undefined]
      for (const cookieUrl of cookieUrls) {
        try {
          const cookies = await host.getCookies(GROKBOT_PARTITION_PROVIDER, cookieUrl)
          const sessionCookie = cookies.find((c) =>
            /^(?:WorkosCursorSessionToken|cursor_access_token|cursor_session|access_token)$/i.test(c.name),
          )
          if (sessionCookie?.value) {
            let raw = sessionCookie.value
            try {
              raw = decodeURIComponent(sessionCookie.value)
            } catch {
              // Keep raw cookie value if it contains unescaped '%' sequences.
            }
            // WorkosCursorSessionToken format can be "<userId>::<jwt>"; extract JWT if separated.
            const token = raw.includes('::') ? raw.split('::').slice(1).join('::') : raw
            const trimmed = token.trim()
            if (trimmed && !isTokenExpired(inspectJwtClaims(trimmed))) {
              this.cachedToken = trimmed
              return this.cachedToken
            }
          }
        } catch {
          // Try next cookie lookup URL.
        }
      }
      if (allowChromeSync && (await this.tryChromeAuthSync())) {
        return await this.resolveToken(true, false)
      }
    }

    throw Object.assign(
      new Error('Grok Bot native session is not signed in. Sign in via Aexus Bot to enable Grok Bot Connect RPC.'),
      { code: 'BOT_AUTH_REQUIRED', status: 401 },
    )
  }

  async isReady(platform: BotProvider): Promise<boolean> {
    if (platform !== 'grok') return false
    if (this.getExplicitToken()) return true
    if (this.cachedToken && !isTokenExpired(inspectJwtClaims(this.cachedToken))) return true
    if (this.readValidPersistedSessionToken()) return true
    if (!this.options.rpcBase && !this.options.fetchImpl && readLocalGrokBotAppToken(false)) return true
    if (!this.useNativeHost()) return false
    try {
      await this.resolveToken(false)
      return true
    } catch {
      return false
    }
  }

  private unaryHeaders(token: string): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      'connect-protocol-version': '1',
      'connect-accept-encoding': 'identity',
      'content-type': 'application/json',
      accept: 'application/json',
    }
  }

  private streamHeaders(token: string): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      'connect-protocol-version': '1',
      'connect-accept-encoding': 'identity',
      'content-type': 'application/connect+json',
      accept: 'application/connect+json',
    }
  }

  private async rpc<T = any>(
    method: string,
    body: Record<string, unknown>,
    timeoutMs = 45_000,
  ): Promise<T> {
    const run = async (forceRefresh: boolean, allowChromeSync = true) => {
      const token = await this.resolveToken(forceRefresh, allowChromeSync)
      const url = `${this.getRpcBase()}/${method}`
      const headers = this.unaryHeaders(token)
      const payload = JSON.stringify(body)

      if (this.useNativeHost()) {
        const host = getNativeWebHost()!
        let res
        try {
          res = await host.fetchInSession(GROKBOT_PARTITION_PROVIDER, url, {
            method: 'POST',
            headers,
            body: payload,
            timeoutMs,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (/ERR_CONNECTION_CLOSED|ERR_HTTP2|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg)) {
            await new Promise((r) => setTimeout(r, 300))
            res = await host.fetchInSession(GROKBOT_PARTITION_PROVIDER, url, {
              method: 'POST',
              headers,
              body: payload,
              timeoutMs,
            })
          } else {
            throw err
          }
        }
        return { res, token }
      }

      const fetchFn = this.options.fetchImpl ?? globalThis.fetch
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      timer.unref?.()
      try {
        const response = await fetchFn(url, {
          method: 'POST',
          headers,
          body: payload,
          signal: controller.signal,
        })
        const bodyText = await response.text()
        const respHeaders: Record<string, string> = {}
        response.headers.forEach((v, k) => {
          respHeaders[k.toLowerCase()] = v
        })
        return {
          res: {
            ok: response.ok,
            status: response.status,
            statusText: response.statusText,
            headers: respHeaders,
            bodyText,
          },
          token,
        }
      } finally {
        clearTimeout(timer)
      }
    }

    let { res, token } = await run(false)
    if ((res.status === 401 || res.status === 403) && !this.getExplicitToken()) {
      this.cachedToken = null
      ;({ res, token } = await run(true, false))
    }

    const tokenClaims = inspectJwtClaims(token)
    if (
      (res.status === 401 || res.status === 403) &&
      SESSION_REQUIRED_METHODS.has(method) &&
      tokenClaims?.type === 'web'
    ) {
      throw Object.assign(new Error(BOT_SESSION_LOGIN_REQUIRED_MESSAGE), {
        code: 'BOT_SESSION_LOGIN_REQUIRED',
        status: res.status,
      })
    }

    if ((res.status === 401 || res.status === 403) && !this.getExplicitToken() && (await this.tryChromeAuthSync())) {
      this.cachedToken = null
      ;({ res, token } = await run(true, false))
    }

    if (res.status === 401 || res.status === 403) {
      if (SESSION_REQUIRED_METHODS.has(method) && inspectJwtClaims(token)?.type === 'web') {
        throw Object.assign(new Error(BOT_SESSION_LOGIN_REQUIRED_MESSAGE), {
          code: 'BOT_SESSION_LOGIN_REQUIRED',
          status: res.status,
        })
      }
      throw Object.assign(
        new Error(`Grok Bot RPC ${method} rejected session (${res.status}). Sign in again.`),
        { code: 'BOT_AUTH_REQUIRED', status: res.status },
      )
    }
    if (!res.ok) {
      throw Object.assign(
        new Error(`Grok Bot RPC ${method} failed (HTTP ${res.status}): ${res.bodyText.slice(0, 500)}`),
        { code: 'GROK_BOT_RPC_ERROR', status: res.status },
      )
    }
    if (!res.bodyText.trim()) return {} as T
    try {
      return JSON.parse(res.bodyText) as T
    } catch {
      return {} as T
    }
  }

  private async resolveAgentId(binding: BotBinding): Promise<string> {
    const candidate = binding.nativeId || binding.remoteId
    if (candidate && !candidate.startsWith('browser_')) return candidate
    const agents = await this.directory('grok')
    if (!agents.length) {
      throw new Error('No Grok Bot agents available for this account.')
    }
    return agents[0].nativeId
  }

  private mapAgentToDirectoryItem(a: GrokBotAgentRaw): BotTransportDirectoryItem | null {
    if (!a) return null
    const id = (a.agentId || a.legacyAgentId || a.id || '').trim()
    if (!id) return null
    const isRoom =
      a.kind === 'GROK_BOT_AGENT_KIND_ROOM' ||
      a.kind === 'ROOM' ||
      a.kind === 2
    const members = isRoom && Array.isArray(a.memberAgentIds)
      ? [...new Set(a.memberAgentIds.map((m) => String(m || '').trim()).filter(Boolean))]
      : []
    const updatedAtMs = Number(a.updatedAtMs)
    const resolvedShape =
      (typeof a.avatarShape === 'string' && a.avatarShape.trim()) ||
      (typeof a.avatar?.shape === 'string' && a.avatar.shape.trim()) ||
      ''
    const resolvedColor =
      (typeof a.avatarColor === 'string' && a.avatarColor.trim()) ||
      (typeof a.avatar?.color === 'string' && a.avatar.color.trim()) ||
      ''
    const resolvedAvatarUrl =
      (typeof a.avatarUrl === 'string' && a.avatarUrl.trim()) ||
      (typeof a.avatarImageUrl === 'string' && a.avatarImageUrl.trim()) ||
      (typeof a.profileImageUrl === 'string' && a.profileImageUrl.trim()) ||
      (typeof a.avatar?.url === 'string' && a.avatar.url.trim()) ||
      (typeof a.avatar?.imageUrl === 'string' && a.avatar.imageUrl.trim()) ||
      ''
    return {
      nativeId: id,
      messagingId: id,
      name: a.name?.trim() || (isRoom ? 'Grok Group' : 'Unnamed Agent'),
      kind: isRoom ? 'group' : 'private',
      url: `https://grok.com/?agent=${encodeURIComponent(id)}`,
      ...(typeof a.description === 'string' && a.description ? { description: a.description } : {}),
      ...(typeof a.title === 'string' && a.title.trim() ? { title: a.title.trim() } : {}),
      ...(resolvedShape ? { grokShape: resolvedShape } : {}),
      ...(resolvedColor ? { grokColor: resolvedColor } : {}),
      ...(resolvedAvatarUrl ? { avatarUrl: resolvedAvatarUrl } : {}),
      ...(isRoom ? { members } : {}),
      ...(a.role === 'main' || a.isMain ? { primary: true } : {}),
      canManage: a.viewerCanManage !== false && a.viewerIsOwner !== false,
      ...(Number.isFinite(updatedAtMs) && updatedAtMs > 0 ? { updatedAtMs } : {}),
    }
  }

  async directory(platform: BotProvider, opts?: { fresh?: boolean }): Promise<BotTransportDirectoryItem[]> {
    if (platform !== 'grok') return []
    if (!opts?.fresh && this.agentsCache && Date.now() - this.agentsCache.at < AGENTS_CACHE_TTL_MS) {
      return this.agentsCache.items
    }
    const data = await this.rpc<{ agents?: GrokBotAgentRaw[] }>('ListGrokBotAgents', {
      includeTeamAgents: true,
    })
    const all = Array.isArray(data?.agents) ? data.agents : []
    const items: BotTransportDirectoryItem[] = []
    for (const raw of all) {
      const mapped = this.mapAgentToDirectoryItem(raw)
      if (mapped) items.push(mapped)
    }

    // Preserve newly created rooms/bots briefly if server listing lags behind creation (eventual consistency).
    const now = Date.now()
    const seenIds = new Set(items.map((item) => item.nativeId))
    for (const [id, entry] of this.recentlyCreated) {
      if (entry.expiresAt <= now || seenIds.has(id)) {
        this.recentlyCreated.delete(id)
        continue
      }
      items.push(entry.item)
    }

    this.agentsCache = { at: now, items }
    return items
  }

  async statuses(platform: BotProvider, agentIds: string[]): Promise<BotTransportAgentLiveStatus[]> {
    if (platform !== 'grok' || !agentIds.length) return []
    try {
      const data = await this.rpc<{
        statuses?: Array<{
          agentId?: string
          isRunning?: boolean
          live?: {
            agentId?: string
            isRunning?: boolean
            isComposingMessage?: boolean
            activeGroupMemberId?: string
            activity?: { kind?: string; tool?: string; detail?: string }
            updatedAtMs?: number | string
          }
        }>
      }>('ListGrokBotAgentStatuses', { agentIds }, 10_000)
      const list = Array.isArray(data?.statuses) ? data.statuses : []
      const out: BotTransportAgentLiveStatus[] = []
      for (const row of list) {
        const agentId = String(row.agentId || row.live?.agentId || '').trim()
        if (!agentId) continue
        const live = row.live
        const act = live?.activity
        const activityText = [act?.detail, act?.tool, act?.kind].find((v) => typeof v === 'string' && v.trim())?.trim()
        const isRunning = Boolean(row.isRunning || live?.isRunning)
        const isComposingMessage = Boolean(live?.isComposingMessage)
        const kindNorm = String(act?.kind || '').trim().toLowerCase()
        const toolNorm = String(act?.tool || '').trim().toLowerCase()
        const detailNorm = String(act?.detail || '').trim().toLowerCase()
        const isSearchActivity =
          kindNorm === 'searching' ||
          /search|weather|flight|hotel|restaurant|places/i.test(toolNorm) ||
          /\bsearch(?:ing)?\b|搜索/i.test(detailNorm)
        const isWorkingTool =
          !isSearchActivity &&
          ((toolNorm.length > 0 && kindNorm !== 'thinking') ||
            /^(working|reading|browsing|coding|running|computing|controlling|writing|generating|running-commands|on-its-computer|on-your-computer)$/i.test(kindNorm))
        const liveState = !isRunning
          ? 'idle'
          : isComposingMessage
            ? 'streaming'
            : isSearchActivity
              ? 'searching'
              : isWorkingTool
                ? 'working'
                : 'thinking'
        const updatedAtMs = Number(live?.updatedAtMs)
        out.push({
          agentId,
          isRunning,
          isComposingMessage,
          liveState,
          ...(live?.activeGroupMemberId ? { activeGroupMemberId: String(live.activeGroupMemberId).trim() } : {}),
          ...(activityText ? { activity: activityText } : {}),
          ...(Number.isFinite(updatedAtMs) && updatedAtMs > 0 ? { updatedAtMs } : {}),
        })
      }
      return out
    } catch {
      return []
    }
  }

  async surface(binding: BotBinding): Promise<void> {
    await this.resolveToken(false)
    await this.resolveAgentId(binding)
  }

  private async listEntries(agentId: string, limit = 50): Promise<Array<GrokBotEntryRaw & { decoded: GrokBotDecodedBody }>> {
    const data = await this.rpc<{ entries?: GrokBotEntryRaw[] }>('ListGrokBotTranscriptEntries', {
      agentId,
      generation: '0',
      limit: Math.min(50, Math.max(10, limit)),
      sessionId: '',
    })
    const entries = Array.isArray(data?.entries) ? data.entries : []
    const out: Array<GrokBotEntryRaw & { decoded: GrokBotDecodedBody }> = []
    for (const entry of entries) {
      const decoded = decodeGrokBotEntryBody(entry)
      if (decoded) out.push({ ...entry, decoded })
    }
    return out
  }

  private extractEntryFiles(body: GrokBotDecodedBody): BotFile[] {
    const out: BotFile[] = []
    const rawAny = body as Record<string, any>
    const paths = Array.isArray(rawAny.attachmentPaths) ? rawAny.attachmentPaths : []
    const names = Array.isArray(rawAny.attachmentNames) ? rawAny.attachmentNames : []
    for (let i = 0; i < paths.length; i++) {
      const remotePath = String(paths[i] || '').trim()
      if (!remotePath) continue
      const name = String(names[i] || path.basename(remotePath) || `attachment-${i + 1}`).trim()
      out.push({ id: digest([remotePath, name]), name, bytes: 0, remotePath })
    }
    if (Array.isArray(rawAny.attachments)) {
      for (const att of rawAny.attachments) {
        if (!att || typeof att !== 'object') continue
        const remotePath = String(att.path || att.alias || att.remotePath || att.url || '').trim()
        if (!remotePath || out.some((f) => f.remotePath === remotePath)) continue
        const name = String(att.name || att.fileName || path.basename(remotePath) || 'attachment').trim()
        out.push({
          id: String(att.id || digest([remotePath, name])),
          name,
          bytes: typeof att.sizeBytes === 'number' ? att.sizeBytes : 0,
          remotePath,
          ...(typeof att.mimeType === 'string' ? { mimeType: att.mimeType } : {}),
        })
      }
    }
    return out
  }

  async history(binding: BotBinding, _known?: Set<string>, _reuseOnly?: boolean): Promise<BotTransportMessage[]> {
    const agentId = await this.resolveAgentId(binding)
    const entries = await this.listEntries(agentId, 50)
    const asc = [...entries].sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))

    const messages: BotTransportMessage[] = []
    for (const entry of asc) {
      const body = entry.decoded
      const id = entry.entryId || `seq-${entry.seq ?? 0}`
      const createdAt = Number.isFinite(Number(body.timestampMs))
        ? Number(body.timestampMs)
        : Date.now()
      const cursor = String(entry.updatedSeq || entry.seq || id)
      const files = this.extractEntryFiles(body)

      if (entry.entryKind === 'message' && body.role === 'user') {
        const text = typeof body.content === 'string' ? body.content : ''
        if (!text.trim() && files.length === 0) continue
        messages.push({
          id,
          revision: digest([text, files.map((f) => f.remotePath).join(',')]),
          cursor,
          role: 'user',
          text,
          createdAt,
          visibleTimestamp: Boolean(body.timestampMs),
          ...(body.clientNonce || body.requestId ? { requestId: body.clientNonce || body.requestId } : {}),
          files,
        })
      } else if (entry.entryKind === 'send-message') {
        // Filter pure internal inter-agent routing without dropping group member replies (which carry body.author).
        if (body.toAgent || body.fromAgent || body.kind === 'agent-message') continue
        const text = extractReplyText(body)
        if (!text.trim() && files.length === 0) continue
        const authorAgentId = String(body.author?.id || body.author?.agentId || '').trim() || undefined
        const authorName = typeof body.author?.name === 'string' && body.author.name.trim() ? body.author.name.trim() : undefined
        messages.push({
          id,
          revision: digest([text, files.map((f) => f.remotePath).join(','), authorAgentId || '', authorName || '']),
          cursor,
          role: 'assistant',
          text,
          createdAt,
          visibleTimestamp: Boolean(body.timestampMs),
          ...(authorName ? { authorName } : {}),
          ...(authorAgentId ? { authorAgentId } : {}),
          ...(body.requestId ? { requestId: body.requestId } : {}),
          files,
        })
      }
    }

    messages.sort((a, b) => a.createdAt - b.createdAt)
    return messages
  }

  async send(
    binding: BotBinding,
    text: string,
    requestId: string,
    files: BotTransportSendFile[],
    replyTo?: string,
    selections?: ChatComposerChoice[],
  ): Promise<{ id: string; accepted: true }> {
    const agentId = await this.resolveAgentId(binding)
    const messageId = requestId?.trim() || randomUUID()
    this.rememberSentRequest(messageId, agentId)

    let finalText = text
    if (Array.isArray(selections) && selections.length > 0) {
      const prefixes: string[] = []
      for (const sel of selections) {
        const label = sel?.label?.trim()
        if (!label) continue
        const token = `${sel.trigger || '@'}${label}`
        if (!finalText.includes(token)) prefixes.push(token)
      }
      if (prefixes.length > 0) {
        finalText = `${prefixes.join(' ')} ${finalText}`.trim()
      }
    }

    const attachmentPaths = (files ?? []).map((f) => f.path).filter(Boolean)
    const attachmentNames = (files ?? []).map((f) => f.name).filter(Boolean)

    const sent = await withProviderSend('grokbot', () =>
      this.rpc<{
        messageId?: string
        dispatched?: boolean
        refusal?: { message?: string; failureCode?: string }
      }>('SendGrokBotUserMessage', {
        agentId,
        messageId,
        text: finalText,
        sentAtMs: Date.now(),
        sessionId: '',
        ...(replyTo ? { replyToId: replyTo } : {}),
        ...(attachmentPaths.length ? { attachmentPaths, attachmentNames } : {}),
      }),
    )

    if (sent?.refusal) {
      const detail = sent.refusal.message || sent.refusal.failureCode || 'unknown refusal'
      throw new Error(`Grok Bot refused message: ${detail}`)
    }
    if (sent?.dispatched === false) {
      throw new Error('Grok Bot did not dispatch the message. Verify the agent is active.')
    }

    return {
      id: sent?.messageId || messageId,
      accepted: true,
    }
  }

  async stop(binding: BotBinding): Promise<{ stopped: boolean }> {
    const agentId = await this.resolveAgentId(binding)
    try {
      const res = await this.rpc<{ hadActiveRun?: boolean }>('InterruptGrokBotAgentRun', {
        agentId,
        reason: 'user_interrupt',
        sessionId: '',
      })
      return { stopped: Boolean(res?.hadActiveRun ?? true) }
    } catch {
      return { stopped: false }
    }
  }

  async upload(binding: BotBinding, source: BotTransportUploadSource): Promise<string> {
    const agentId = await this.resolveAgentId(binding)
    const bytes = await source.read(0, source.bytes)
    const sha256Hex = createHash('sha256').update(bytes).digest('hex')

    // 1. Begin official attachment upload via Connect RPC
    const begin = await this.rpc<{
      mode?: string | number
      uploadToken?: string
      refusal?: string | number
      put?: { url?: string; headers?: Record<string, string> }
    }>('BeginGrokBotAttachmentUpload', {
      agentId,
      sessionId: '',
      fileName: source.name,
      sizeBytes: String(bytes.length),
      supportsStoreAttachmentRefs: true,
      supportsMultipart: false,
      sha256Hex,
    })

    // 2. Upload either via presigned PUT or chunked RPC
    if (begin?.put?.url) {
      const fetchFn = this.options.fetchImpl ?? globalThis.fetch
      const putRes = await fetchFn(begin.put.url, {
        method: 'PUT',
        headers: {
          'content-type': source.mimeType || 'application/octet-stream',
          ...(begin.put.headers ?? {}),
        },
        body: new Uint8Array(bytes),
      })
      if (!putRes.ok) {
        throw new Error(`Grok Bot attachment PUT failed (HTTP ${putRes.status})`)
      }
    } else {
      const uploadId = begin?.uploadToken || randomUUID()
      const chunkSize = 512 * 1024
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize))
        await this.rpc('UploadGrokBotAgentAttachmentChunk', {
          agentId,
          uploadId,
          fileName: source.name,
          offset: String(offset),
          totalSize: String(bytes.length),
          data: slice.toString('base64'),
          ...(offset + slice.length >= bytes.length ? { sha256Hex } : {}),
          sessionId: '',
        })
      }
    }

    // 3. Complete upload if token was returned
    if (begin?.uploadToken) {
      const completed = await this.rpc<{ alias?: string; fileName?: string }>(
        'CompleteGrokBotAttachmentUpload',
        { uploadToken: begin.uploadToken },
      )
      if (completed?.alias) return completed.alias
    }
    return source.name
  }

  async readAttachment(
    _binding: BotBinding,
    file: BotFile,
  ): Promise<{ bytes: Buffer; mimeType?: string; name?: string }> {
    const remotePath = String(file.remotePath || '').trim()
    if (!remotePath) {
      throw new Error('Grok Bot attachment has no readable remote path.')
    }
    const chunks: Buffer[] = []
    let offset = 0
    const pageLen = 512 * 1024
    let totalSize = Infinity
    for (let i = 0; i < 64 && offset < totalSize; i++) {
      const res = await this.rpc<{ data?: string; totalSize?: string | number }>(
        'ReadGrokBotAgentAttachmentChunk',
        { path: remotePath, offset: String(offset), length: pageLen, sessionId: '' },
      )
      const buf = res?.data ? Buffer.from(res.data, 'base64') : Buffer.alloc(0)
      if (typeof res?.totalSize === 'number' || typeof res?.totalSize === 'string') {
        const parsed = Number(res.totalSize)
        if (Number.isFinite(parsed) && parsed >= 0) totalSize = parsed
      }
      if (buf.length === 0) break
      chunks.push(buf)
      offset += buf.length
      if (buf.length < pageLen) break
    }
    return {
      bytes: Buffer.concat(chunks),
      mimeType: file.mimeType,
      name: file.name,
    }
  }

  async composerOptions(
    binding: BotBinding,
    trigger: '@' | '/',
    query = '',
    refresh?: boolean,
  ): Promise<ChatComposerChoice[]> {
    const q = query.trim().toLowerCase()
    if (trigger === '/') {
      try {
        const agentId = await this.resolveAgentId(binding)
        const cached = !refresh ? this.skillsCacheByAgent.get(agentId) : undefined
        let skills: ChatComposerChoice[]
        if (cached && Date.now() - cached.at < 60_000) {
          skills = cached.items
        } else {
          const res = await this.rpc<{
            skills?: Array<{ id?: string; name?: string; description?: string }>
          }>('ListGrokBotAgentSkills', { agentId })
          skills = (res?.skills ?? [])
            .map((s) => ({
              trigger: '/' as const,
              label: String(s.name || s.id || '').trim(),
              kind: 'skill' as const,
              description: String(s.description || 'Grok Bot skill').trim(),
              query: '',
            }))
            .filter((s) => Boolean(s.label))
          this.skillsCacheByAgent.set(agentId, { at: Date.now(), items: skills })
        }
        return q
          ? skills.filter(
              (s) => s.label.toLowerCase().includes(q) || (s.description ?? '').toLowerCase().includes(q),
            )
          : skills
      } catch {
        return []
      }
    }
    const items: ChatComposerChoice[] = []
    // Inside a Grok Group, offer @mentioning each member Grok Bot first (matching official Grok group UX).
    if (binding.kind === 'group') {
      try {
        const dir = await this.directory('grok')
        const room = dir.find((d) => d.nativeId === (binding.nativeId || binding.remoteId))
        const memberIds = binding.participantIds?.length ? binding.participantIds : (room?.members ?? [])
        for (const mid of memberIds) {
          const member = dir.find((d) => d.nativeId === mid && d.kind === 'private')
          if (!member || !member.name) continue
          if (items.some((item) => item.label.toLowerCase() === member.name.toLowerCase())) continue
          items.push({
            trigger: '@',
            label: member.name,
            kind: 'app',
            description: member.title || member.description?.slice(0, 100) || 'Grok Bot member',
            query: '',
          })
        }
      } catch {
        // Non-fatal: still include default connectors below.
      }
    }
    for (const def of DEFAULT_GROK_BOT_CONNECTORS) {
      if (!items.some((item) => item.label.toLowerCase() === def.label.toLowerCase())) {
        items.push(def)
      }
    }
    // Include any additional user-configured connectors persisted on the binding.
    for (const conn of binding.connectors ?? []) {
      const trimmed = conn.trim()
      if (!trimmed) continue
      if (items.some((item) => item.label.toLowerCase() === trimmed.toLowerCase())) continue
      items.push({
        trigger: '@',
        label: trimmed,
        kind: 'app',
        description: `Grok Bot connector (${trimmed})`,
        query: '',
      })
    }
    if (!q) return items
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.label.toLowerCase().replace(/[-_]/g, '').includes(q.replace(/[-_]/g, '')) ||
        (item.description ?? '').toLowerCase().includes(q),
    )
  }

  supportedActions(_platform: BotProvider, item: BotTransportDirectoryItem): BotTransportControlAction[] {
    return item.kind === 'group'
      ? ['interrupt', 'new-conversation']
      : ['interrupt', 'primary', 'new-conversation', 'duplicate']
  }

  async create(
    _platform: BotProvider,
    input: {
      name: string
      description: string
      kind: 'private' | 'group'
      members: string[]
      requestId: string
      title?: string
      grokShape?: string
      grokColor?: string
    },
  ): Promise<BotTransportDirectoryItem> {
    const newId = input.requestId?.trim() || randomUUID()
    if (input.kind === 'group') {
      const res = await this.rpc<{ agent?: GrokBotAgentRaw }>('CreateGrokBotRoom', {
        agentId: newId,
        name: input.name,
        description: input.description,
        memberAgentIds: input.members,
        humanMemberUserIds: [],
      })
      this.agentsCache = null
      const mapped = res?.agent ? this.mapAgentToDirectoryItem(res.agent) : null
      const id = mapped?.nativeId || (res?.agent?.agentId || newId).trim()
      const created: BotTransportDirectoryItem = {
        nativeId: id,
        messagingId: id,
        name: mapped?.name || input.name,
        kind: 'group',
        url: `https://grok.com/?agent=${encodeURIComponent(id)}`,
        description: mapped?.description ?? input.description,
        members: mapped?.members?.length ? mapped.members : [...input.members],
        canManage: true,
      }
      this.recentlyCreated.set(id, { item: created, expiresAt: Date.now() + 30_000 })
      return created
    }
    const basePayload = {
      agentId: newId,
      name: input.name,
      description: input.description,
      ...(input.title ? { title: input.title } : {}),
      ...(input.grokShape ? { avatarShape: input.grokShape } : {}),
      ...(input.grokColor ? { avatarColor: input.grokColor } : {}),
    }
    let res: { agent?: GrokBotAgentRaw }
    try {
      res = await this.rpc<{ agent?: GrokBotAgentRaw }>('CreateGrokBotAgent', basePayload)
    } catch (err) {
      const status = (err as { status?: number })?.status
      const msg = err instanceof Error ? err.message : ''
      if (status === 404 || /unimplemented|not found/i.test(msg)) {
        res = await this.rpc<{ agent?: GrokBotAgentRaw }>('CreateGrokBotTemporalAgent', {
          ...basePayload,
          harness: 'GROK_BOT_AGENT_HARNESS_KIND_TEMPORAL',
          introductionSuppressed: true,
          kickstartRequested: false,
        })
      } else {
        throw err
      }
    }
    this.agentsCache = null
    const mapped = res?.agent ? this.mapAgentToDirectoryItem(res.agent) : null
    const id = mapped?.nativeId || (res?.agent?.agentId || newId).trim()
    const created: BotTransportDirectoryItem = {
      nativeId: id,
      messagingId: id,
      name: mapped?.name || input.name,
      kind: 'private',
      url: `https://grok.com/?agent=${encodeURIComponent(id)}`,
      description: mapped?.description ?? input.description,
      ...(mapped?.title || input.title ? { title: mapped?.title || input.title } : {}),
      ...(mapped?.grokShape || input.grokShape ? { grokShape: mapped?.grokShape || input.grokShape } : {}),
      ...(mapped?.grokColor || input.grokColor ? { grokColor: mapped?.grokColor || input.grokColor } : {}),
      ...(mapped?.avatarUrl ? { avatarUrl: mapped.avatarUrl } : {}),
      canManage: true,
    }
    this.recentlyCreated.set(id, { item: created, expiresAt: Date.now() + 30_000 })
    return created
  }

  async delete(binding: BotBinding): Promise<void> {
    const id = await this.resolveAgentId(binding)
    await this.rpc('DeleteGrokBotAgent', { id })
    this.recentlyCreated.delete(id)
    this.agentsCache = null
  }

  async configure(binding: BotBinding, patch: BotTransportConfigurePatch): Promise<void> {
    const id = await this.resolveAgentId(binding)
    await this.rpc('UpdateGrokBotAgent', {
      id,
      partialUpdate: true,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.grokShape !== undefined ? { avatarShape: patch.grokShape } : {}),
      ...(patch.grokColor !== undefined ? { avatarColor: patch.grokColor } : {}),
    })
    const cached = this.recentlyCreated.get(id)
    if (cached) {
      cached.item = {
        ...cached.item,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.grokShape !== undefined ? { grokShape: patch.grokShape } : {}),
        ...(patch.grokColor !== undefined ? { grokColor: patch.grokColor } : {}),
      }
    }
    this.agentsCache = null
  }

  async setMembers(binding: BotBinding, members: string[]): Promise<void> {
    const agentId = await this.resolveAgentId(binding)
    await this.rpc('SetGrokBotRoomMembers', { agentId, memberAgentIds: members })
    const cached = this.recentlyCreated.get(agentId)
    if (cached) {
      cached.item = { ...cached.item, members: [...members] }
    }
    this.agentsCache = null
  }

  async control(
    binding: BotBinding,
    action: BotTransportControlAction,
    _requestId: string,
  ): Promise<BotTransportDirectoryItem | void> {
    const agentId = await this.resolveAgentId(binding)
    if (action === 'interrupt') {
      await this.stop(binding)
      return
    }
    if (action === 'primary') {
      await this.rpc('SetGrokBotMainAgent', { agentId })
      this.agentsCache = null
      return
    }
    if (action === 'new-conversation') {
      await this.rpc('StartFreshGrokBotConversation', { agentId, sessionId: '' })
      return
    }
    if (action === 'duplicate') {
      const newId = randomUUID()
      const res = await this.rpc<{ agent?: GrokBotAgentRaw }>('DuplicateGrokBotAgent', {
        sourceAgentId: agentId,
        agentId: newId,
      })
      this.agentsCache = null
      const id = (res?.agent?.agentId || newId).trim()
      return {
        nativeId: id,
        messagingId: id,
        name: res?.agent?.name?.trim() || `${binding.displayName || 'Bot'} Copy`,
        kind: 'private',
        url: `https://cursor.com/bot/onboarding?agent=${encodeURIComponent(id)}`,
      }
    }
    throw new Error(`Grok Bot Connect RPC does not support action: ${action}`)
  }

  async watch(binding: BotBinding, options: BotTransportWatchOptions): Promise<() => void> {
    const botId = binding.nativeId || binding.remoteId
    const seenTextById = new Map<string, string>()
    const quietTimers = new Map<string, ReturnType<typeof setTimeout>>()
    let stopped = false
    let cursor = 0
    let primed = false
    let needsGapCatchUp = false
    let attempt = 0
    let streamFailures = 0
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let pollTimer: ReturnType<typeof setTimeout> | null = null
    let activeAbort: AbortController | null = null
    let resolveReady!: () => void
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve
    })

    const emitStream = (ev: Omit<BotStreamEvent, 'botId' | 'timestamp'>) => {
      if (stopped) return
      options.onStream?.({
        botId,
        timestamp: Date.now(),
        ...ev,
      })
    }

    const clearQuietTimers = () => {
      for (const timer of quietTimers.values()) clearTimeout(timer)
      quietTimers.clear()
    }

    const primeCursor = async (agentId: string, emitMissed: boolean) => {
      const entries = await this.listEntries(agentId, 50)
      if (emitMissed) {
        processRows(entries, agentId)
        primed = true
        resolveReady()
        return
      }
      const unknownEntries: GrokBotEntryRaw[] = []
      let maxSeq = 0
      for (const e of entries) {
        const entryAgentId = extractGrokAgentId(e) || extractGrokAgentId(e.decoded)
        if (entryAgentId && entryAgentId !== agentId) continue
        const updated = Number(e.updatedSeq) || Number(e.seq) || 0
        if (updated > maxSeq) maxSeq = updated
        if (e.entryKind === 'message' && e.decoded.role === 'user') {
          const text = typeof e.decoded.content === 'string' ? e.decoded.content.trim() : ''
          const id = e.entryId || `seq-${e.seq ?? 0}`
          if (!text) continue
          if (options.knownIds && options.knownIds.size > 0 && !options.knownIds.has(id)) {
            unknownEntries.push(e)
          } else {
            seenTextById.set(id, text)
          }
        } else if (e.entryKind === 'send-message') {
          if (e.decoded.toAgent || e.decoded.fromAgent || e.decoded.kind === 'agent-message') continue
          const text = extractReplyText(e.decoded).trim()
          const id = e.entryId || `seq-${e.seq ?? 0}`
          if (!text) continue
          if (options.knownIds && options.knownIds.size > 0 && !options.knownIds.has(id)) {
            unknownEntries.push(e)
          } else {
            seenTextById.set(id, text)
          }
        }
      }
      cursor = maxSeq
      primed = true
      if (unknownEntries.length > 0) {
        processRows(unknownEntries, agentId)
      }
      resolveReady()
    }

    const processRows = (rawEntries: GrokBotEntryRaw[], expectedAgentId: string) => {
      if (stopped || !rawEntries.length) return
      const freshMessages: BotTransportMessage[] = []

      for (const raw of rawEntries) {
        const rawAgentId = extractGrokAgentId(raw)
        if (rawAgentId && rawAgentId !== expectedAgentId) continue
        const body = decodeGrokBotEntryBody(raw)
        if (!body) continue
        const bodyAgentId = extractGrokAgentId(body)
        if (bodyAgentId && bodyAgentId !== expectedAgentId) continue
        const entryReqId = typeof (body.clientNonce || body.requestId) === 'string'
          ? String(body.clientNonce || body.requestId).trim()
          : ''
        if (entryReqId) {
          const sentOwner = this.recentSentAgentByRequestId.get(entryReqId)
          if (sentOwner && sentOwner !== expectedAgentId) continue
        }
        const updated = Number(raw.updatedSeq) || Number(raw.seq) || 0
        if (updated > cursor) cursor = updated

        // Real-time bidirectional sync for user messages sent from official Grok Bot app/web
        if (raw.entryKind === 'message' && body.role === 'user') {
          const text = typeof body.content === 'string' ? body.content.trim() : ''
          const files = this.extractEntryFiles(body)
          if (!text && files.length === 0) continue
          const id = raw.entryId || `seq-${raw.seq ?? 0}`
          if (seenTextById.get(id) === text) continue
          seenTextById.set(id, text)
          const createdAt = Number.isFinite(Number(body.timestampMs)) ? Number(body.timestampMs) : Date.now()
          freshMessages.push({
            id,
            revision: digest([text, files.map((f) => f.remotePath).join(',')]),
            cursor: String(updated || id),
            role: 'user',
            text,
            createdAt,
            visibleTimestamp: Boolean(body.timestampMs),
            ...(body.clientNonce || body.requestId ? { requestId: body.clientNonce || body.requestId } : {}),
            files,
          })
          continue
        }

        if (raw.entryKind !== 'send-message') continue
        if (body.toAgent || body.fromAgent || body.kind === 'agent-message') continue

        const text = extractReplyText(body).trim()
        const files = this.extractEntryFiles(body)
        if (!text && files.length === 0) continue

        const id = raw.entryId || `seq-${raw.seq ?? 0}`
        const previous = seenTextById.get(id)
        if (previous === text && files.length === 0) continue

        const delta = previous && text.startsWith(previous) ? text.slice(previous.length) : text
        seenTextById.set(id, text)
        if (seenTextById.size > 800) {
          const oldest = seenTextById.keys().next().value
          if (oldest) seenTextById.delete(oldest)
        }

        const createdAt = Number.isFinite(Number(body.timestampMs))
          ? Number(body.timestampMs)
          : Date.now()
        const authorAgentId = String(body.author?.id || body.author?.agentId || '').trim() || undefined
        const authorName = typeof body.author?.name === 'string' && body.author.name.trim() ? body.author.name.trim() : undefined

        if (delta) {
          emitStream({
            kind: 'delta',
            text: delta,
            messageId: id,
            ...(authorAgentId ? { activeAgentId: authorAgentId } : {}),
            ...(authorName ? { authorName } : {}),
          })
        }

        const msgCursor = String(updated || id)
        const baseMsg: BotTransportMessage = {
          id,
          generating: true,
          revision: digest([text, true, files.map((f) => f.remotePath).join(','), authorAgentId || '', authorName || '']),
          cursor: msgCursor,
          role: 'assistant',
          text,
          createdAt,
          visibleTimestamp: Boolean(body.timestampMs),
          ...(authorName ? { authorName } : {}),
          ...(authorAgentId ? { authorAgentId } : {}),
          ...(body.requestId ? { requestId: body.requestId } : {}),
          files,
        }
        freshMessages.push(baseMsg)

        // Arm quiet-window completion timer so `generating: false` (and `done`) fires only after streaming settles.
        const existingTimer = quietTimers.get(id)
        if (existingTimer) clearTimeout(existingTimer)
        const quietTimer = setTimeout(() => {
          quietTimers.delete(id)
          if (stopped) return
          const finalText = seenTextById.get(id) ?? text
          options.onMessages?.([
            {
              ...baseMsg,
              generating: false,
              text: finalText,
              revision: digest([finalText, false, files.map((f) => f.remotePath).join(','), authorAgentId || '', authorName || '']),
            },
          ])
        }, WATCH_QUIET_MS)
        quietTimer.unref?.()
        quietTimers.set(id, quietTimer)
      }

      if (freshMessages.length) {
        options.onMessages?.(freshMessages)
      }
    }

    const stopFallbackPolling = () => {
      if (pollTimer) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
    }

    const scheduleFallbackPoll = () => {
      if (stopped || pollTimer) return
      pollTimer = setTimeout(async () => {
        pollTimer = null
        if (stopped) return
        try {
          const agentId = await this.resolveAgentId(binding)
          const entries = await this.listEntries(agentId, 50)
          processRows(entries, agentId)
        } catch (err) {
          if (!stopped) options.onError?.(err as Error)
        }
        if (!stopped && !activeAbort) {
          scheduleFallbackPoll()
        }
      }, POLL_MS)
      pollTimer.unref?.()
    }

    const scheduleReconnect = (delayOverride?: number) => {
      if (stopped || retryTimer) return
      const delay = delayOverride ?? Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 5))
      attempt += 1
      retryTimer = setTimeout(() => {
        retryTimer = null
        void connect()
      }, delay)
      retryTimer.unref?.()
    }

    const connect = async () => {
      if (stopped) return
      activeAbort?.abort()
      const controller = new AbortController()
      activeAbort = controller

      try {
        const token = await this.resolveToken(false)
        const agentId = await this.resolveAgentId(binding)
        if (!primed) {
          const emitMissed = needsGapCatchUp
          needsGapCatchUp = false
          await primeCursor(agentId, emitMissed)
        }

        const reqBody = encodeConnectEnvelope({
          cursors: [
            {
              agentId,
              generation: '0',
              afterUpdatedSeq: String(cursor),
              sessionId: '',
            },
          ],
          inlineBodyMaxBytes: 65536,
        })

        const decoder = new ConnectFrameDecoder()
        let endStreamError: string | null = null
        let cursorTooOld = false
        let decodeError: Error | null = null

        const handleChunk = (chunk: string | Uint8Array) => {
          if (stopped || decodeError) return
          let frames: ConnectDecodedFrame[]
          try {
            frames = decoder.push(chunk)
          } catch (err) {
            decodeError = err as Error
            return
          }
          for (const frame of frames) {
            if ((frame.flag & 0x02) !== 0) {
              if (frame.json?.error) {
                endStreamError =
                  `${frame.json.error.code || ''} ${frame.json.error.message || ''}`.trim() ||
                  'Grok Bot watch endStream error'
              }
              return
            }
            if (frame.json.connected) {
              attempt = 0
              streamFailures = 0
              stopFallbackPolling()
              emitStream({ kind: 'status', status: 'connected' })
            } else if (frame.json.rows) {
              const batchAgentId = extractGrokAgentId(frame.json.rows) || extractGrokAgentId(frame.json)
              if (batchAgentId && batchAgentId !== agentId) continue
              const entries = Array.isArray(frame.json.rows.entries) ? frame.json.rows.entries : []
              processRows(entries, agentId)
            } else if (frame.json.cursorTooOld || frame.json.cursor_too_old) {
              const tooOldPayload = frame.json.cursorTooOld || frame.json.cursor_too_old
              const tooOldAgentId = extractGrokAgentId(tooOldPayload) || extractGrokAgentId(frame.json)
              if (tooOldAgentId && tooOldAgentId !== agentId) continue
              cursorTooOld = true
              primed = false
              needsGapCatchUp = true
              controller.abort()
            } else if (frame.json.turnFailed || frame.json.turn_failed) {
              const failPayload = frame.json.turnFailed || frame.json.turn_failed
              const failAgentId = extractGrokAgentId(failPayload) || extractGrokAgentId(frame.json)
              if (failAgentId && failAgentId !== agentId) continue
              const detail = JSON.stringify(failPayload).slice(0, 400)
              emitStream({ kind: 'error', error: `Grok Bot turn failed: ${detail}` })
            }
          }
        }

        const url = `${this.getRpcBase()}/WatchGrokBotTranscripts`
        const headers = this.streamHeaders(token)

        if (this.useNativeHost()) {
          const host = getNativeWebHost()!
          const meta = await host.streamFetchInSession(
            GROKBOT_PARTITION_PROVIDER,
            url,
            { method: 'POST', headers, body: reqBody },
            handleChunk,
            controller.signal,
          )
          if (!meta.ok && !stopped && !cursorTooOld) {
            if ((meta.status === 401 || meta.status === 403) && !this.getExplicitToken()) {
              this.cachedToken = null
            }
            if ((meta.status === 401 || meta.status === 403) && inspectJwtClaims(token)?.type === 'web') {
              throw Object.assign(new Error(BOT_SESSION_LOGIN_REQUIRED_MESSAGE), {
                status: meta.status,
                code: 'BOT_SESSION_LOGIN_REQUIRED',
              })
            }
            throw Object.assign(new Error(`WatchGrokBotTranscripts failed (HTTP ${meta.status})`), {
              status: meta.status,
              code: meta.status === 401 || meta.status === 403 ? 'BOT_AUTH_REQUIRED' : 'GROK_BOT_RPC_ERROR',
            })
          }
          if (decodeError && !stopped && !cursorTooOld) {
            throw decodeError
          }
        } else {
          const fetchFn = this.options.fetchImpl ?? globalThis.fetch
          const response = await fetchFn(url, {
            method: 'POST',
            headers,
            body: reqBody as any,
            signal: controller.signal,
          })
          if (!response.ok) {
            if ((response.status === 401 || response.status === 403) && !this.getExplicitToken()) {
              this.cachedToken = null
            }
            if ((response.status === 401 || response.status === 403) && inspectJwtClaims(token)?.type === 'web') {
              throw Object.assign(new Error(BOT_SESSION_LOGIN_REQUIRED_MESSAGE), {
                status: response.status,
                code: 'BOT_SESSION_LOGIN_REQUIRED',
              })
            }
            const detail = (await response.text().catch(() => '')).slice(0, 400)
            throw Object.assign(
              new Error(`WatchGrokBotTranscripts failed (HTTP ${response.status}): ${detail}`),
              {
                status: response.status,
                code: response.status === 401 || response.status === 403 ? 'BOT_AUTH_REQUIRED' : 'GROK_BOT_RPC_ERROR',
              },
            )
          }

          attempt = 0
          streamFailures = 0
          stopFallbackPolling()
          emitStream({ kind: 'status', status: 'connected' })

          if (response.body) {
            const reader = response.body.getReader()
            try {
              while (!stopped) {
                const { done, value } = await reader.read()
                if (done) break
                if (value) handleChunk(value)
              }
            } finally {
              reader.releaseLock()
            }
          }
        }

        if (activeAbort === controller) activeAbort = null
        if (stopped) return

        if (endStreamError) {
          options.onError?.(new Error(endStreamError))
          emitStream({ kind: 'error', error: endStreamError })
        }
        emitStream({ kind: 'status', status: 'reconnecting' })
        scheduleReconnect(cursorTooOld ? 250 : undefined)
      } catch (err) {
        resolveReady()
        if (activeAbort === controller) activeAbort = null
        if (stopped) return
        const isAbort = (err as Error)?.name === 'AbortError'
        if (!isAbort) {
          streamFailures += 1
          options.onError?.(err as Error)
          emitStream({ kind: 'status', status: 'reconnecting', error: (err as Error).message })
          if (streamFailures >= 2) {
            scheduleFallbackPoll()
          }
        }
        const authFailure =
          (err as any)?.code === 'BOT_AUTH_REQUIRED' ||
          (err as any)?.code === 'BOT_SESSION_LOGIN_REQUIRED' ||
          (err as any)?.status === 401 ||
          (err as any)?.status === 403
        if (authFailure && !this.getExplicitToken()) {
          this.cachedToken = null
        }
        scheduleReconnect(authFailure ? 60_000 : undefined)
      }
    }

    const wake = () => {
      if (stopped) return
      if (!activeAbort) {
        scheduleFallbackPoll()
      }
    }

    const cleanup = Object.assign(
      () => {
        resolveReady()
        if (stopped) return
        stopped = true
        clearQuietTimers()
        if (retryTimer) {
          clearTimeout(retryTimer)
          retryTimer = null
        }
        stopFallbackPolling()
        activeAbort?.abort()
        activeAbort = null
      },
      { ready, wake },
    )

    if (options.signal) {
      if (options.signal.aborted) {
        cleanup()
        return cleanup
      }
      options.signal.addEventListener('abort', cleanup, { once: true })
    }

    void connect()
    return cleanup
  }
}

export const grokBotNativeTransport = new GrokBotNativeTransport()

export function clearAuthCache(): void {
  grokBotNativeTransport.clearAuthCache()
}
