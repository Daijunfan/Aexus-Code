import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { Readable, type Duplex } from 'node:stream'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { detectSystemProxyAsync, type SystemProxyInfo } from './proxy-env'

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 5

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').trim().toLowerCase()
}

export function isLoopbackHost(hostname: string): boolean {
  const norm = normalizeHost(hostname)
  if (!norm) return false
  if (LOOPBACK_HOSTS.has(norm) || norm.endsWith('.localhost')) return true
  if (norm.startsWith('127.')) return true
  return false
}

export function matchesNoProxy(target: URL, noProxyRaw?: string): boolean {
  if (!noProxyRaw) return false
  const host = normalizeHost(target.hostname)
  if (!host) return false
  const port = target.port || (target.protocol === 'https:' || target.protocol === 'wss:' ? '443' : '80')

  for (const rawEntry of noProxyRaw.split(/[,\s]+/)) {
    const entry = rawEntry.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    if (entry === '<local>') {
      if (!host.includes('.')) return true
      continue
    }
    let patternHost = entry
    let patternPort: string | undefined
    const colonIdx = entry.lastIndexOf(':')
    if (colonIdx > 0 && !entry.startsWith('[') && entry.indexOf(':') === colonIdx) {
      patternHost = entry.slice(0, colonIdx)
      patternPort = entry.slice(colonIdx + 1)
    } else if (entry.startsWith('[')) {
      const bracketEnd = entry.indexOf(']')
      if (bracketEnd > 0) {
        patternHost = entry.slice(1, bracketEnd)
        if (entry[bracketEnd + 1] === ':') patternPort = entry.slice(bracketEnd + 2)
      }
    }
    if (patternPort && patternPort !== port) continue
    const cleanPattern = patternHost.replace(/^\*\./, '.')
    if (cleanPattern.startsWith('.')) {
      const suffix = cleanPattern.slice(1)
      if (host === suffix || host.endsWith(cleanPattern)) return true
    } else if (host === cleanPattern || host.endsWith(`.${cleanPattern}`)) {
      return true
    }
  }
  return false
}

export function pickProxyForUrl(target: URL, info: SystemProxyInfo): string | null {
  if (!info.active) return null
  if (isLoopbackHost(target.hostname)) return null
  const combinedNoProxy = [info.noProxy, process.env.NO_PROXY, process.env.no_proxy]
    .filter((v): v is string => Boolean(v && v.trim()))
    .join(',')
  if (matchesNoProxy(target, combinedNoProxy)) return null

  const scheme = target.protocol.toLowerCase()
  if (scheme === 'https:' || scheme === 'wss:') {
    return info.httpsProxy || info.proxyUrl || info.socksProxy || null
  }
  if (scheme === 'http:' || scheme === 'ws:') {
    return info.httpProxy || info.proxyUrl || info.socksProxy || null
  }
  return info.proxyUrl || info.httpsProxy || info.httpProxy || info.socksProxy || null
}

export async function resolveProxyForUrlAsync(targetUrl: string): Promise<string | null> {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return null
  }
  if (isLoopbackHost(parsed.hostname)) return null
  const info = await detectSystemProxyAsync()
  return pickProxyForUrl(parsed, info)
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted')
  err.name = 'AbortError'
  return err
}

function targetPortForUrl(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80
}

function proxyPortForUrl(proxy: URL): number {
  if (proxy.port) return Number(proxy.port)
  if (proxy.protocol === 'https:') return 443
  if (proxy.protocol.startsWith('socks')) return 1080
  return 8080
}

