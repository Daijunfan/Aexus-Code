import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAppAdministrator } from '../application-authority'
import { authenticate } from '../agent-access'
import { APP_HOME } from '../../shared/core-paths'
import type { RequestContext } from '../../shared/management'

export type WebSession = { id: string; digest: string; csrf: string; expires: number }
export type WebAuthOptions = {
  trustProxy?: boolean
  isActiveBrowserClient?: (clientId: string) => boolean
}
type RateBucket = { count: number; until: number }

const COOKIE_NAME = 'aexus_bot_session', SESSION_TTL_MS = 8 * 3600 * 1000, MAX_ACTIVE_SESSIONS = 128
const AUTH_WINDOW_MS = 60_000, MAX_FAILURES_PER_BUCKET = 10, MAX_PROXY_IP_FLOOD_FAILURES = 50
const MAX_AUTH_BUCKETS = 2048, MAX_LOGIN_BUCKETS = 4096, MAX_TOKEN_LENGTH = 512

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex')

function digestsMatch(leftHex: string, rightHex: string): boolean {
  if (leftHex.length !== 64 || rightHex.length !== 64) return false
  return timingSafeEqual(Buffer.from(leftHex, 'hex'), Buffer.from(rightHex, 'hex'))
}

function isLoopbackProxyIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase()
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1'
}

function headerValue(raw: string | string[] | undefined): string {
  if (Array.isArray(raw)) return raw.join(',')
  return typeof raw === 'string' ? raw : ''
}

export function extractClientIp(req: IncomingMessage, trustProxy = false): string {
  const socketIp = req.socket?.remoteAddress?.trim() || 'unknown'
  if (!trustProxy) return socketIp
  const xff = headerValue(req.headers['x-forwarded-for'])
  if (xff) {
    const hops = xff.split(',').map((part) => part.trim()).filter(Boolean)
    if (hops.length > 0) {
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!isLoopbackProxyIp(hops[i])) return hops[i]
      }
      return hops[hops.length - 1]
    }
  }
  const cfIp = headerValue(req.headers['cf-connecting-ip']).split(',')[0]?.trim()
  if (cfIp) return cfIp
  const realIp = headerValue(req.headers['x-real-ip']).split(',')[0]?.trim()
  if (realIp) return realIp
  return socketIp
}

export function rateLimitKey(req: IncomingMessage, trustProxy = false): string {
  const ip = extractClientIp(req, trustProxy)
  if (!trustProxy) return ip
  const uaBucket = sha256Hex(headerValue(req.headers['user-agent'])).slice(0, 8)
  return `${ip}|ua:${uaBucket}`
}

function getLockoutUntil(
  primary: Map<string, RateBucket>,
  bucketKey: string,
  ipFlood: Map<string, RateBucket> | undefined,
  ipKey: string,
  now: number,
): number {
  const bucket = primary.get(bucketKey)
  if (bucket && bucket.until > now && bucket.count >= MAX_FAILURES_PER_BUCKET) return bucket.until
  const ipBucket = ipFlood?.get(ipKey)
  if (ipBucket && ipBucket.until > now && ipBucket.count >= MAX_PROXY_IP_FLOOD_FAILURES) return ipBucket.until
  return 0
}

function recordFailedAttempt(map: Map<string, RateBucket>, maxEntries: number, key: string, now: number): void {
  const existing = map.get(key)
  if (existing && existing.until > now) {
    existing.count += 1
    return
  }
  if (!map.has(key) && map.size >= maxEntries) {
    for (const [k, entry] of map) if (entry.until <= now) map.delete(k)
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }
  map.set(key, { count: 1, until: now + AUTH_WINDOW_MS })
}

function authError(message: string, status: number, code: string, retryAfter?: number): Error {
  return Object.assign(Error(message), { status, code, ...(retryAfter !== undefined ? { retryAfter } : {}) })
}

