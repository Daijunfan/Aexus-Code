import { randomUUID, randomUUID as requestId } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type net from 'node:net'
import path from 'node:path'
import { pipeline } from 'node:stream'
import type { PluginDescriptor, PluginRequest, PluginRuntime } from '../../shared/plugins'
import { authorize, requireAppAdministrator, requestContext, withCaller } from '../authorization'
import { dispatchCoreRequest } from '../core/dispatch/port'
import { applicationRoot } from '../resources'
import { pluginBridge } from '../web/plugin-bridge'
import { pluginFile } from './registry'

const DEFAULT_MAX_VIEWS_PER_SESSION = 8
const DEFAULT_MAX_VIEWS_GLOBAL = 32
const DEFAULT_VIEW_IDLE_TTL_MS = 30 * 60 * 1000

let maxViewsPerSession = DEFAULT_MAX_VIEWS_PER_SESSION
let maxViewsGlobal = DEFAULT_MAX_VIEWS_GLOBAL
let viewIdleTtlMs = DEFAULT_VIEW_IDLE_TTL_MS

export function setPluginViewLimitsForTests(limits?: {
  maxPerSession?: number
  maxGlobal?: number
  idleTtlMs?: number
}): void {
  maxViewsPerSession = limits?.maxPerSession ?? DEFAULT_MAX_VIEWS_PER_SESSION
  maxViewsGlobal = limits?.maxGlobal ?? DEFAULT_MAX_VIEWS_GLOBAL
  viewIdleTtlMs = limits?.idleTtlMs ?? DEFAULT_VIEW_IDLE_TTL_MS
}

type ManagedPluginView = {
  token: string
  sessionKey: string
  createdAt: number
  lastActiveAt: number
  clients: Set<http.ServerResponse>
  server: http.Server
  idleTimer: NodeJS.Timeout
  close: () => Promise<void>
}

const views = new Map<string, ManagedPluginView>()

export function activePluginViewCount(): number {
  return views.size
}

const httpFailure = (message: string, status = 400) => Object.assign(new Error(message), { status })

const mime = (file: string) =>
  ({
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.wasm': 'application/wasm',
    '.css': 'text/css',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.map': 'application/json',
  })[path.extname(file)] || 'application/octet-stream'

function streamPluginFile(file: string, headers: Record<string, string>, res: http.ServerResponse): void {
  const stream = fs.createReadStream(file)
  stream.once('open', () => {
    if (res.destroyed) {
      stream.destroy()
      return
    }
    res.writeHead(200, headers)
    pipeline(stream, res, (err) => {
      if (err && !res.destroyed) res.destroy()
    })
  })
  stream.once('error', () => {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: -32000, message: 'Plugin asset unavailable' } }))
    } else if (!res.destroyed) {
      res.destroy()
    }
  })
}

function callerSessionKey(caller: ReturnType<typeof requestContext>): string {
  const principalPart = caller.principal.kind === 'agent' ? `agent:${caller.principal.employeeId}` : 'operator'
  const credPart = caller.credentialHash || caller.clientId || 'local'
  return `${principalPart}:${credPart}`
}

function selectOldestEvictableView(candidates: ManagedPluginView[]): ManagedPluginView | undefined {
  if (!candidates.length) return undefined
  const sorted = [...candidates].sort((a, b) => {
    const aActive = a.clients.size > 0 ? 1 : 0
    const bActive = b.clients.size > 0 ? 1 : 0
    if (aActive !== bActive) return aActive - bActive
    return a.lastActiveAt - b.lastActiveAt || a.createdAt - b.createdAt
  })
  return sorted[0]
}

async function enforcePluginViewCaps(sessionKey: string): Promise<void> {
  while (true) {
    const sessionViews = [...views.values()].filter((v) => v.sessionKey === sessionKey)
    if (sessionViews.length < maxViewsPerSession) break
    const victim = selectOldestEvictableView(sessionViews)
    if (!victim) break
    await closePluginView(victim.token)
  }
  while (views.size >= maxViewsGlobal) {
    const victim = selectOldestEvictableView([...views.values()])
    if (!victim) break
    await closePluginView(victim.token)
  }
}

