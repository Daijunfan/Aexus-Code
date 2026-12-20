import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { channelCollectorRequest, getChannelSettings } from './channels'

export type ChannelIngressLimits = {
  headersTimeoutMs: number
  requestTimeoutMs: number
  keepAliveTimeoutMs: number
  maxHeadersCount: number
  bodyTimeoutMs: number
  maxInflightRequests: number
  rateWindowMs: number
  maxRequestsPerIpWindow: number
  maxAuthFailuresPerIpWindow: number
  maxRequestsPerTokenWindow: number
  maxRateMapEntries: number
}

const DEFAULT_LIMITS: ChannelIngressLimits = {
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
  maxHeadersCount: 64,
  bodyTimeoutMs: 15_000,
  maxInflightRequests: 32,
  rateWindowMs: 60_000,
  maxRequestsPerIpWindow: 120,
  maxAuthFailuresPerIpWindow: 60,
  maxRequestsPerTokenWindow: 240,
  maxRateMapEntries: 2_048,
}

const BODY_BYTE_LIMIT = 12 * 1024 * 1024
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

let activeLimits: ChannelIngressLimits = { ...DEFAULT_LIMITS }
let server: http.Server | undefined
let signature = ''
let pending = Promise.resolve()
let state: { listening: boolean; url?: string; error?: string } = { listening: false }

const requests = new Set<Promise<void>>()
const ipRequestWindows = new Map<string, number[]>()
const ipAuthFailureWindows = new Map<string, number[]>()
const tokenRequestWindows = new Map<string, number[]>()

export const channelIngressStatus = () => ({ ...state })
export const __getChannelIngressServer = () => server

export function __resetChannelIngressRateLimits(): void {
  ipRequestWindows.clear()
  ipAuthFailureWindows.clear()
  tokenRequestWindows.clear()
}

export function __setChannelIngressLimitsForTest(overrides?: Partial<ChannelIngressLimits>): void {
  activeLimits = overrides ? { ...DEFAULT_LIMITS, ...overrides } : { ...DEFAULT_LIMITS }
  __resetChannelIngressRateLimits()
}

type IngressError = Error & { status?: number; code?: string; retryAfterSeconds?: number }

const failure = (message: string, status: number, code = 'REQUEST_FAILED', retryAfterSeconds?: number): IngressError =>
  Object.assign(Error(message), {
    status,
    code,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  })

const json = (
  res: http.ServerResponse,
  value: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  res.end(JSON.stringify(value))
}

function normalizeClientIp(remoteAddress: string | undefined): string {
  if (!remoteAddress) return 'unknown'
  const trimmed = remoteAddress.trim().toLowerCase()
  if (trimmed.startsWith('::ffff:')) return trimmed.slice(7)
  return trimmed
}