export function createWebAuth(secure: boolean, options: WebAuthOptions = {}) {
  const trustProxy = options.trustProxy ?? process.env.AEXUS_BOT_TRUST_PROXY === '1'
  const sessions = new Map<string, WebSession>()
  const loginAttempts = new Map<string, RateBucket>()
  const loginIpFlood = trustProxy ? new Map<string, RateBucket>() : undefined
  const bearerAttempts = new Map<string, RateBucket>()
  const bearerIpFlood = trustProxy ? new Map<string, RateBucket>() : undefined

  const controlDigest = (): string =>
    sha256Hex(fs.readFileSync(path.join(process.env.AEXUS_BOT_HOME || APP_HOME, 'control.token'), 'utf8').trim())

  function valid(candidate: WebSession): boolean {
    try {
      return sessions.get(candidate.id) === candidate && candidate.expires > Date.now() && digestsMatch(candidate.digest, controlDigest())
    } catch {
      return false
    }
  }

  function session(req: IncomingMessage): WebSession {
    const raw = req.headers.cookie
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${COOKIE_NAME}=`))
      ?.slice(COOKIE_NAME.length + 1)
    const value = raw ? sessions.get(raw) : undefined
    if (!value || !valid(value)) throw authError('请登录 Aexus Bot', 401, 'UNAUTHENTICATED')
    return value
  }

  function setCookie(res: ServerResponse, value: string, maxAgeSeconds: number): void {
    res.setHeader(
      'set-cookie',
      `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`,
    )
  }

  function login(req: IncomingMessage, res: ServerResponse, token: unknown): { csrf: string; expires: number } {
    const now = Date.now()
    const bucketKey = rateLimitKey(req, trustProxy)
    const ipKey = extractClientIp(req, trustProxy)
    const lockedUntil = getLockoutUntil(loginAttempts, bucketKey, loginIpFlood, ipKey, now)
    if (lockedUntil > now) {
      throw authError('Too many login attempts; retry in one minute', 429, 'RATE_LIMITED', Math.max(1, Math.ceil((lockedUntil - now) / 1000)))
    }
    const recordFail = () => {
      recordFailedAttempt(loginAttempts, MAX_LOGIN_BUCKETS, bucketKey, now)
      if (loginIpFlood) recordFailedAttempt(loginIpFlood, MAX_LOGIN_BUCKETS, ipKey, now)
    }
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      recordFail()
      throw authError('Invalid access token', 401, 'UNAUTHENTICATED')
    }
    const expectedHex = controlDigest()
    if (!digestsMatch(sha256Hex(token.trim()), expectedHex)) {
      recordFail()
      throw authError('Invalid access token', 401, 'UNAUTHENTICATED')
    }
    for (const [key, existing] of sessions) if (!valid(existing)) sessions.delete(key)
    if (sessions.size >= MAX_ACTIVE_SESSIONS) throw authError('Too many active browser sessions', 429, 'RATE_LIMITED', 60)

    const created: WebSession = {
      id: randomBytes(32).toString('hex'),
      digest: expectedHex,
      csrf: randomBytes(24).toString('hex'),
      expires: now + SESSION_TTL_MS,
    }
    sessions.set(created.id, created)
    loginAttempts.delete(bucketKey)
    setCookie(res, created.id, SESSION_TTL_MS / 1000)
    return { csrf: created.csrf, expires: created.expires }
  }

  function context(req: IncomingMessage, requestId: string): { context: RequestContext; session?: WebSession } {
    if (req.headers.authorization !== undefined) {
      const now = Date.now()
      const bucketKey = rateLimitKey(req, trustProxy)
      const ipKey = extractClientIp(req, trustProxy)
      const lockedUntil = getLockoutUntil(bearerAttempts, bucketKey, bearerIpFlood, ipKey, now)
      if (lockedUntil > now) {
        throw authError('Too many authentication attempts; retry shortly', 429, 'RATE_LIMITED', Math.max(1, Math.ceil((lockedUntil - now) / 1000)))
      }
      const recordFail = () => {
        recordFailedAttempt(bearerAttempts, MAX_AUTH_BUCKETS, bucketKey, now)
        if (bearerIpFlood) recordFailedAttempt(bearerIpFlood, MAX_AUTH_BUCKETS, ipKey, now)
      }
      const bearer = req.headers.authorization.match(/^Bearer (\S+)$/)?.[1]
      if (!bearer || bearer.length > MAX_TOKEN_LENGTH) {
        recordFail()
        throw authError('Invalid access token', 401, 'UNAUTHENTICATED')
      }
      let caller: RequestContext
      try {
        caller = authenticate(bearer)
      } catch (err) {
        recordFail()
        throw authError(err instanceof Error ? err.message : 'Invalid access token', 401, 'UNAUTHENTICATED')
      }
      bearerAttempts.delete(bucketKey)

      const rawHeader = req.headers['x-agents-client']
      const rawClient = Array.isArray(rawHeader) ? rawHeader[0] : (rawHeader ?? '')
      if (rawClient) {
        if (!isAppAdministrator(caller.principal)) throw authError('Only the user can target a browser client', 403, 'FORBIDDEN')
        if (!/^[a-zA-Z0-9_-]{8,100}$/.test(rawClient)) throw authError('Invalid browser client', 400, 'BAD_REQUEST')
        const normalizedClient = rawClient.startsWith('web-') ? rawClient : `web-${rawClient}`
        if (options.isActiveBrowserClient?.(normalizedClient)) {
          throw authError('Forbidden: cannot impersonate an active browser session', 403, 'FORBIDDEN')
        }
        return { context: { ...caller, requestId, clientId: normalizedClient } }
      }
      return { context: { ...caller, requestId } }
    }

    const active = session(req)
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-agents-csrf'] !== active.csrf) {
      throw authError('Invalid CSRF token', 403, 'FORBIDDEN')
    }
    const client = String(req.headers['x-agents-client'] ?? '')
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(client)) throw authError('Invalid browser client ID', 400, 'BAD_REQUEST')
    return { context: { principal: { kind: 'operator' }, requestId, clientId: `web-${client}` }, session: active }
  }

  function logout(req: IncomingMessage, res: ServerResponse): string {
    const active = session(req)
    sessions.delete(active.id)
    setCookie(res, '', 0)
    return active.id
  }

  return {
    session,
    context,
    login,
    logout,
    valid,
    clear: () => {
      sessions.clear()
      loginAttempts.clear()
      loginIpFlood?.clear()
      bearerAttempts.clear()
      bearerIpFlood?.clear()
    },
  }
}

export type WebAuth = ReturnType<typeof createWebAuth>
