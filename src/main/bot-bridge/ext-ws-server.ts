import { EventEmitter } from 'node:events'
import http from 'node:http'
import type net from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { ChromeRelayError, relayProtocol, type RelayBotOperation, type RelayCapability, type RelayCookie, type RelayMethod, type RelayNotice, type RelayParams, type RelayTabOperation } from './relay-protocol'

const DEFAULT_EXT_HOST = '127.0.0.1'
const DEFAULT_EXT_PORT = 19528

type BridgeLogger = { log: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }

type PendingRpc = {
  resolve: (value: any) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}
type Peer = RelayNotice & { socket: WebSocket; origin?: string }
const CHROME_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const BOOTSTRAP = new Set<RelayMethod>(['ping', 'reloadExtension', 'setConfig', 'cleanupTabs'])

/** Chrome is the local transport peer. UI and CLI clients use the authenticated Core. */
export class ExtensionBridgeServer extends EventEmitter {
  private peer: Peer | null = null
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private server: http.Server | null = null
  private listenRetry?: ReturnType<typeof setTimeout>
  private ws = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false })
  private detachUpgrade?: () => void
  private bound = 0
  private readonly reloaded = new Set<string>()
  public listenError: string | null = null

  constructor({ logger = console }: { logger?: BridgeLogger } = {}) {
    super()
    this.logger = logger
  }
  private readonly logger: BridgeLogger

  get boundPort() { return this.bound }
  get connected() { return this.peer?.version === relayProtocol.version && this.peer.socket.readyState === WebSocket.OPEN }
  get extension() {
    if (!this.peer) return null
    const { version, extensionVersion, capabilities } = this.peer
    return { version, extensionVersion, capabilities }
  }
  supports(capability: RelayCapability) { return this.connected && Boolean(this.peer?.capabilities.includes(capability)) }

  attach(server: http.Server, pathName = relayProtocol.path): void {
    const upgrade = (request: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
      const origin = request.headers.origin
      if (request.url !== pathName) {
        if (server.listenerCount('upgrade') === 1) socket.destroy()
        return
      }
      // Native local tools predate the browser Origin header. Websites always
      // supply an origin and must never become a Chrome peer.
      if (!LOOPBACK.has(request.socket.remoteAddress ?? '') || origin && !CHROME_ORIGIN.test(origin)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      this.ws.handleUpgrade(request, socket, head, client => this.accept(client, origin))
    }
    server.on('upgrade', upgrade)
    this.detachUpgrade = () => server.off('upgrade', upgrade)
  }

  async listen(host = DEFAULT_EXT_HOST, port = DEFAULT_EXT_PORT, pathName = relayProtocol.path): Promise<number> {
    if (this.server) return this.bound
    this.listenError = null
    if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
      this.listenError = 'Chrome relay must listen on loopback'
      return 0
    }
    const server = http.createServer((_req, res) => {
      res.writeHead(404).end()
    })
    this.server = server
    this.attach(server, pathName)
    return await new Promise<number>((resolve) => {
      const bind = () => {
        if (this.server === server) server.listen(port, host === 'localhost' ? '127.0.0.1' : host)
      }
      server.on('error', (error: NodeJS.ErrnoException) => {
        if (this.server !== server) return
        if (this.listenError !== error.message) this.logger.log(`[chats] Chrome relay listener: ${error.message}`)
        this.listenError = error.message
        if (error.code === 'EADDRINUSE' && !this.bound) {
          this.listenRetry = setTimeout(bind, 3000)
          this.listenRetry.unref()
        } else if (!this.bound) {
          this.server = null
          this.detachUpgrade?.()
        }
        resolve(0)
      })
      server.once('listening', () => {
        if (this.server !== server) { server.close(); resolve(0); return }
        this.listenError = null
        this.bound = (server.address() as net.AddressInfo).port
        resolve(this.bound)
      })
      bind()
    })
  }

  private accept(socket: WebSocket, origin?: string) {
    const handshake = setTimeout(() => socket.close(1008, 'Relay hello required'), 4000)
    handshake.unref()
    const heartbeat = setInterval(() => {
      if (!alive) socket.terminate()
      else {
        alive = false
        socket.ping()
      }
    }, 25000)
    heartbeat.unref()
    let alive = true
    const cleanup = () => {
      clearTimeout(handshake)
      clearInterval(heartbeat)
      if (this.peer?.socket === socket) this.disconnect()
    }
    socket.on('pong', () => { alive = true })
    socket.on('error', cleanup)
    socket.once('close', cleanup)
    // Keep the native loopback RPC adapter compatible. Browser peers must
    // identify their extension and version before receiving any operation.
    if (!origin) {
      clearTimeout(handshake)
      this.bind({ socket, version: relayProtocol.version, extensionVersion: '', capabilities: [] })
    }
    socket.on('message', (data, binary) => {
      if (binary) return socket.close(1003, 'Relay expects JSON')
      let reply
      try { reply = JSON.parse(data.toString()) } catch { return socket.close(1007, 'Invalid relay JSON') }
      if (reply?.type === 'hello') {
        if (!origin || this.peer?.socket === socket) return
        if (reply.client !== relayProtocol.client || typeof reply.version !== 'string') return socket.close(1008, 'Unknown relay extension')
        clearTimeout(handshake)
        const announced = Number.isSafeInteger(reply.protocolVersion) ? reply.protocolVersion : 0
        // Chrome can update the manifest while an earlier worker is still alive.
        const version = announced === relayProtocol.version && reply.implementation !== relayProtocol.implementation ? 0 : announced
        const capabilities = Array.isArray(reply.capabilities)
          ? relayProtocol.capabilities.filter(value => reply.capabilities.includes(value)) as RelayCapability[]
          : []
        this.bind({ socket, origin, version, extensionVersion: reply.version, capabilities })
        return
      }
      const peer = this.peer
      if (peer?.socket !== socket || reply?.type === 'heartbeat') return
      if (reply?.type === 'tabClosed' && this.connected && Number.isSafeInteger(reply.tabId)) {
        this.emit('tab-closed', reply.tabId)
        return
      }
      if (origin && peer.version !== 0 && reply?.protocolVersion !== peer.version) return socket.close(1008, 'Relay version changed')
      if (reply?.type === 'responseUpdate' && this.supports('responsePush')) {
        if (Number.isSafeInteger(reply.tabId) && typeof reply.watchId === 'string' && Number.isSafeInteger(reply.sequence)) {
          this.emit('response-update', reply)
        }
        return
      }
      if (!Number.isSafeInteger(reply?.id) || typeof reply.ok !== 'boolean') return
      const entry = this.pending.get(reply.id)
      if (!entry) return
      this.pending.delete(reply.id)
      clearTimeout(entry.timer)
      if (reply.ok) entry.resolve(reply.result)
      else entry.reject(new ChromeRelayError(reply.error?.code || 'CHROME_RELAY_OPERATION_FAILED',
        reply.error?.message || (typeof reply.error === 'string' ? reply.error : 'Chrome relay operation failed'), 409))
    })
  }

  private bind(peer: Peer) {
    const previous = this.peer
    if (previous && previous.socket !== peer.socket) {
      if (previous.origin && previous.origin !== peer.origin) return peer.socket.close(1013, 'A Chrome relay is already connected')
      this.disconnect()
      previous.socket.terminate()
    }
    this.peer = peer
    if (this.connected) {
      this.emit('connected')
    } else this.emit('extension-update')
    const outdated = peer.version === 0 || this.connected && relayProtocol.capabilities.some(capability =>
      !peer.capabilities.includes(capability as RelayCapability))
    if (!outdated || !peer.origin || this.reloaded.has(peer.origin)) return
    this.reloaded.add(peer.origin)
    void this.reloadExtension()
  }

  private disconnect() {
    const wasConnected = this.peer?.version === relayProtocol.version
    this.peer = null
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(new ChromeRelayError('CHROME_RELAY_DISCONNECTED', 'Chrome extension disconnected'))
    }
    this.pending.clear()
    if (wasConnected) this.emit('disconnected')
    else this.emit('extension-update')
  }

  rpc<T = any, Method extends RelayMethod = RelayMethod>(
    method: Method, params: RelayParams[Method] = {} as RelayParams[Method], timeoutMs = relayProtocol.methods[method],
  ): Promise<T> {
    const peer = this.peer
    if (peer?.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ChromeRelayError('CHATS_RELAY_OFFLINE', 'Aexus Bot Chrome extension is disconnected'))
    }
    if (!this.connected && !BOOTSTRAP.has(method)) {
      return Promise.reject(new ChromeRelayError('CHROME_RELAY_UPDATE_REQUIRED', 'Reload Aexus Bot Chats Relay in chrome://extensions'))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ChromeRelayError('CHROME_RELAY_TIMEOUT', `Chrome relay timed out: ${method}`, 504))
      }, timeoutMs ?? 25000)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      peer.socket.send(JSON.stringify({ id, method, params, ...(peer.version === relayProtocol.version ? { protocolVersion: peer.version } : {}) }), error => {
        if (!error) return
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new ChromeRelayError('CHROME_RELAY_DISCONNECTED', 'Chrome extension disconnected while sending an operation'))
      })
    })
  }

  createTab(url = 'about:blank'): Promise<{ tabId: number; windowId?: number }> { return this.rpc('createTab', { url }) }
  navigateTab(tabId: number, url: string, opts = {}): Promise<{ ok: boolean; url?: string }> {
    return this.rpc('navigateTab', { tabId, url, ...opts })
  }
  closeTab(tabId: number) { return this.rpc('closeTab', { tabId }).catch(() => undefined) }
  cleanupTabs() { return this.rpc('cleanupTabs').catch(() => undefined) }
  reloadExtension() { return this.rpc('reloadExtension').catch(() => ({ ok: false })) }
  setConfig(config: RelayParams['setConfig']) { return this.rpc<{ ok: boolean }>('setConfig', config) }
  openBotPage(provider: 'dots' | 'grok', url: string): Promise<{ opened: true }> { return this.rpc('openBotPage', { provider, url }) }
  botPage<T>(provider: 'dots' | 'grok', url: string, operation: RelayBotOperation, args: Record<string, unknown> = {}): Promise<T> {
    return this.rpc('botPage', { provider, url, operation, args }, operation === 'send' ? 45000 : undefined)
  }
  async tabOp<T = any>(tabId: number, op: RelayTabOperation, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const res = await this.rpc<{ ok?: boolean; error?: string; data?: T }>('tabOp', { tabId, op, params }, timeoutMs)
    if (res?.ok === false) throw new ChromeRelayError('CHROME_RELAY_OPERATION_FAILED', res.error || `Chrome tab operation failed: ${op}`, 409)
    return res?.data as T
  }
  fetchImageDataUrl(url: string, tabId?: number): Promise<{ ok: boolean; dataUrl?: string; mimeType?: string; error?: string }> {
    return this.rpc('fetchImageDataUrl', { url, ...(typeof tabId === 'number' ? { tabId } : {}) })
  }
  confirmResearch(tabId: number, providerId?: string): Promise<{ ok: boolean; confirmed: boolean; label?: string; error?: string }> {
    return this.rpc('confirmResearch', { tabId, ...(providerId ? { providerId } : {}) })
  }
  getCookies(domains: string[]): Promise<{ cookies: RelayCookie[]; count: number; localStorage?: Record<string, string> }> {
    return this.rpc('getCookies', { domains })
  }

  close() {
    clearTimeout(this.listenRetry)
    if (this.peer) this.disconnect()
    this.detachUpgrade?.()
    for (const client of this.ws.clients) client.terminate()
    this.ws.close()
    this.server?.close()
    this.server = null
    this.bound = 0
  }
}