function pruneAndBoundMap(
  map: Map<string, number[]>,
  now: number,
  windowMs: number,
  maxEntries: number,
): void {
  if (map.size < maxEntries) return
  const cutoff = now - windowMs
  for (const [key, stamps] of map) {
    while (stamps.length > 0 && stamps[0] <= cutoff) stamps.shift()
    if (stamps.length === 0) map.delete(key)
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function consumeSlidingWindow(
  map: Map<string, number[]>,
  key: string,
  limit: number,
  now = Date.now(),
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  const windowMs = activeLimits.rateWindowMs
  const cutoff = now - windowMs
  let bucket = map.get(key)
  if (bucket) {
    while (bucket.length > 0 && bucket[0] <= cutoff) bucket.shift()
    // Refresh insertion order for LRU-like eviction when map is full
    map.delete(key)
  } else {
    pruneAndBoundMap(map, now, windowMs, activeLimits.maxRateMapEntries)
    bucket = []
  }
  if (bucket.length >= limit) {
    map.set(key, bucket)
    const retryMs = Math.max(1_000, bucket[0] + windowMs - now)
    return { allowed: false, retryAfterSeconds: Math.ceil(retryMs / 1_000) }
  }
  bucket.push(now)
  map.set(key, bucket)
  return { allowed: true }
}

function parseHostHeader(rawHost: string | undefined): { host: string; port?: number } | null {
  if (typeof rawHost !== 'string') return null
  const value = rawHost.trim()
  if (!value || /[\s/@\\]/.test(value)) return null
  if (value.startsWith('[')) {
    const match = value.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/)
    if (!match) return null
    const port = match[2] !== undefined ? Number(match[2]) : undefined
    if (port !== undefined && (port < 1 || port > 65535)) return null
    return { host: match[1].toLowerCase(), port }
  }
  const match = value.match(/^([^:]+)(?::(\d{1,5}))?$/)
  if (!match) return null
  const port = match[2] !== undefined ? Number(match[2]) : undefined
  if (port !== undefined && (port < 1 || port > 65535)) return null
  return { host: match[1].toLowerCase(), port }
}

function assertExpectedHostHeader(
  rawHost: string | undefined,
  configuredHost: string,
  expectedPort: number,
): void {
  const parsed = parseHostHeader(rawHost)
  if (!parsed || parsed.port !== expectedPort) {
    throw failure('Invalid Host header for collector listener', 403, 'INVALID_HOST')
  }
  const normalizedConfigured = configuredHost.trim().replace(/^\[|\]$/g, '').toLowerCase()
  const hostMatches =
    parsed.host === normalizedConfigured ||
    (LOOPBACK_HOSTS.has(normalizedConfigured) && LOOPBACK_HOSTS.has(parsed.host))
  if (!hostMatches) {
    throw failure('Invalid Host header for collector listener', 403, 'INVALID_HOST')
  }
}

/** This listener exposes only the collector capability; it cannot dispatch company/employee APIs. */
async function receive(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  configuredHost: string,
  expectedPort: number,
) {
  const clientIp = normalizeClientIp(req.socket?.remoteAddress)
  let bodyTimedOut = false
  req.setTimeout(activeLimits.bodyTimeoutMs, () => {
    bodyTimedOut = true
    req.destroy(failure('Request body timed out', 408, 'REQUEST_TIMEOUT'))
  })

  try {
    assertExpectedHostHeader(req.headers.host, configuredHost, expectedPort)

    const now = Date.now()
    const ipCheck = consumeSlidingWindow(ipRequestWindows, clientIp, activeLimits.maxRequestsPerIpWindow, now)
    if (!ipCheck.allowed) {
      throw failure('Too many collector requests from this address', 429, 'RATE_LIMITED', ipCheck.retryAfterSeconds)
    }

    const authFailBucket = ipAuthFailureWindows.get(clientIp)
    if (authFailBucket) {
      const cutoff = now - activeLimits.rateWindowMs
      while (authFailBucket.length > 0 && authFailBucket[0] <= cutoff) authFailBucket.shift()
      if (authFailBucket.length >= activeLimits.maxAuthFailuresPerIpWindow) {
        const retryAfter = Math.ceil(Math.max(1_000, authFailBucket[0] + activeLimits.rateWindowMs - now) / 1_000)
        throw failure('Too many failed collector authentication attempts', 429, 'RATE_LIMITED', retryAfter)
      }
    }

    if (req.url !== '/api/channels/collector') throw failure('Unknown endpoint', 404)
    if (req.method !== 'POST') throw failure('Use POST for collector requests', 405)

    const token = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
    if (!token) {
      consumeSlidingWindow(ipAuthFailureWindows, clientIp, activeLimits.maxAuthFailuresPerIpWindow, Date.now())
      throw failure('Collector authentication required', 401, 'UNAUTHENTICATED')
    }
    if (req.headers.origin) throw failure('Collector credentials are for service connections', 403)
    if (!req.headers['content-type']?.startsWith('application/json')) {
      throw failure('Content-Type must be application/json', 415)
    }

    const tokenHash = createHash('sha256').update(token).digest('hex')
    const tokenCheck = consumeSlidingWindow(
      tokenRequestWindows,
      tokenHash,
      activeLimits.maxRequestsPerTokenWindow,
      now,
    )
    if (!tokenCheck.allowed) {
      throw failure(
        'Too many requests for this collector credential',
        429,
        'RATE_LIMITED',
        tokenCheck.retryAfterSeconds,
      )
    }

    const chunks: Buffer[] = []
    let bytes = 0
    for await (const part of req) {
      bytes += part.length
      if (bytes > BODY_BYTE_LIMIT) throw failure('Collector request is too large', 413)
      chunks.push(Buffer.from(part))
    }

    let request: any
    try {
      request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw failure('Invalid JSON', 400)
    }
    if (
      !request ||
      typeof request.cmd !== 'string' ||
      (request.args !== undefined && (!request.args || Array.isArray(request.args) || typeof request.args !== 'object'))
    ) {
      throw failure('Invalid collector request', 400)
    }

    try {
      const data = await channelCollectorRequest(token, request.cmd, request.args ?? {})
      json(res, { ok: true, data })
    } catch (err) {
      const status = (err as IngressError)?.status
      if (status === 401 || status === 403) {
        consumeSlidingWindow(ipAuthFailureWindows, clientIp, activeLimits.maxAuthFailuresPerIpWindow, Date.now())
      }
      throw err
    }
  } catch (cause) {
    const error = (bodyTimedOut && !(cause as IngressError)?.status
      ? failure('Request body timed out', 408, 'REQUEST_TIMEOUT')
      : cause) as IngressError
    const status = error.status ?? 400
    const extraHeaders =
      error.retryAfterSeconds !== undefined ? { 'retry-after': String(error.retryAfterSeconds) } : undefined
    if (!res.headersSent) {
      json(res, { ok: false, error: error.message, code: error.code ?? 'REQUEST_FAILED' }, status, extraHeaders)
    } else {
      res.destroy()
    }
  }
}

async function stop() {
  const old = server
  server = undefined
  signature = ''
  state = { listening: false }
  __resetChannelIngressRateLimits()
  if (old) {
    old.closeAllConnections()
    await new Promise<void>((resolve, reject) => old.close((error) => (error ? reject(error) : resolve())))
    await Promise.allSettled([...requests])
  }
}

export function syncChannelIngress() {
  pending = pending
    .catch(() => {})
    .then(async () => {
      const settings = getChannelSettings()
      const next = JSON.stringify(settings)
      if (signature === next) return
      await stop()
      if (!settings.enabled) {
        signature = next
        return
      }
      let listeningPort = settings.port
      const candidate = http.createServer((req, res) => {
        if (requests.size >= activeLimits.maxInflightRequests) {
          json(res, { ok: false, error: 'Ingress server busy', code: 'OVERLOADED' }, 503, { 'retry-after': '1' })
          return
        }
        const request = receive(req, res, settings.host, listeningPort)
        requests.add(request)
        void request.finally(() => requests.delete(request))
      })
      candidate.headersTimeout = activeLimits.headersTimeoutMs
      candidate.requestTimeout = activeLimits.requestTimeoutMs
      candidate.keepAliveTimeout = activeLimits.keepAliveTimeoutMs
      candidate.maxHeadersCount = activeLimits.maxHeadersCount
      try {
        await new Promise<void>((resolve, reject) => {
          candidate.once('error', reject)
          candidate.listen(settings.port, settings.host, () => {
            candidate.off('error', reject)
            const addr = candidate.address() as AddressInfo | null
            if (addr && typeof addr.port === 'number') listeningPort = addr.port
            resolve()
          })
        })
        server = candidate
        signature = next
        state = { listening: true, url: `http://${settings.host}:${listeningPort}` }
      } catch (cause) {
        state = { listening: false, error: (cause as Error).message }
        throw cause
      }
    })
  return pending
}

export async function closeChannelIngress() {
  await pending.catch(() => {})
  await stop()
}