function connectRawTcpOrTls(
  host: string,
  port: number,
  useTls: boolean,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    let settled = false
    const socket = useTls
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port })

    const cleanup = () => {
      socket.removeListener(useTls ? 'secureConnect' : 'connect', onConnect)
      socket.removeListener('error', onError)
      socket.removeListener('timeout', onTimeout)
      if (signal) signal.removeEventListener('abort', onAbort)
      socket.setTimeout(0)
    }

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    }

    const onConnect = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    }
    const onError = (err: Error) => fail(err)
    const onTimeout = () => fail(new Error(`Proxy connection timed out after ${timeoutMs}ms`))
    const onAbort = () => fail(abortError(signal))

    socket.setTimeout(timeoutMs)
    socket.once(useTls ? 'secureConnect' : 'connect', onConnect)
    socket.once('error', onError)
    socket.once('timeout', onTimeout)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function openHttpConnectTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<Duplex> {
  const socket = await connectRawTcpOrTls(
    proxy.hostname,
    proxyPortForUrl(proxy),
    proxy.protocol === 'https:',
    signal,
  )

  return await new Promise<Duplex>((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy()
      reject(abortError(signal))
      return
    }
    let settled = false
    let buffer: Buffer = Buffer.alloc(0)
    const authority = targetHost.includes(':') ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`

    const cleanup = () => {
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('end', onEnd)
      socket.removeListener('close', onClose)
      if (signal) signal.removeEventListener('abort', onAbort)
      socket.setTimeout(0)
    }

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    }

    const onAbort = () => fail(abortError(signal))
    const onError = (err: Error) => fail(err)
    const onEnd = () => fail(new Error('Proxy closed connection during CONNECT handshake'))
    const onClose = () => fail(new Error('Proxy socket closed during CONNECT handshake'))

    const onData = (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) {
        if (buffer.length > 16_384) fail(new Error('Proxy CONNECT response headers exceeded 16 KiB'))
        return
      }
      const headerText = buffer.subarray(0, headerEnd).toString('latin1')
      const remainder = buffer.subarray(headerEnd + 4)
      const statusLine = headerText.split('\r\n')[0] || ''
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})\b/i.exec(statusLine)
      const status = match ? Number(match[1]) : 0
      if (status < 200 || status >= 300) {
        fail(new Error(`Proxy CONNECT ${authority} failed: ${statusLine || 'invalid response'}`))
        return
      }
      settled = true
      cleanup()
      if (remainder.length > 0) {
        socket.unshift(remainder)
      }
      resolve(socket)
    }

    socket.setTimeout(DEFAULT_CONNECT_TIMEOUT_MS, () => {
      fail(new Error('Proxy CONNECT handshake timed out'))
    })
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('end', onEnd)
    socket.once('close', onClose)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: keep-alive\r\n\r\n`)
  })
}

function encodeSocks5ConnectRequest(targetHost: string, targetPort: number): Buffer {
  const ipVersion = net.isIP(targetHost)
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(targetPort, 0)

  if (ipVersion === 4) {
    const parts = targetHost.split('.').map((p) => Number(p))
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01, ...parts]), portBuf])
  }
  if (ipVersion === 6) {
    const groups = expandIpv6(targetHost)
    const addr = Buffer.alloc(16)
    for (let i = 0; i < 8; i++) addr.writeUInt16BE(groups[i], i * 2)
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), addr, portBuf])
  }
  const hostBytes = Buffer.from(targetHost, 'utf8')
  if (hostBytes.length > 255) {
    throw new Error(`SOCKS5 hostname exceeds 255 bytes: ${targetHost}`)
  }
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]), hostBytes, portBuf])
}

function expandIpv6(addr: string): number[] {
  const clean = addr.replace(/^\[|\]$/g, '').split('%')[0]
  const [leftRaw, rightRaw] = clean.split('::')
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : []
  const right = rightRaw ? rightRaw.split(':').filter(Boolean) : []
  const missing = Math.max(0, 8 - (left.length + right.length))
  const full = [...left, ...Array(missing).fill('0'), ...right]
  return full.slice(0, 8).map((part) => parseInt(part, 16) || 0)
}