export async function openPluginViewServer(options: {
  id: string
  workspace: string
  plugin: PluginDescriptor
  runtime: PluginRuntime
}) {
  const { id, workspace, plugin, runtime } = options
  requireAppAdministrator()
  const caller = requestContext()
  const sessionKey = callerSessionKey(caller)
  await enforcePluginViewCaps(sessionKey)

  const token = randomUUID()
  const base = `/${token}/`
  const uiRoot = path.dirname(pluginFile(plugin.directory, plugin.renderer))
  const allowed = () => {
    try {
      withCaller(caller, () => {
        authorize('plugin.call', { id, workspace })
        requireAppAdministrator()
      })
    } catch (err) {
      throw httpFailure((err as Error)?.message || 'Plugin view access denied', 403)
    }
  }

  const clients = new Set<http.ServerResponse>()
  const sockets = new Set<net.Socket>()
  let unsubscribe: (() => void) | undefined
  let boundPort = 0

  const touchActivity = () => {
    const entry = views.get(token)
    if (entry) {
      entry.lastActiveAt = Date.now()
      scheduleIdleTimer(entry)
    }
  }

  const scheduleIdleTimer = (entry: ManagedPluginView) => {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => {
      if (!views.has(token)) return
      try {
        allowed()
      } catch {
        void closePluginView(token)
        return
      }
      if (entry.clients.size > 0 && Date.now() - entry.lastActiveAt < viewIdleTtlMs * 2) {
        scheduleIdleTimer(entry)
        return
      }
      if (Date.now() - entry.lastActiveAt >= viewIdleTtlMs) {
        void closePluginView(token)
      } else {
        scheduleIdleTimer(entry)
      }
    }, viewIdleTtlMs)
    entry.idleTimer.unref?.()
  }

  const server = http.createServer(async (req, res) => {
    try {
      const expectedHost = `127.0.0.1:${boundPort}`
      const expectedOrigin = `http://${expectedHost}`
      if (boundPort && String(req.headers.host ?? '').toLowerCase() !== expectedHost) {
        throw httpFailure('Untrusted Host header', 403)
      }
      const reqOrigin = req.headers.origin
      if (reqOrigin !== undefined && reqOrigin !== expectedOrigin && reqOrigin !== 'null') {
        throw httpFailure('Untrusted request origin', 403)
      }

      const url = new URL(req.url || '/', expectedOrigin)
      if (!url.pathname.startsWith(base)) {
        res.writeHead(404)
        res.end()
        return
      }
      const target = decodeURIComponent(url.pathname.slice(base.length))
      const isRpcEndpoint = target === 'rpc' || target === 'host-rpc'

      if (req.method === 'OPTIONS') {
        if (isRpcEndpoint) {
          if (reqOrigin !== expectedOrigin || req.headers['sec-fetch-site'] === 'cross-site') {
            throw httpFailure('Forbidden plugin RPC preflight', 403)
          }
          res.setHeader('access-control-allow-origin', expectedOrigin)
          res.setHeader('vary', 'Origin')
          res.setHeader('access-control-allow-methods', 'POST, OPTIONS')
          res.setHeader('access-control-allow-headers', 'content-type')
        } else if (reqOrigin === expectedOrigin || reqOrigin === 'null') {
          res.setHeader('access-control-allow-origin', reqOrigin)
          res.setHeader('vary', 'Origin')
          res.setHeader('access-control-allow-methods', 'GET, HEAD, OPTIONS')
          res.setHeader('access-control-allow-headers', 'content-type')
        }
        res.writeHead(204)
        res.end()
        return
      }

      if (!isRpcEndpoint && (reqOrigin === expectedOrigin || reqOrigin === 'null')) {
        res.setHeader('access-control-allow-origin', reqOrigin)
        res.setHeader('vary', 'Origin')
      }

      touchActivity()

      if (target === '_agents-bridge.js' && req.method === 'GET') {
        allowed()
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' })
        res.end(pluginBridge(token))
        return
      }
      if (target === 'host.html' && req.method === 'GET') {
        allowed()
        const html = fs
          .readFileSync(path.join(applicationRoot(), 'out/renderer/plugin-host.html'), 'utf8')
          .replaceAll('./assets/', './host-assets/')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
        return
      }
      if (target.startsWith('host-assets/') && req.method === 'GET') {
        allowed()
        const file = pluginFile(path.join(applicationRoot(), 'out/renderer/assets'), target.slice(12))
        streamPluginFile(file, { 'content-type': mime(file), 'x-content-type-options': 'nosniff' }, res)
        return
      }
      if (target === 'host-rpc' && req.method === 'POST') {
        if (req.headers['sec-fetch-site'] === 'cross-site') {
          throw httpFailure('Cross-site plugin host RPC is forbidden', 403)
        }
        if (reqOrigin !== undefined && reqOrigin !== expectedOrigin) {
          throw httpFailure('Untrusted plugin host RPC origin', 403)
        }
        allowed()
        if (reqOrigin === expectedOrigin) {
          res.setHeader('access-control-allow-origin', expectedOrigin)
          res.setHeader('vary', 'Origin')
        }
        let body = ''
        for await (const part of req) {
          body += part
          if (body.length > 1024 * 1024) throw Error('Permission request is too large')
        }
        const input = JSON.parse(body)
        if (!['plugin.resources', 'plugin.access'].includes(input.cmd)) {
          throw Error('Unknown plugin permission operation')
        }
        const result = await withCaller({ ...caller, requestId: requestId() }, () =>
          dispatchCoreRequest({ cmd: input.cmd, args: { ...input.args, id, workspace } }),
        )
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: true, data: result }))
        return
      }
      if (target === 'rpc' && req.method === 'POST') {
        if (req.headers['sec-fetch-site'] === 'cross-site') {
          throw httpFailure('Cross-site plugin RPC is forbidden', 403)
        }
        if (reqOrigin !== undefined && reqOrigin !== expectedOrigin) {
          throw httpFailure('Untrusted plugin RPC origin', 403)
        }
        allowed()
        if (reqOrigin === expectedOrigin) {
          res.setHeader('access-control-allow-origin', expectedOrigin)
          res.setHeader('vary', 'Origin')
        }
        req.setEncoding('utf8')
        let body = ''
        for await (const part of req) {
          body += part
          if (body.length > 64 * 1024 * 1024) throw new Error('Request too large')
        }
        const request = JSON.parse(body) as PluginRequest
        if (request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
          throw new Error('Invalid JSON RPC request')
        }
        const controller = new AbortController()
        const cancel = () => controller.abort()
        res.once('close', cancel)
        try {
          const reply = await withCaller({ ...caller, requestId: requestId(), signal: controller.signal }, () => {
            allowed()
            return runtime.request(request)
          })
          if (!res.destroyed) {
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            res.end(JSON.stringify(reply))
          }
        } finally {
          res.removeListener('close', cancel)
        }
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      if (target === 'events') {
        allowed()
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        res.write(': connected\n\n')
        clients.add(res)
        req.on('close', () => clients.delete(res))
        return
      }
      if (target.startsWith('data/')) {
        allowed()
        const assetRel = target.slice(5)
        if (!assetRel || assetRel.includes('\0') || assetRel.split(/[\\/]+/).includes('..')) {
          throw httpFailure('Invalid plugin asset path', 403)
        }
        if (!runtime.readAsset) throw new Error('This plugin has no asset reader')
        const asset = await runtime.readAsset(assetRel)
        res.writeHead(200, {
          'content-type': asset.mimeType,
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        })
        res.end(Buffer.from(asset.bytes))
        return
      }

      // Static plugin renderer HTML & assets: always recheck `allowed()` before serving (`R2-SEC-05`).
      allowed()
      const relative = target || path.basename(plugin.renderer)
      const file = pluginFile(uiRoot, relative)
      const headers = { 'content-type': mime(file), 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' }
      if (relative === path.basename(plugin.renderer)) {
        const html = fs.readFileSync(file, 'utf8')
        const bridge = '<script src="./_agents-bridge.js"></script>'
        res.writeHead(200, headers)
        res.end(html.replace(/<head(?:\s[^>]*)?>/i, (head) => head + bridge))
      } else {
        streamPluginFile(file, headers, res)
      }
    } catch (error) {
      const status = typeof (error as { status?: number })?.status === 'number' ? (error as { status: number }).status : 400
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: -32000, message: String((error as Error).message) } }))
      } else if (!res.destroyed) {
        res.destroy()
      }
    }
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  boundPort = (server.address() as net.AddressInfo).port
  try {
    unsubscribe = await runtime.subscribe?.(
      (event) => {
        if (!clients.size) return
        try {
          allowed()
        } catch {
          for (const client of clients) client.end()
          clients.clear()
          return
        }
        const packet = `data: ${JSON.stringify(event)}\n\n`
        for (const client of clients) {
          if (client.writableLength > 32 * 1024 * 1024) client.destroy()
          else client.write(packet)
        }
      },
      { stateMode: 'delta', initialState: false },
    )
  } catch (error) {
    server.close()
    throw error
  }

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    const entry = views.get(token)
    if (entry) clearTimeout(entry.idleTimer)
    unsubscribe?.()
    for (const client of clients) client.end()
    clients.clear()
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  const now = Date.now()
  const placeholderTimer = setTimeout(() => {}, viewIdleTtlMs)
  placeholderTimer.unref?.()
  const managed: ManagedPluginView = {
    token,
    sessionKey,
    createdAt: now,
    lastActiveAt: now,
    clients,
    server,
    idleTimer: placeholderTimer,
    close,
  }
  views.set(token, managed)
  scheduleIdleTimer(managed)

  return {
    id: token,
    plugin: plugin.id,
    name: plugin.name,
    workspace,
    url: `http://127.0.0.1:${boundPort}${base}host.html?frame=${encodeURIComponent(path.basename(plugin.renderer))}&name=${encodeURIComponent(plugin.name)}`,
  }
}

export async function closePluginView(id: string) {
  const view = views.get(id)
  if (view) {
    views.delete(id)
    clearTimeout(view.idleTimer)
    await view.close()
  }
  return { closed: true }
}

export async function closeAllPluginViews(): Promise<void> {
  await Promise.all([...views.keys()].map((id) => closePluginView(id)))
}
