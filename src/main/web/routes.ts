import fs from 'node:fs'
import type http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { authenticate } from '../agent-access'
import { closeMedia } from '../media'
import { runtimeInfo } from '../platform'
import { pluginWindows } from '../plugins/windows'
import { withCaller } from '../request-context'
import { handleRequest } from '../server'
import { APP_HOME, SOCKET_PATH } from '../../shared/core-paths'
import { controlEndpoint } from '../../../bin/platform.cjs'
import type { Request } from '../../shared/protocol'
import { SnapshotEncoder, snapshotCommand } from '../../shared/snapshot-wire'
import type { WebAuth, WebSession } from './auth'
import { checkOrigin, httpFailure, pipeAuthorized, readJsonBody, sendJson, type StreamTracker } from './http-utils'
import type { RpcIdempotency } from './idempotency'
import type { PluginViewGrant } from './plugin-proxy'
import {
  serveChatsAttachmentRoute,
  serveDownloadRoute,
  serveMediaRoute,
  serveStaticRendererAsset,
  type MediaSessionGrant,
} from './route-streams'
import type { WebPeer } from './ws-events'

export type { MediaSessionGrant } from './route-streams'

const PROJECTED_PLUGIN_CMDS = new Set(['plugin.open', 'plugin.windows', 'plugin.place', 'plugin.mode', 'plugin.view'])