async function openSocks5Tunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<Duplex> {
  const socket = await connectRawTcpOrTls(proxy.hostname, proxyPortForUrl(proxy), false, signal)

  return await new Promise<Duplex>((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy()
      reject(abortError(signal))
      return
    }
    let settled = false
    let stage: 'greeting' | 'connect' = 'greeting'
    let buffer: Buffer = Buffer.alloc(0)

    const cleanup = () => {
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('end', onEnd)
      socket.removeListener('close', onClose)
      if (signal) signal.removeEventListener('abort', onAbort)
      socket.setTimeout(0)
    }

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    }

    const onAbort = () => fail(abortError(signal))
    const onError = (err: Error) => fail(err)
    const onEnd = () => fail(new Error('SOCKS5 proxy closed connection during handshake'))
    const onClose = () => fail(new Error('SOCKS5 proxy socket closed during handshake'))

    const onData = (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      if (stage === 'greeting') {
        if (buffer.length < 2) return
        const ver = buffer[0]
        const method = buffer[1]
        buffer = buffer.subarray(2)
        if (ver !== 0x05 || method !== 0x00) {
          fail(new Error(`SOCKS5 proxy rejected no-auth handshake (ver=${ver}, method=${method})`))
          return
        }
        stage = 'connect'
        try {
          socket.write(encodeSocks5ConnectRequest(targetHost, targetPort))
        } catch (err) {
          fail(err as Error)
          return
        }
      }

      if (stage === 'connect') {
        if (buffer.length < 4) return
        const ver = buffer[0]
        const rep = buffer[1]
        const atyp = buffer[3]
        if (ver !== 0x05) {
          fail(new Error(`SOCKS5 invalid reply version: ${ver}`))
          return
        }
        if (rep !== 0x00) {
          fail(new Error(`SOCKS5 CONNECT failed with reply code 0x${rep.toString(16).padStart(2, '0')}`))
          return
        }
        let needed = 4
        if (atyp === 0x01) {
          needed += 4 + 2
        } else if (atyp === 0x04) {
          needed += 16 + 2
        } else if (atyp === 0x03) {
          if (buffer.length < 5) return
          needed += 1 + buffer[4] + 2
        } else {
          fail(new Error(`SOCKS5 unsupported ATYP: ${atyp}`))
          return
        }
        if (buffer.length < needed) return
        const remainder = buffer.subarray(needed)
        settled = true
        cleanup()
        if (remainder.length > 0) {
          socket.unshift(remainder)
        }
        resolve(socket)
      }
    }

    socket.setTimeout(DEFAULT_CONNECT_TIMEOUT_MS, () => {
      fail(new Error('SOCKS5 proxy handshake timed out'))
    })
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('end', onEnd)
    socket.once('close', onClose)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    socket.write(Buffer.from([0x05, 0x01, 0x00]))
  })
}

async function createProxyTunnelSocket(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  useTls: boolean,
  servername: string,
  signal?: AbortSignal,
): Promise<Duplex> {
  const proxy = new URL(proxyUrl)
  const rawSocket = proxy.protocol.startsWith('socks')
    ? await openSocks5Tunnel(proxy, targetHost, targetPort, signal)
    : await openHttpConnectTunnel(proxy, targetHost, targetPort, signal)

  if (!useTls) return rawSocket

  const tlsSock = tls.connect({
    socket: rawSocket,
    servername: net.isIP(servername) ? undefined : servername,
  })
  // Forward raw socket errors onto the TLS wrapper so callers only listen on tlsSock.
  rawSocket.on('error', (err) => {
    if (!tlsSock.destroyed) tlsSock.destroy(err)
  })
  return tlsSock
}

export async function createProxyWebSocketAgent(
  targetUrl: string,
): Promise<http.Agent | https.Agent | undefined> {
  const proxyUrl = await resolveProxyForUrlAsync(targetUrl)
  if (!proxyUrl) return undefined
  return buildSingleTargetProxyAgent(targetUrl, proxyUrl)
}

function buildSingleTargetProxyAgent(
  targetUrl: string,
  proxyUrl: string,
  signal?: AbortSignal,
): http.Agent | https.Agent {
  const parsed = new URL(targetUrl)
  const isTls = parsed.protocol === 'wss:' || parsed.protocol === 'https:'
  const targetHost = normalizeHost(parsed.hostname)
  const targetPort = targetPortForUrl(parsed)

  const AgentCtor = isTls ? https.Agent : http.Agent
  const agent = new AgentCtor({ keepAlive: false })
  ;(agent as any).createConnection = (
    opts: { host?: string; hostname?: string; port?: number | string; servername?: string },
    cb: (err: Error | null, socket?: Duplex) => void,
  ) => {
    const host = normalizeHost(opts.host || opts.hostname || targetHost)
    const port = Number(opts.port || targetPort)
    const servername = opts.servername || host
    void createProxyTunnelSocket(proxyUrl, host, port, isTls, servername, signal)
      .then((sock) => cb(null, sock))
      .catch((err) => cb(err instanceof Error ? err : new Error(String(err))))
    return undefined
  }
  return agent
}

