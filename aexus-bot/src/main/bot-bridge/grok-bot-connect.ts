import { execFileSync } from 'node:child_process'
import { createDecipheriv, createHash, pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { APP_HOME } from '../../shared/core-paths'
import type { BotFile } from '../../shared/bot-workers'
import { getNativeWebHost, isUsingIsolatedTestHome } from './native-host'
import { proxyAwareFetch } from './proxy-fetch'
import { bindAbortSignal, rememberKnownId } from './watch-loop'

export const DEFAULT_RPC_BASE = 'https://api2.cursor.sh/aiserver.v1.GrokBotService'
export const DEFAULT_ONBOARDING_ORIGIN = 'https://cursor.com'
export const DEFAULT_PKCE_LOGIN_ORIGIN = 'https://www.cursor.com'
export const CURSOR_API_ORIGIN = 'https://api2.cursor.sh'
export const DEFAULT_GROKBOT_OAUTH_CLIENT_ID = 'KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB'
export const GROKBOT_PARTITION_PROVIDER = 'grokbot' as const
export const CONNECT_MAX_FRAME_BYTES = 32 * 1024 * 1024
export const TOKEN_EXPIRY_BUFFER_MS = 30_000
export const MAX_KNOWN_IDS = 2_000

export { rememberKnownId }

export const SESSION_REQUIRED_METHODS = new Set([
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

export const BOT_SESSION_LOGIN_REQUIRED_MESSAGE =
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

export function isTokenExpired(claims: GrokBotJwtClaims | null): boolean {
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
export type LocalGrokBotSecrets = {
  accessToken?: string
  refreshToken?: string
}
let localGrokSecretsCache: { secrets: LocalGrokBotSecrets; cachedAt: number } | null = null
let localGrokAppDeniedUntil = 0
let refreshSessionFlight: Promise<GrokBotPersistedSession | null> | null = null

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

export function readLocalGrokBotSecrets(forceRefresh = false): LocalGrokBotSecrets | null {
  if (process.platform !== 'darwin') return null
  if (isUsingIsolatedTestHome() || process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS === '1') return null
  if (!forceRefresh && localGrokSecretsCache && Date.now() - localGrokSecretsCache.cachedAt < 60_000) {
    return localGrokSecretsCache.secrets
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
    const encAccess = typeof account?.['cursor-access-token'] === 'string' ? account['cursor-access-token'] : ''
    const encRefresh = typeof account?.['cursor-refresh-token'] === 'string' ? account['cursor-refresh-token'] : ''
    if (!encAccess && !encRefresh) return null

    let keychainPassword: string | null = null
    const resolveSecret = (blob: string): string | undefined => {
      if (!blob) return undefined
      if (blob.startsWith('plaintext:v1:')) {
        return blob.slice('plaintext:v1:'.length).trim() || undefined
      }
      if (keychainPassword === null) {
        keychainPassword = execFileSync(
          '/usr/bin/security',
          ['find-generic-password', '-s', GROK_APP_KEYCHAIN_SERVICE, '-a', GROK_APP_KEYCHAIN_ACCOUNT, '-w'],
          { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] },
        ).trim()
      }
      if (!keychainPassword) return undefined
      return decryptChromiumSafeStorageV10(blob, keychainPassword) || undefined
    }

    const accessToken = resolveSecret(encAccess)
    const refreshToken = resolveSecret(encRefresh)
    if (!accessToken && !refreshToken) return null
    const secrets: LocalGrokBotSecrets = {
      ...(accessToken ? { accessToken } : {}),
      ...(refreshToken ? { refreshToken } : {}),
    }
    localGrokSecretsCache = { secrets, cachedAt: Date.now() }
    return secrets
  } catch {
    localGrokAppDeniedUntil = Date.now() + 60_000
    return null
  }
}

export function readLocalGrokBotAppToken(forceRefresh = false): string | null {
  const secrets = readLocalGrokBotSecrets(forceRefresh)
  const token = secrets?.accessToken?.trim()
  if (!token || isTokenExpired(inspectJwtClaims(token))) return null
  return token
}

export async function refreshGrokBotSessionToken(opts: {
  refreshToken?: string
  apiOrigin?: string
  fetchImpl?: typeof fetch
  force?: boolean
} = {}): Promise<GrokBotPersistedSession | null> {
  if (refreshSessionFlight) return await refreshSessionFlight

  const run = (async (): Promise<GrokBotPersistedSession | null> => {
    const persisted = readPersistedGrokBotSession()
    const explicitRefresh = opts.refreshToken?.trim()
    const refreshToken =
      explicitRefresh ||
      persisted?.refreshToken ||
      readLocalGrokBotSecrets(Boolean(opts.force))?.refreshToken
    if (!refreshToken) return null

    const apiOrigin = (
      opts.apiOrigin ||
      process.env.AEXUS_BOT_GROKBOT_API_ORIGIN?.trim() ||
      CURSOR_API_ORIGIN
    ).replace(/\/+$/, '')
    const clientId =
      process.env.AEXUS_BOT_GROKBOT_CLIENT_ID?.trim() || DEFAULT_GROKBOT_OAUTH_CLIENT_ID
    const fetchFn = opts.fetchImpl ?? proxyAwareFetch
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    timer.unref?.()
    try {
      const response = await fetchFn(`${apiOrigin}/oauth/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: refreshToken,
        }),
        signal: controller.signal,
      })
      const bodyText = await response.text()
      if (!response.ok) {
        if (response.status === 400 || response.status === 401) {
          if (!explicitRefresh && persisted?.refreshToken === refreshToken) {
            clearPersistedGrokBotSession()
          }
          throw Object.assign(
            new Error(`Grok Bot OAuth refresh rejected (HTTP ${response.status}). Sign in again. ${bodyText.slice(0, 300)}`),
            { code: 'BOT_AUTH_REQUIRED', status: response.status },
          )
        }
        throw Object.assign(
          new Error(`Grok Bot OAuth refresh failed (HTTP ${response.status}): ${bodyText.slice(0, 300)}`),
          { code: 'GROK_BOT_REFRESH_ERROR', status: response.status },
        )
      }

      let parsed: any = null
      try {
        parsed = JSON.parse(bodyText)
      } catch {
        parsed = null
      }
      const accessToken =
        typeof parsed?.accessToken === 'string'
          ? parsed.accessToken.trim()
          : typeof parsed?.access_token === 'string'
            ? parsed.access_token.trim()
            : ''
      if (!accessToken || parsed?.shouldLogout === true) {
        if (!explicitRefresh && persisted?.refreshToken === refreshToken) {
          clearPersistedGrokBotSession()
        }
        throw Object.assign(
          new Error(
            parsed?.shouldLogout === true
              ? 'Grok Bot OAuth refresh invalidated session (shouldLogout). Sign in again.'
              : 'Grok Bot OAuth refresh returned no access_token.',
          ),
          { code: 'BOT_AUTH_REQUIRED', status: 401 },
        )
      }
      const rotatedRefresh =
        typeof parsed?.refreshToken === 'string' && parsed.refreshToken.trim()
          ? parsed.refreshToken.trim()
          : typeof parsed?.refresh_token === 'string' && parsed.refresh_token.trim()
            ? parsed.refresh_token.trim()
            : refreshToken
      savePersistedGrokBotSession({ accessToken, refreshToken: rotatedRefresh })
      pkceSessionTokenListener?.(accessToken)
      return readPersistedGrokBotSession() ?? {
        accessToken,
        refreshToken: rotatedRefresh,
        updatedAt: new Date().toISOString(),
      }
    } finally {
      clearTimeout(timer)
    }
  })()

  const flight = run.finally(() => {
    if (refreshSessionFlight === flight) refreshSessionFlight = null
  })
  refreshSessionFlight = flight
  return await flight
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
  readonly pollPromise: Promise<{ authenticated: true; tokenType?: string }>
  waitForToken: () => Promise<{ authenticated: true; tokenType?: string }>
  cancel: () => void
}

let pkceSessionTokenListener: ((token: string) => void) | null = null

export function registerPkceSessionTokenListener(listener: ((token: string) => void) | null): void {
  pkceSessionTokenListener = listener
}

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
  const loginOrigin = (
    options.loginOrigin ||
    process.env.AEXUS_BOT_GROKBOT_LOGIN_ORIGIN?.trim() ||
    DEFAULT_PKCE_LOGIN_ORIGIN
  ).replace(/\/+$/, '')
  const apiOrigin = (
    options.apiOrigin ||
    process.env.AEXUS_BOT_GROKBOT_API_ORIGIN?.trim() ||
    CURSOR_API_ORIGIN
  ).replace(/\/+$/, '')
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
  let unbindAbort = () => {}

  const cancel = () => {
    cancelled = true
    unbindAbort()
    if (waitTimer) {
      clearTimeout(waitTimer)
      waitTimer = null
    }
    activeAbort?.abort()
    activeAbort = null
  }

  unbindAbort = bindAbortSignal(options.signal, cancel)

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

    const fetchFn = options.fetchImpl ?? proxyAwareFetch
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
    try {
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
              pkceSessionTokenListener?.(accessToken)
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
    } finally {
      unbindAbort()
    }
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

export type GrokBotEntryRaw = {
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

export type GrokBotDecodedBody = {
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

export const grokDigest = (value: unknown): string =>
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

export function extractGrokAgentId(obj: unknown): string | undefined {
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

export function extractReplyText(body: GrokBotDecodedBody): string {
  const msg = body?.message
  if (msg) {
    if (typeof msg.content === 'string') return msg.content
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((part) => (typeof part === 'string' ? part : part?.text || part?.content || ''))
        .join('')
    }
  }
  if (typeof body?.content === 'string') return body.content
  const rawText = (body as Record<string, unknown> | undefined)?.text
  if (typeof rawText === 'string') return rawText
  return ''
}

function extractAgentRefId(ref: unknown): string | undefined {
  if (typeof ref === 'string' && ref.trim()) return ref.trim()
  if (ref && typeof ref === 'object') {
    const rec = ref as Record<string, unknown>
    const id = rec.agentId ?? rec.agent_id ?? rec.id
    if (typeof id === 'string' && id.trim()) return id.trim()
  }
  return undefined
}

function extractAgentRefName(ref: unknown): string | undefined {
  if (ref && typeof ref === 'object') {
    const name = (ref as Record<string, unknown>).name
    if (typeof name === 'string' && name.trim()) return name.trim()
  }
  return undefined
}

export function isGrokAssistantEntry(
  entryKind: string | undefined,
  body: GrokBotDecodedBody,
  isGroup: boolean,
): boolean {
  if (entryKind === 'send-message') {
    if (!isGroup && (body.toAgent || body.fromAgent || body.kind === 'agent-message')) {
      return false
    }
    return true
  }
  if (
    isGroup &&
    (entryKind === 'agent-message' ||
      (entryKind === 'message' && (body.role === 'assistant' || body.kind === 'agent-message')))
  ) {
    return true
  }
  return false
}

export function resolveGrokEntryAuthor(
  body: GrokBotDecodedBody,
  entryAgentId: string | undefined,
  expectedAgentId: string,
): {
  authorAgentId?: string
  authorName?: string
  toAgent?: string
  fromAgent?: string
} {
  const fromAgent = extractAgentRefId(body.fromAgent)
  const toAgent = extractAgentRefId(body.toAgent)
  const memberEntryId = entryAgentId && entryAgentId !== expectedAgentId ? entryAgentId : undefined
  const authorAgentId =
    String(body.author?.id || body.author?.agentId || fromAgent || memberEntryId || '').trim() ||
    undefined
  const authorName =
    (typeof body.author?.name === 'string' && body.author.name.trim()
      ? body.author.name.trim()
      : undefined) || extractAgentRefName(body.fromAgent)
  return {
    ...(authorAgentId ? { authorAgentId } : {}),
    ...(authorName ? { authorName } : {}),
    ...(toAgent ? { toAgent } : {}),
    ...(fromAgent ? { fromAgent } : {}),
  }
}

export function extractGrokEntryFiles(body: GrokBotDecodedBody): BotFile[] {
  const out: BotFile[] = []
  const rawAny = body as Record<string, any>
  const paths = Array.isArray(rawAny.attachmentPaths) ? rawAny.attachmentPaths : []
  const names = Array.isArray(rawAny.attachmentNames) ? rawAny.attachmentNames : []
  for (let i = 0; i < paths.length; i++) {
    const remotePath = String(paths[i] || '').trim()
    if (!remotePath) continue
    const name = String(names[i] || path.basename(remotePath) || `attachment-${i + 1}`).trim()
    out.push({ id: grokDigest([remotePath, name]), name, bytes: 0, remotePath })
  }
  if (Array.isArray(rawAny.attachments)) {
    for (const att of rawAny.attachments) {
      if (!att || typeof att !== 'object') continue
      const remotePath = String(att.path || att.alias || att.remotePath || att.url || '').trim()
      if (!remotePath || out.some((f) => f.remotePath === remotePath)) continue
      const name = String(att.name || att.fileName || path.basename(remotePath) || 'attachment').trim()
      out.push({
        id: String(att.id || grokDigest([remotePath, name])),
        name,
        bytes: typeof att.sizeBytes === 'number' ? att.sizeBytes : 0,
        remotePath,
        ...(typeof att.mimeType === 'string' ? { mimeType: att.mimeType } : {}),
      })
    }
  }
  return out
}