export function createWebRouteHandler(deps: {
  auth: WebAuth
  renderer: string
  getOrigin: () => string
  grants: Map<string, PluginViewGrant>
  mediaSessions: Map<string, MediaSessionGrant>
  peers: Map<string, WebPeer>
  streams: StreamTracker
  idempotency: RpcIdempotency
  snapshots: SnapshotEncoder
  projectView: (value: any, session?: WebSession) => any
  closeSessionPeers: (sessionId: string) => void
}) {
  return async function handleWebRoute(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const origin = deps.getOrigin()
    checkOrigin(req, origin, req.method === 'POST' && !req.headers.authorization)

    if (url.pathname === '/api/login' && req.method === 'POST') {
      const data = await readJsonBody(req, 4096)
      sendJson(res, { ok: true, data: deps.auth.login(req, res, data.token) })
      return
    }
    if (url.pathname === '/api/bootstrap' && req.method === 'GET') {
      const session = deps.auth.session(req)
      sendJson(res, { ok: true, data: { csrf: session.csrf, expires: session.expires, server: runtimeInfo() } })
      return
    }
    if (url.pathname === '/api/health') {
      sendJson(res, { ok: true, data: { service: 'aexus-bot', apiVersion: 1 } })
      return
    }

    if (!url.pathname.startsWith('/api/')) {
      serveStaticRendererAsset(req, res, url, deps.renderer)
      return
    }

    const requestId = String(req.headers['x-request-id'] ?? randomUUID())
    if (!/^[\w-]{1,100}$/.test(requestId)) throw httpFailure('Invalid request ID')
    if (
      (url.pathname === '/api/download' ||
        url.pathname.startsWith('/api/media/') ||
        url.pathname.startsWith('/api/chats-attachments/')) &&
      ['GET', 'HEAD'].includes(req.method ?? '') &&
      !req.headers['x-agents-client']
    ) {
      req.headers['x-agents-client'] = url.searchParams.get('client') ?? ''
    }
    const current = deps.auth.context(req, requestId)

    if (url.pathname.startsWith('/api/media/')) {
      await serveMediaRoute({ req, res, url, current, auth: deps.auth, mediaSessions: deps.mediaSessions, streams: deps.streams })
      return
    }
    if (url.pathname.startsWith('/api/chats-attachments/') && (req.method === 'GET' || req.method === 'HEAD')) {
      serveChatsAttachmentRoute({ req, res, url, current, auth: deps.auth, streams: deps.streams })
      return
    }
    if (url.pathname === '/api/download' && req.method === 'GET') {
      await serveDownloadRoute({ res, url, current, auth: deps.auth })
      return
    }

    if (url.pathname === '/api/logout' && req.method === 'POST') {
      const id = deps.auth.logout(req, res)
      for (const [key, grant] of deps.mediaSessions) {
        if (grant.session.id === id) {
          withCaller(grant.context, () => {
            try {
              closeMedia(key)
            } catch {}
          })
          deps.mediaSessions.delete(key)
        }
      }
      deps.closeSessionPeers(id)
      deps.streams.prune()
      sendJson(res, { ok: true })
      return
    }

    if ((url.pathname !== '/api/rpc' && url.pathname !== '/api/follow') || req.method !== 'POST') {
      throw httpFailure('Unknown endpoint', 404, 'NOT_FOUND')
    }
    const value = await readJsonBody(req, 64 * 1024 * 1024)
    const request: Request = { cmd: value.cmd, args: value.args }
    if (
      typeof request.cmd !== 'string' ||
      !request.cmd ||
      (request.args !== undefined && (!request.args || Array.isArray(request.args) || typeof request.args !== 'object'))
    ) {
      throw httpFailure('Invalid Core request')
    }
    const pluginView = request.cmd === 'plugin.call' && request.args?.viewId ? deps.grants.get(String(request.args.viewId)) : undefined
    if (
      request.cmd === 'plugin.call' &&
      request.args?.viewId &&
      (!pluginView ||
        pluginView.session !== current.session ||
        pluginView.clientId !== current.context.clientId ||
        pluginView.plugin !== request.args.id ||
        pluginView.workspace !== request.args.workspace ||
        !pluginWindows().some((view) => view.id === request.args!.viewId))
    ) {
      throw httpFailure('Plugin view does not belong to this authenticated client', 403, 'FORBIDDEN')
    }

    if (url.pathname === '/api/follow') {
      if (!['session.follow', 'chats.follow', 'bot.follow'].includes(request.cmd)) {
        throw httpFailure('Only session.follow, chats.follow or bot.follow is allowed here')
      }
      const appHome = process.env.AEXUS_BOT_HOME || APP_HOME
      const socketPath = process.env.AEXUS_BOT_HOME ? controlEndpoint(appHome) : SOCKET_PATH
      const token =
        req.headers.authorization?.replace(/^Bearer /, '') ??
        fs.readFileSync(path.join(appHome, 'control.token'), 'utf8').trim()
      const upstream = net.connect(socketPath)
      const valid = () => {
        try {
          if (current.session) return deps.auth.valid(current.session)
          authenticate(token)
          return true
        } catch {
          return false
        }
      }
      deps.streams.track(res, valid, () => {
        upstream.destroy()
        res.end()
      })
      upstream.once('connect', () => {
        if (!valid()) {
          upstream.destroy()
          sendJson(res, { ok: false, error: 'Authentication expired' }, 401)
          return
        }
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
        upstream.write(`${JSON.stringify({ ...request, auth: token })}\n`)
        pipeAuthorized(upstream, res, valid)
      })
      upstream.on('error', () => {
        if (!res.headersSent) sendJson(res, { ok: false, error: 'Core unavailable' }, 503)
        else res.end()
      })
      return
    }

    const scopeId = current.session?.id ?? createHash('sha256').update(req.headers.authorization ?? '').digest('hex')
    try {
      let result: any = await deps.idempotency.execute(scopeId, requestId, request, () =>
        handleRequest(request, current.context),
      )
      if (value.snapshot?.version === 1 && snapshotCommand(request.cmd)) {
        result = deps.snapshots.encode(
          JSON.stringify([current.session?.id, current.context.principal, current.context.credentialHash, current.context.clientId]),
          request.cmd,
          request.args,
          result,
          typeof value.snapshot.base === 'string' ? value.snapshot.base : undefined,
        )
      }
      if (request.cmd === 'messenger.media-open' && current.session) {
        deps.mediaSessions.set(result.id, { session: current.session, context: current.context })
      }
      if (request.cmd === 'messenger.media-close') {
        deps.mediaSessions.delete(String(request.args?.id))
      }
      const activeSession = current.session ?? deps.peers.get(current.context.clientId ?? '')?.session
      const projected = PROJECTED_PLUGIN_CMDS.has(request.cmd) ? deps.projectView(result, activeSession) : result
      sendJson(res, { ok: true, data: projected })
    } finally {
      if (['plugin.dismiss', 'plugin.close'].includes(request.cmd)) {
        const id = String(request.args?.id ?? request.args?.viewId ?? '')
        if (id) deps.grants.delete(id)
      }
    }
  }
}