function headersToRecord(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headersInit) return out
  const h = new Headers(headersInit)
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

async function normalizeBody(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (Buffer.isBuffer(body)) return body
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (typeof (body as Blob).arrayBuffer === 'function') {
    return Buffer.from(await (body as Blob).arrayBuffer())
  }
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), 'utf8')
  }
  throw new TypeError('Unsupported request body type for proxyAwareFetch')
}

function decompressResponseStream(
  res: http.IncomingMessage,
  contentEncoding: string | undefined,
): NodeJS.ReadableStream {
  const encoding = (contentEncoding || '').split(',')[0]?.trim().toLowerCase()
  let z: NodeJS.ReadWriteStream | null = null
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    z = zlib.createGunzip()
  } else if (encoding === 'deflate') {
    z = zlib.createInflate()
  } else if (encoding === 'br') {
    z = zlib.createBrotliDecompress()
  }
  if (!z) return res

  // Bidirectionally link upstream IncomingMessage errors and downstream stream closes
  // so mid-stream transport errors never go unhandled and body cancellation closes the socket.
  res.on('error', (err) => {
    const target = z as unknown as { destroyed?: boolean; destroy: (e?: Error) => void }
    if (!target.destroyed) target.destroy(err)
  })
  z.on('close', () => {
    if (!res.destroyed) res.destroy()
  })
  return res.pipe(z)
}

async function performProxiedHttpRequest(
  targetUrl: string,
  proxyUrl: string,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  signal?: AbortSignal,
): Promise<Response> {
  const target = new URL(targetUrl)
  const proxy = new URL(proxyUrl)
  const isHttps = target.protocol === 'https:'
  const isSocks = proxy.protocol.startsWith('socks')

  const reqHeaders: Record<string, string> = { ...headers }
  if (!reqHeaders['accept-encoding']) {
    reqHeaders['accept-encoding'] = 'gzip, deflate, br'
  }
  if (!reqHeaders['connection']) {
    reqHeaders['connection'] = 'close'
  }
  if (body !== undefined && !reqHeaders['content-length']) {
    reqHeaders['content-length'] = String(body.byteLength)
  }

  const useTunnel = isHttps || isSocks
  const proxyAgent = useTunnel ? buildSingleTargetProxyAgent(targetUrl, proxyUrl, signal) : undefined

  return await new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }

    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      reject(err)
    }

    let req: http.ClientRequest
    const onAbort = () => {
      const err = abortError(signal)
      req?.destroy(err)
      fail(err)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    const onResponse = (incoming: http.IncomingMessage) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)

      const respHeaders = new Headers()
      for (const [k, v] of Object.entries(incoming.headers)) {
        if (v === undefined) continue
        if (Array.isArray(v)) {
          for (const item of v) respHeaders.append(k, item)
        } else {
          respHeaders.set(k, v)
        }
      }

      const status = incoming.statusCode ?? 200
      const statusText = incoming.statusMessage ?? ''
      const noBodyStatus = status === 101 || status === 204 || status === 205 || status === 304 || method === 'HEAD'

      if (noBodyStatus) {
        incoming.resume()
        resolve(new Response(null, { status, statusText, headers: respHeaders }))
        return
      }

      const encoding = incoming.headers['content-encoding']
      if (encoding && /^(?:gzip|x-gzip|deflate|br)$/i.test(String(encoding).split(',')[0].trim())) {
        respHeaders.delete('content-encoding')
        respHeaders.delete('content-length')
      }

      const decoded = decompressResponseStream(incoming, typeof encoding === 'string' ? encoding : undefined)
      const onStreamAbort = () => {
        const err = abortError(signal)
        incoming.destroy(err)
        if (decoded !== incoming && 'destroy' in decoded && typeof (decoded as any).destroy === 'function') {
          ;(decoded as any).destroy(err)
        }
      }
      if (signal) {
        if (signal.aborted) onStreamAbort()
        else signal.addEventListener('abort', onStreamAbort, { once: true })
        incoming.once('close', () => signal.removeEventListener('abort', onStreamAbort))
      }

      const webStream = Readable.toWeb(decoded as Readable) as ReadableStream<Uint8Array>
      const response = new Response(webStream, { status, statusText, headers: respHeaders })
      try {
        Object.defineProperty(response, 'url', { value: targetUrl, configurable: true })
      } catch {
        // Ignore if runtime makes Response.url non-configurable.
      }
      resolve(response)
    }

    if (useTunnel && proxyAgent) {
      const transport = isHttps ? https : http
      const pathAndQuery = `${target.pathname}${target.search}`
      req = transport.request(
        {
          hostname: normalizeHost(target.hostname),
          port: targetPortForUrl(target),
          path: pathAndQuery,
          method,
          headers: {
            host: target.host,
            ...reqHeaders,
          },
          agent: proxyAgent,
        },
        onResponse,
      )
    } else {
      // Plain HTTP over HTTP proxy: use absolute-form request-target.
      reqHeaders.host = target.host
      const transport = proxy.protocol === 'https:' ? https : http
      req = transport.request(
        {
          hostname: proxy.hostname,
          port: proxyPortForUrl(proxy),
          path: target.href,
          method,
          headers: reqHeaders,
          agent: false,
        },
        onResponse,
      )
    }

    req.once('error', (err) => fail(err))
    if (body !== undefined && body.byteLength > 0) {
      req.write(body)
    }
    req.end()
  })
}

