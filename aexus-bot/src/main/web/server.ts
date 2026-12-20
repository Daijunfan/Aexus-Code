import http from 'node:http'
import type net from 'node:net'
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { closeMedia, mediaAvailable } from '../media'
import { setPluginWindowDriver } from '../plugins/windows'
import { requestContext, withCaller } from '../request-context'
import { rendererDirectory } from '../resources'
import { setUiHandler, setViewGuard } from '../server'
import { SnapshotEncoder } from '../../shared/snapshot-wire'
import { createWebAuth, type WebSession } from './auth'
import { checkOrigin, createStreamTracker, sendErrorJson } from './http-utils'
import { createRpcIdempotency } from './idempotency'
import { handlePluginProxyRequest, projectPluginView, type PluginViewGrant } from './plugin-proxy'
import { createWebRouteHandler, type MediaSessionGrant } from './routes'
import { createWebEventsHub } from './ws-events'

export type WebServerOptions = {
  host?: string
  port?: number
  publicUrl?: string
  allowInsecure?: boolean
  renderer?: string
  trustProxy?: boolean
}

/** Optional transport over the existing Core; no model credentials reach the browser. */
export async function startWebServer(options: WebServerOptions = {}) {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 5151
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw Error('Invalid web port')
  }
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host)
  const configured = options.publicUrl ? new URL(options.publicUrl) : undefined
  if (
    configured &&
    (configured.pathname !== '/' ||
      !['https:', 'http:'].includes(configured.protocol) ||
      configured.username ||
      configured.password)
  ) {
    throw Error('Public URL must be an HTTP(S) origin, without credentials or a path')
  }
  if (!loopback && (!configured || (configured.protocol !== 'https:' && !options.allowInsecure))) {
    throw Error(
      'Remote listening requires --public-url https://… behind TLS; HTTP requires explicit --allow-insecure for a private test network',
    )
  }

  let origin = configured?.origin ?? ''
  const getOrigin = () => origin
  const renderer = options.renderer ?? rendererDirectory()
  const grants = new Map<string, PluginViewGrant>()
  const mediaSessions = new Map<string, MediaSessionGrant>()
  const idempotency = createRpcIdempotency()
  const snapshots = new SnapshotEncoder(randomUUID)
  const sockets = new Set<net.Socket>()
  // Revocation must close already-open HTTP streams as well as future requests.
  const streams = createStreamTracker()

  let isActiveBrowserClient: (clientId: string) => boolean = () => false
  const auth = createWebAuth(configured?.protocol === 'https:', {
    trustProxy: options.trustProxy,
    isActiveBrowserClient: (clientId) => isActiveBrowserClient(clientId),
  })

  const projectView = (value: any, session?: WebSession) => projectPluginView(value, origin, grants, session)
  const wsHub = createWebEventsHub({
    auth,
    getOrigin,
    checkOrigin: (req, required) => checkOrigin(req, origin, required),
    projectView,
  })
  isActiveBrowserClient = wsHub.hasActiveClient

  setUiHandler((op, args) => wsHub.ask(op, args))
  setPluginWindowDriver({
    async present() {},
    place() {},
    mode() {},
    async close(state) {
      const peer = state.clientId ? wsHub.peers.get(state.clientId) : undefined
      if (peer && peer.socket.readyState === WebSocket.OPEN) {
        await withCaller(peer.context, () => wsHub.ask('flush'))
      }
    },
  })
  setViewGuard(async (nextKind) => {
    const cid = requestContext().clientId
    if (cid && wsHub.peers.has(cid)) {
      await wsHub.ask('flush', { nextKind })
    }
  })

  const handleWebRoute = createWebRouteHandler({
    auth,
    renderer,
    getOrigin,
    grants,
    mediaSessions,
    peers: wsHub.peers,
    streams,
    idempotency,
    snapshots,
    projectView,
    closeSessionPeers: wsHub.closeSessionPeers,
  })

  const server = http.createServer(async (req, res) => {
    res.setHeader('referrer-policy', 'no-referrer')
    try {
      const url = new URL(req.url ?? '/', origin)
      if (handlePluginProxyRequest({ req, res, url, origin, auth, grants, streams })) {
        return
      }
      await handleWebRoute(req, res, url)
    } catch (error) {
      sendErrorJson(res, error)
    }
  })

  server.headersTimeout = 15_000
  server.requestTimeout = 60_000
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req, socket, head) => wsHub.handleUpgrade(req, socket, head))

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const bound = (server.address() as net.AddressInfo).port
  origin = configured?.origin ?? `http://${host === '::1' ? '[::1]' : host}:${bound}`

  const heartbeat = setInterval(() => {
    snapshots.prune()
    idempotency.prune()
    streams.prune()
    for (const [id, grant] of mediaSessions) {
      if (!auth.valid(grant.session) || !mediaAvailable(id)) {
        withCaller(grant.context, () => {
          try {
            closeMedia(id)
          } catch {}
        })
        mediaSessions.delete(id)
      }
    }
    for (const [id, grant] of grants) {
      if (!auth.valid(grant.session)) grants.delete(id)
    }
    wsHub.heartbeat()
  }, 30_000)
  heartbeat.unref()

  return {
    url: origin,
    port: bound,
    epoch: wsHub.epoch,
    async close() {
      clearInterval(heartbeat)
      setPluginWindowDriver(undefined)
      setViewGuard(async () => {})
      setUiHandler(async () => { throw Error('Web server closed') })
      wsHub.close()
      snapshots.clear()
      idempotency.clear()
      auth.clear()
      grants.clear()
      mediaSessions.clear()
      server.closeIdleConnections?.()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
