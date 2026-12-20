import http from 'node:http'
import { pluginBridge } from './plugin-bridge'
import { httpFailure, pipeAuthorized, sendJson, type StreamTracker } from './http-utils'
import type { WebAuth, WebSession } from './auth'

export type PluginViewGrant = {
  session: WebSession
  url: URL
  plugin: string
  workspace: string
  clientId?: string
}

export function projectPluginView(
  value: any,
  origin: string,
  grants: Map<string, PluginViewGrant>,
  session?: WebSession,
): any {
  if (!session || !value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => projectPluginView(item, origin, grants, session))
  if (typeof value.url === 'string' && typeof value.id === 'string' && value.plugin) {
    const url = new URL(value.url)
    if (url.hostname !== '127.0.0.1' || url.pathname.split('/')[1] !== value.id) {
      throw Error('Invalid internal plugin view')
    }
    grants.set(value.id, {
      session,
      url,
      plugin: String(value.plugin),
      workspace: String(value.workspace),
      clientId: value.clientId,
    })
    return { ...value, attached: true, url: `${origin}${url.pathname}${url.search}` }
  }
  return value
}

export function handlePluginProxyRequest(params: {
  req: http.IncomingMessage
  res: http.ServerResponse
  url: URL
  origin: string
  auth: WebAuth
  grants: Map<string, PluginViewGrant>
  streams: StreamTracker
}): boolean {
  const { req, res, url, origin, auth, grants, streams } = params
  const pluginId = url.pathname.split('/')[1]
  // An opaque-origin iframe owns a view-scoped capability, never a Core cookie.
  const grant = grants.get(pluginId)
  if (!grant) return false

  if (String(req.headers.host ?? '').toLowerCase() !== new URL(origin).host.toLowerCase()) {
    throw httpFailure('Untrusted Host header', 403, 'FORBIDDEN')
  }
  if (!auth.valid(grant.session)) {
    throw httpFailure('Plugin view expired; reopen it', 401, 'UNAUTHENTICATED')
  }
  const reqOrigin = req.headers.origin
  if (reqOrigin && reqOrigin !== origin && reqOrigin !== 'null') {
    throw httpFailure('Invalid plugin origin', 403, 'FORBIDDEN')
  }
  const hasSessionCookie = Boolean(req.headers.cookie?.includes('aexus_bot_session='))
  if (
    req.headers['sec-fetch-site'] === 'cross-site' &&
    (reqOrigin === origin || hasSessionCookie || req.headers['sec-fetch-dest'] === 'document')
  ) {
    throw httpFailure('Cross-site plugin view access is forbidden', 403, 'FORBIDDEN')
  }
  if (reqOrigin === origin || hasSessionCookie) {
    const activeSession = auth.session(req)
    if (activeSession.id !== grant.session.id) {
      throw httpFailure('Plugin view does not belong to this browser session', 403, 'FORBIDDEN')
    }
  }
  if (!['GET', 'HEAD', 'POST', 'OPTIONS'].includes(req.method ?? '')) {
    throw httpFailure('Unsupported method', 405, 'METHOD_NOT_ALLOWED')
  }
  if (req.method === 'POST') {
    throw httpFailure('Plugin RPC requires the authenticated parent Core channel', 403, 'FORBIDDEN')
  }
  if (reqOrigin === origin || reqOrigin === 'null') {
    res.setHeader('access-control-allow-origin', reqOrigin)
    res.setHeader('vary', 'Origin')
    res.setHeader('access-control-allow-methods', 'GET, HEAD, OPTIONS')
    res.setHeader('access-control-allow-headers', 'content-type')
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return true
  }
  if (url.pathname === `/${pluginId}/_agents-bridge.js`) {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' })
    res.end(pluginBridge(pluginId))
    return true
  }

  const outerPage = url.pathname === grant.url.pathname
  const childPage = url.pathname === `/${pluginId}/${grant.url.searchParams.get('frame')}`
  const bridgePage = req.method === 'GET' && (outerPage || childPage)
  const forwardedHeaders: Record<string, string | string[]> = {
    'content-type': req.headers['content-type'] ?? 'application/json',
    ...(req.headers.range ? { range: req.headers.range } : {}),
    ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}),
  }

  const proxy = http.request(
    { hostname: '127.0.0.1', port: grant.url.port, path: url.pathname + url.search, method: req.method, headers: forwardedHeaders },
    (upstream) => {
      res.statusCode = upstream.statusCode ?? 502
      for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'content-disposition']) {
        if (upstream.headers[key] && !(bridgePage && key === 'content-length')) {
          res.setHeader(key, upstream.headers[key]!)
        }
      }
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader(
        'content-security-policy',
        `sandbox allow-scripts allow-forms allow-downloads${outerPage ? ' allow-same-origin' : ''}; frame-ancestors 'self'`,
      )
      if (bridgePage) {
        const chunks: Buffer[] = []
        let bytes = 0
        upstream.on('data', (chunk) => {
          bytes += chunk.length
          if (bytes > 16 * 1024 * 1024 || !auth.valid(grant.session)) {
            upstream.destroy()
            res.destroy()
            return
          }
          chunks.push(Buffer.from(chunk))
        })
        upstream.once('end', () => {
          if (!auth.valid(grant.session)) {
            res.destroy()
            return
          }
          const html = Buffer.concat(chunks).toString('utf8')
          const bridge = '<script src="./_agents-bridge.js"></script>'
          const injected = /<head(?:\s[^>]*)?>/i.test(html)
            ? html.replace(/<head(?:\s[^>]*)?>/i, (head) => head + bridge)
            : html.replace(/^(<!doctype[^>]*>)?/i, (prefix) => prefix + bridge)
          res.end(injected)
        })
        upstream.once('error', () => res.destroy())
      } else {
        pipeAuthorized(upstream, res, () => auth.valid(grant.session))
      }
    },
  )

  proxy.on('error', () => {
    if (!res.headersSent) sendJson(res, { ok: false, error: 'Plugin service unavailable' }, 502)
    else res.destroy()
  })
  streams.track(
    res,
    () => auth.valid(grant.session),
    () => {
      proxy.destroy()
      res.end()
    },
  )
  req.pipe(proxy)
  return true
}
