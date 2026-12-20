import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import type net from 'node:net'
import path from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { APP_HOME } from '../../shared/core-paths'
import {
  ChromeRelayError,
  relayProtocol,
  type RelayBotOperation,
  type RelayCapability,
  type RelayCookie,
  type RelayMethod,
  type RelayNotice,
  type RelayParams,
  type RelayTabOperation,
} from './relay-protocol'

const DEFAULT_EXT_HOST = '127.0.0.1'
const DEFAULT_EXT_PORT = 19528
const HANDSHAKE_TIMEOUT_MS = 4000
const HEARTBEAT_INTERVAL_MS = 25000
const MAX_RELOADED_ORIGINS = 64
const MIN_TOKEN_LENGTH = 32
const HEX_32B_RE = /^[0-9a-f]{64}$/i

type BridgeLogger = { log: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }

export type ExtensionBridgeOptions = {
  logger?: BridgeLogger
  authToken?: string
  tokenFile?: string
}

type PendingRpc = {
  resolve: (value: any) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}
type Peer = RelayNotice & { socket: WebSocket; origin?: string }

const CHROME_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOOPBACK_HOST_HEADER_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i
const BOOTSTRAP = new Set<RelayMethod>(['ping', 'reloadExtension', 'setConfig', 'cleanupTabs'])

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest()
}

export function computeRelayClientProof(pairingToken: string, serverNonce: string, clientNonce: string): string {
  return crypto.createHmac('sha256', pairingToken).update(`client:${serverNonce}:${clientNonce}`, 'utf8').digest('hex')
}

export function computeRelayServerProof(pairingToken: string, clientNonce: string, serverNonce: string): string {
  return crypto.createHmac('sha256', pairingToken).update(`server:${clientNonce}:${serverNonce}`, 'utf8').digest('hex')
}

function isValidLoopbackHostHeader(hostHeader: string | undefined, expectedPort?: number): boolean {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false
  const match = LOOPBACK_HOST_HEADER_RE.exec(hostHeader.trim())
  if (!match) return false
  if (match[2] !== undefined) {
    const port = Number(match[2])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
    if (expectedPort && expectedPort > 0 && port !== expectedPort) return false
  }
  return true
}

function readPersistedToken(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as { token?: unknown }
      if (typeof parsed?.token === 'string' && parsed.token.trim().length >= MIN_TOKEN_LENGTH) {
        try { fs.chmodSync(filePath, 0o600) } catch { /* ignore on non-POSIX */ }
        return parsed.token.trim()
      }
    } catch {
      if (raw.length >= MIN_TOKEN_LENGTH && !raw.includes('\n')) {
        try { fs.chmodSync(filePath, 0o600) } catch { /* ignore on non-POSIX */ }
        return raw
      }
    }
  } catch {
    return null
  }
  return null
}