export async function proxyAwareFetch(
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  const reqObj = input instanceof Request ? input : null
  const initialUrl = reqObj ? reqObj.url : input instanceof URL ? input.href : String(input)
  const method = (init.method ?? reqObj?.method ?? 'GET').toUpperCase()
  const signal = init.signal ?? reqObj?.signal
  const redirectMode = init.redirect ?? reqObj?.redirect ?? 'follow'

  const mergedHeaders: Record<string, string> = {
    ...(reqObj ? headersToRecord(reqObj.headers) : {}),
    ...(init.headers ? headersToRecord(init.headers) : {}),
  }
  const bodyBuf = init.body !== undefined ? await normalizeBody(init.body) : reqObj?.body ? await normalizeBody(await reqObj.arrayBuffer()) : undefined

  let currentUrl = initialUrl
  let currentMethod = method
  let currentHeaders = mergedHeaders
  let currentBody = bodyBuf

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (signal?.aborted) throw abortError(signal)
    const proxyUrl = await resolveProxyForUrlAsync(currentUrl)
    const response = proxyUrl
      ? await performProxiedHttpRequest(currentUrl, proxyUrl, currentMethod, currentHeaders, currentBody, signal)
      : await globalThis.fetch(currentUrl, {
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody as any,
          signal,
          redirect: 'manual',
        })

    const isRedirect = [301, 302, 303, 307, 308].includes(response.status)
    const location = response.headers.get('location')
    if (!isRedirect || !location) {
      return response
    }
    if (redirectMode === 'error') {
      void response.body?.cancel().catch(() => {})
      throw new TypeError(`Fetch redirect error for ${currentUrl}`)
    }
    if (redirectMode === 'manual') {
      return response
    }
    if (hop === MAX_REDIRECTS) {
      void response.body?.cancel().catch(() => {})
      throw new TypeError(`Exceeded maximum redirects (${MAX_REDIRECTS}) for ${initialUrl}`)
    }

    const nextUrl = new URL(location, currentUrl).href
    void response.body?.cancel().catch(() => {})

    const prevOrigin = new URL(currentUrl).origin
    const nextOrigin = new URL(nextUrl).origin
    if (prevOrigin !== nextOrigin) {
      const stripped = { ...currentHeaders }
      delete stripped.authorization
      delete stripped.cookie
      currentHeaders = stripped
    }
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET'
      currentBody = undefined
      const stripped = { ...currentHeaders }
      delete stripped['content-length']
      delete stripped['content-type']
      currentHeaders = stripped
    }
    currentUrl = nextUrl
  }

  throw new Error('Unreachable redirect state')
}
