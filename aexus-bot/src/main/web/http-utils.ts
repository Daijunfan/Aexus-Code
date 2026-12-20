import type http from 'node:http'
import type { Readable } from 'node:stream'

export type TrackedStream = {
  valid: () => boolean
  close: () => void
}

export function httpFailure(message: string, status = 400, code = 'BAD_REQUEST', retryAfter?: number): Error {
  return Object.assign(Error(message), {
    status,
    code,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  })
}

export function sendJson(
  res: http.ServerResponse,
  value: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  res.end(JSON.stringify(value))
}

export function sendErrorJson(res: http.ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const err = error as Error & { status?: number; code?: string; retryAfter?: number }
  const status = typeof err?.status === 'number' ? err.status : 400
  const extraHeaders: Record<string, string> = {}
  if (status === 429) {
    const retryAfter =
      typeof err?.retryAfter === 'number' && Number.isFinite(err.retryAfter) && err.retryAfter > 0
        ? Math.ceil(err.retryAfter)
        : 60
    extraHeaders['retry-after'] = String(retryAfter)
  }
  sendJson(
    res,
    {
      ok: false,
      error: err instanceof Error ? err.message : String(error),
      code: err?.code ?? (status === 429 ? 'RATE_LIMITED' : 'REQUEST_FAILED'),
    },
    status,
    extraHeaders,
  )
}

export async function readJsonBody(req: http.IncomingMessage, limitBytes = 16 * 1024 * 1024): Promise<any> {
  if (!req.headers['content-type']?.startsWith('application/json')) {
    throw httpFailure('Content-Type must be application/json', 415, 'UNSUPPORTED_MEDIA_TYPE')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limitBytes) throw httpFailure('Request too large', 413, 'PAYLOAD_TOO_LARGE')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw httpFailure('Invalid JSON', 400, 'BAD_REQUEST')
  }
}

export function createStreamTracker() {
  const streams = new Set<TrackedStream>()
  return {
    track(response: http.ServerResponse, valid: () => boolean, close: () => void): TrackedStream {
      const stream: TrackedStream = { valid, close }
      streams.add(stream)
      response.once('close', () => {
        streams.delete(stream)
        close()
      })
      return stream
    },
    prune(): void {
      for (const stream of streams) {
        if (!stream.valid()) {
          streams.delete(stream)
          stream.close()
        }
      }
    },
  }
}

export type StreamTracker = ReturnType<typeof createStreamTracker>

export function pipeAuthorized(source: Readable, response: http.ServerResponse, valid: () => boolean): void {
  source.on('data', (chunk) => {
    if (response.destroyed || response.writableEnded || !valid()) {
      source.destroy()
      response.end()
      return
    }
    if (!response.write(chunk)) {
      source.pause()
      response.once('drain', () => source.resume())
    }
  })
  source.once('end', () => response.end())
  source.once('error', () => response.destroy())
}

export function checkOrigin(req: http.IncomingMessage, expectedOrigin: string, required = false): void {
  const hostHeader = String(req.headers.host ?? '').toLowerCase()
  const expectedHost = new URL(expectedOrigin).host.toLowerCase()
  if (hostHeader !== expectedHost) {
    throw httpFailure('Untrusted Host header', 403, 'FORBIDDEN')
  }
  const reqOrigin = req.headers.origin
  if ((required && !reqOrigin) || (reqOrigin && reqOrigin !== expectedOrigin)) {
    throw httpFailure('Untrusted request origin', 403, 'FORBIDDEN')
  }
}