function loadOrCreatePairingToken(filePath: string): string {
  const existing = readPersistedToken(filePath)
  if (existing) return existing

  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const fresh = crypto.randomBytes(32).toString('hex')
  const payload = JSON.stringify({ token: fresh, createdAt: Date.now() }, null, 2) + '\n'

  try {
    fs.writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    try { fs.chmodSync(filePath, 0o600) } catch { /* ignore on non-POSIX */ }
    return fresh
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      const raced = readPersistedToken(filePath)
      if (raced) return raced
    }
    const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      try { fs.chmodSync(tmp, 0o600) } catch { /* ignore on non-POSIX */ }
      fs.renameSync(tmp, filePath)
      try { fs.chmodSync(filePath, 0o600) } catch { /* ignore on non-POSIX */ }
      return fresh
    } finally {
      try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    }
  }
}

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
  private readonly injectedToken?: string
  private readonly customTokenFile?: string
  private cachedToken: string | null = null
  private cachedTokenPath: string | null = null
  public listenError: string | null = null
  public lastAuthError: string | null = null

  constructor({ logger = console, authToken, tokenFile }: ExtensionBridgeOptions = {}) {
    super()
    this.logger = logger
    if (typeof authToken === 'string' && authToken.trim().length > 0) {
      this.injectedToken = authToken.trim()
    }
    if (typeof tokenFile === 'string' && tokenFile.trim().length > 0) {
      this.customTokenFile = path.resolve(tokenFile.trim())
    }
    this.ensurePairingToken()
  }
  private readonly logger: BridgeLogger

  private resolveTokenFile(): string {
    if (this.customTokenFile) return this.customTokenFile
    const home = process.env.AEXUS_BOT_HOME || APP_HOME
    return path.join(home, 'chats-web', 'ext-bridge-token.json')
  }

  private ensurePairingToken(): string {
    if (this.injectedToken) return this.injectedToken
    const targetPath = this.resolveTokenFile()
    if (this.cachedToken && this.cachedTokenPath === targetPath && fs.existsSync(targetPath)) {
      return this.cachedToken
    }
    const loaded = loadOrCreatePairingToken(targetPath)
    this.cachedToken = loaded
    this.cachedTokenPath = targetPath
    return loaded
  }

  get pairingToken(): string {
    return this.ensurePairingToken()
  }

  get tokenFilePath(): string {
    return this.resolveTokenFile()
  }

  get boundPort() { return this.bound }
  get connected() { return this.peer?.version === relayProtocol.version && this.peer.socket.readyState === WebSocket.OPEN }
  get extension() {
    if (!this.peer) return null
    const { version, extensionVersion, capabilities } = this.peer
    return { version, extensionVersion, capabilities }
  }
  supports(capability: RelayCapability) { return this.connected && Boolean(this.peer?.capabilities.includes(capability)) }

  private verifyClientAuth(reply: Record<string, unknown>, serverNonce: string): { ok: boolean; clientNonce: string } {
    const token = this.ensurePairingToken()
    const rawNonce = typeof reply.clientNonce === 'string'
      ? reply.clientNonce
      : typeof reply.authNonce === 'string'
        ? reply.authNonce
        : ''
    const clientNonce = rawNonce.trim()

    if (typeof reply.authProof === 'string' && HEX_32B_RE.test(reply.authProof) && clientNonce.length >= 16 && clientNonce.length <= 256) {
      const provided = Buffer.from(reply.authProof, 'hex')
      const expected = crypto.createHmac('sha256', token).update(`client:${serverNonce}:${clientNonce}`, 'utf8').digest()
      if (provided.length === 32 && expected.length === 32 && crypto.timingSafeEqual(provided, expected)) {
        return { ok: true, clientNonce }
      }
      return { ok: false, clientNonce: '' }
    }

    if (typeof reply.authToken === 'string' && reply.authToken.length > 0) {
      const providedDigest = sha256Buffer(reply.authToken)
      const expectedDigest = sha256Buffer(token)
      const sameLength = reply.authToken.length === token.length
      if (crypto.timingSafeEqual(providedDigest, expectedDigest) && sameLength) {
        return { ok: true, clientNonce: clientNonce || 'direct' }
      }
    }

    return { ok: false, clientNonce: '' }
  }

  attach(server: http.Server, pathName = relayProtocol.path): void {
    this.ensurePairingToken()
    const upgrade = (request: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
      const origin = request.headers.origin
      if (request.url !== pathName) {
        if (server.listenerCount('upgrade') === 1) socket.destroy()
        return
      }
      const addr = server.address()
      const expectedPort = typeof addr === 'object' && addr ? addr.port : this.bound
      if (
        !LOOPBACK.has(request.socket.remoteAddress ?? '') ||
        !isValidLoopbackHostHeader(request.headers.host, expectedPort) ||
        (origin && !CHROME_ORIGIN.test(origin))
      ) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      this.ws.handleUpgrade(request, socket, head, (client) => {
        request.socket.once('end', () => {
          try { client.terminate() } catch { /* ignore */ }
        })
        this.accept(client, origin)
      })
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
    this.ensurePairingToken()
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
    let authenticated = false
    const serverNonce = crypto.randomBytes(32).toString('hex')
    const handshake = setTimeout(() => {
      this.lastAuthError = 'CHROME_RELAY_AUTH_REQUIRED'
      socket.close(1008, 'CHROME_RELAY_AUTH_REQUIRED: Relay hello required')
    }, HANDSHAKE_TIMEOUT_MS)
    handshake.unref()
    let alive = true
    const heartbeat = setInterval(() => {
      if (!alive) socket.terminate()
      else {
        alive = false
        socket.ping()
      }
    }, HEARTBEAT_INTERVAL_MS)
    heartbeat.unref()
    const cleanup = () => {
      clearTimeout(handshake)
      clearInterval(heartbeat)
      if (this.peer?.socket === socket) this.disconnect()
    }
    socket.on('pong', () => { alive = true })
    socket.on('error', cleanup)
    socket.once('close', cleanup)

    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({
        type: 'challenge',
        serverNonce,
        protocolVersion: relayProtocol.version,
      }), () => {})
    }

    socket.on('message', (data, binary) => {
      if (binary) return socket.close(1003, 'Relay expects JSON')
      let parsed: unknown
      try {
        parsed = JSON.parse(data.toString())
      } catch {
        return socket.close(1007, 'Invalid relay JSON')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return socket.close(1007, 'Invalid relay payload')
      }
      const reply = parsed as Record<string, any>

      if (!authenticated) {
        if (reply.type !== 'hello') {
          clearTimeout(handshake)
          this.lastAuthError = 'CHROME_RELAY_AUTH_REQUIRED'
          return socket.close(1008, 'CHROME_RELAY_AUTH_REQUIRED: Relay authentication required')
        }
        if (origin) {
          if (reply.client !== relayProtocol.client || typeof reply.version !== 'string') {
            clearTimeout(handshake)
            return socket.close(1008, 'Unknown relay extension')
          }
        } else if (typeof reply.client !== 'string' || !reply.client.trim() || typeof reply.version !== 'string') {
          clearTimeout(handshake)
          return socket.close(1008, 'Unknown relay client')
        }

        const auth = this.verifyClientAuth(reply, serverNonce)
        if (!auth.ok) {
          clearTimeout(handshake)
          this.lastAuthError = 'CHROME_RELAY_AUTH_REQUIRED'
          this.emit('auth-error', new ChromeRelayError('CHROME_RELAY_AUTH_REQUIRED', 'Relay authentication failed', 401))
          return socket.close(1008, 'CHROME_RELAY_AUTH_REQUIRED: Relay authentication failed')
        }

        authenticated = true
        this.lastAuthError = null
        clearTimeout(handshake)

        const token = this.ensurePairingToken()
        const serverProof = computeRelayServerProof(token, auth.clientNonce, serverNonce)
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            type: 'helloAck',
            protocolVersion: relayProtocol.version,
            serverNonce,
            serverProof,
          }), () => {})
        }

        const announced = Number.isSafeInteger(reply.protocolVersion)
          ? Number(reply.protocolVersion)
          : origin
            ? 0
            : relayProtocol.version
        const version =
          announced === relayProtocol.version &&
          (origin ? reply.implementation !== relayProtocol.implementation : (reply.implementation !== undefined && reply.implementation !== relayProtocol.implementation))
            ? 0
            : announced
        const capabilities = Array.isArray(reply.capabilities)
          ? (relayProtocol.capabilities.filter((value) => reply.capabilities.includes(value)) as RelayCapability[])
          : origin
            ? []
            : ([...relayProtocol.capabilities] as RelayCapability[])
        this.bind({ socket, ...(origin ? { origin } : {}), version, extensionVersion: reply.version, capabilities })
        return
      }

      if (reply.type === 'hello') return
      const peer = this.peer
      if (peer?.socket !== socket || reply.type === 'heartbeat') return
      if (reply.type === 'tabClosed' && this.connected && Number.isSafeInteger(reply.tabId)) {
        this.emit('tab-closed', reply.tabId)
        return
      }
      if (origin && peer.version !== 0 && reply.protocolVersion !== peer.version) {
        return socket.close(1008, 'Relay version changed')
      }
      if (reply.type === 'responseUpdate' && this.supports('responsePush')) {
        if (Number.isSafeInteger(reply.tabId) && typeof reply.watchId === 'string' && Number.isSafeInteger(reply.sequence)) {
          this.emit('response-update', reply)
        }
        return
      }
      if (!Number.isSafeInteger(reply.id) || reply.id < 1 || typeof reply.ok !== 'boolean') return
      const entry = this.pending.get(reply.id)
      if (!entry) return
      this.pending.delete(reply.id)
      clearTimeout(entry.timer)
      if (reply.ok) {
        entry.resolve(reply.result)
      } else {
        const errObj = reply.error && typeof reply.error === 'object' ? reply.error : null
        const errCode = typeof errObj?.code === 'string' && errObj.code ? errObj.code : 'CHROME_RELAY_OPERATION_FAILED'
        const errMsg = typeof errObj?.message === 'string' && errObj.message
          ? errObj.message
          : typeof reply.error === 'string' && reply.error
            ? reply.error
            : 'Chrome relay operation failed'
        const status = errCode === 'CHROME_RELAY_AUTH_REQUIRED' ? 401 : 409
        entry.reject(new ChromeRelayError(errCode, errMsg, status))
      }
    })
  }

  private rememberReloadedOrigin(origin: string) {
    if (this.reloaded.has(origin)) return
    while (this.reloaded.size >= MAX_RELOADED_ORIGINS) {
      const oldest = this.reloaded.values().next().value
      if (oldest === undefined) break
      this.reloaded.delete(oldest)
    }
    this.reloaded.add(origin)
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
    const outdated = peer.version === 0 || (this.connected && relayProtocol.capabilities.some((capability) =>
      !peer.capabilities.includes(capability as RelayCapability)))
    if (!outdated || !peer.origin || this.reloaded.has(peer.origin)) return
    this.rememberReloadedOrigin(peer.origin)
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
    method: Method,
    params: RelayParams[Method] = {} as RelayParams[Method],
    timeoutMs = relayProtocol.methods[method],
  ): Promise<T> {
    const peer = this.peer
    if (peer?.socket.readyState !== WebSocket.OPEN) {
      if (this.lastAuthError === 'CHROME_RELAY_AUTH_REQUIRED') {
        return Promise.reject(new ChromeRelayError('CHROME_RELAY_AUTH_REQUIRED', 'Aexus Bot Chrome extension pairing authentication failed', 401))
      }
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
      peer.socket.send(
        JSON.stringify({ id, method, params, ...(peer.version === relayProtocol.version ? { protocolVersion: peer.version } : {}) }),
        (error) => {
          if (!error) return
          clearTimeout(timer)
          this.pending.delete(id)
          reject(new ChromeRelayError('CHROME_RELAY_DISCONNECTED', 'Chrome extension disconnected while sending an operation'))
        },
      )
    })
  }

  createTab(url = 'about:blank'): Promise<{ tabId: number; windowId?: number }> { return this.rpc('createTab', { url }) }
  navigateTab(tabId: number, url: string, opts = {}): Promise<{ ok: boolean; url?: string }> {
    return this.rpc('navigateTab', { tabId, url, ...opts })
  }
  closeTab(tabId: number) { return this.rpc('closeTab', { tabId }).catch(() => undefined) }
  cleanupTabs() { return this.rpc('cleanupTabs').catch(() => undefined) }
  reloadExtension() { return this.rpc('reloadExtension').catch(() => ({ ok: false })) }
  setConfig(config: RelayParams['setConfig'] & { pairingToken?: string | null }) {
    return this.rpc<{ ok: boolean }>('setConfig', config as RelayParams['setConfig'])
  }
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
