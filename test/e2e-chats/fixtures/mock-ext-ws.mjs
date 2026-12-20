import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import nodePath from 'node:path'
import { pathToFileURL } from 'node:url'

export const BRAIN_PROVIDERS = [
  { id: 'gemini', name: 'Google Gemini', url: 'https://gemini.google.com/app', newChatUrl: 'https://gemini.google.com/app', models: ['gemini-2.5-flash', 'gemini-2.5-pro'], tools: ['deep_research', 'canvas', 'image', 'temp_chat'] },
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/', newChatUrl: 'https://chatgpt.com/', models: ['gpt-5', 'o3', 'gpt-4o'], tools: ['think', 'web_search', 'deep_research', 'image', 'canvas', 'temp_chat'] },
  { id: 'grok', name: 'Grok', url: 'https://grok.com/', newChatUrl: 'https://grok.com/', models: ['grok-3', 'grok-3-mini'], tools: ['think', 'web_search', 'deep_research', 'image', 'temp_chat'] },
  { id: 'deepseek', name: 'DeepSeek', url: 'https://chat.deepseek.com/', newChatUrl: 'https://chat.deepseek.com/', models: ['deepseek-chat', 'deepseek-r1'], tools: ['think', 'web_search'] },
  { id: 'doubao', name: 'Doubao', url: 'https://www.doubao.com/chat/', newChatUrl: 'https://www.doubao.com/chat/', models: ['doubao-1.5-pro', 'doubao-thinking'], tools: ['think', 'web_search', 'image'] },
  { id: 'qwen', name: 'Qwen', url: 'https://www.qianwen.com/', newChatUrl: 'https://www.qianwen.com/', models: ['qwen3-235b', 'qwen-max'], tools: ['think', 'web_search', 'image'] },
  { id: 'claude_code', name: 'Claude Code', url: 'http://127.0.0.1:8766/', newChatUrl: 'http://127.0.0.1:8766/', models: ['Claude Opus 5.5', 'GPT-6.1 Sol', 'Copilot 自动'], tools: ['docx', 'xlsx', 'pptx'] },
  { id: 'claude', name: 'Claude', url: 'https://claude.ai/new', newChatUrl: 'https://claude.ai/new', models: ['claude-sonnet-4', 'claude-opus-4'], tools: ['think', 'web_search'] },
  { id: 'kimi', name: 'Kimi', url: 'https://www.kimi.com/', newChatUrl: 'https://www.kimi.com/', models: ['kimi-k2', 'kimi-research'], tools: ['think', 'web_search', 'deep_research'] },
  { id: 'perplexity', name: 'Perplexity', url: 'https://www.perplexity.ai/', newChatUrl: 'https://www.perplexity.ai/', models: ['sonar-pro', 'sonar-reasoning'], tools: ['web_search', 'deep_research'] },
  { id: 'aistudio', name: 'Google AI Studio', url: 'https://aistudio.google.com/prompts/new_chat', newChatUrl: 'https://aistudio.google.com/prompts/new_chat', models: ['gemini-2.5-pro', 'gemini-2.5-flash'], tools: ['think', 'web_search'] },
  { id: 'fixture', name: 'Fixture AI', url: 'https://fixture.local/chat', newChatUrl: 'https://fixture.local/new', models: ['fixture-fast', 'fixture-pro'], tools: ['think', 'web_search', 'deep_research', 'image', 'canvas', 'temp_chat'] },
]

const PROVIDER_MAP = new Map(BRAIN_PROVIDERS.map((p) => [p.id, p]))

const TOOL_METADATA = {
  think: { id: 'think', name: '深度思考', icon: 'brain' },
  web_search: { id: 'web_search', name: '联网搜索', icon: 'globe' },
  deep_research: { id: 'deep_research', name: 'Deep Research', icon: 'doc.text.magnifyingglass', inMenu: true },
  image: { id: 'image', name: 'AI生图', icon: 'photo', inMenu: true },
  canvas: { id: 'canvas', name: 'Canvas', icon: 'rectangle.and.pencil.and.ellipsis', inMenu: true },
  temp_chat: { id: 'temp_chat', name: '临时对话', icon: 'eye.slash' },
  docx: { id: 'docx', name: 'Word 文档', icon: 'doc.text', inMenu: true },
  xlsx: { id: 'xlsx', name: 'Excel 工作簿', icon: 'tablecells', inMenu: true },
  pptx: { id: 'pptx', name: 'PPT 演示', icon: 'rectangle.on.rectangle', inMenu: true },
}

function normalizeUrlForCompare(urlStr = '') {
  return String(urlStr || '').split('?')[0].split('#')[0].replace(/\/+$/, '')
}

function inferProviderFromUrl(urlStr = '', adapterId = null, { fallback = 'gemini' } = {}) {
  const lower = String(urlStr || '').trim().toLowerCase()
  if (lower && lower !== 'about:blank') {
    for (const p of BRAIN_PROVIDERS) {
      for (const candidate of [p.url, p.newChatUrl].filter(Boolean)) {
        try {
          const host = new URL(candidate).hostname.replace(/^www\./, '')
          if (lower.includes(host)) return p.id
        } catch {}
      }
    }
    if (lower.includes('qwen.ai') || lower.includes('qianwen.com')) return 'qwen'
    for (const p of BRAIN_PROVIDERS) {
      if (lower.includes(p.id)) return p.id
    }
  }
  if (adapterId && PROVIDER_MAP.has(adapterId)) return adapterId
  return fallback
}

export class MockExtWsClient {
  constructor({
    port,
    host = '127.0.0.1',
    path = '/ext-ws',
    autoReconnect = true,
    reconnectDelayMs = 60,
    heartbeatIntervalMs = 15_000,
    authToken = null,
    tokenFile = null,
  } = {}) {
    this.port = port
    this.host = host
    this.path = path
    this.autoReconnect = autoReconnect
    this.reconnectDelayMs = reconnectDelayMs
    this.heartbeatIntervalMs = heartbeatIntervalMs
    this.authToken = typeof authToken === 'string' && authToken.trim() ? authToken.trim() : null
    this.tokenFile =
      typeof tokenFile === 'string' && tokenFile.trim()
        ? tokenFile.trim()
        : process.env.AEXUS_BOT_HOME
          ? nodePath.join(process.env.AEXUS_BOT_HOME, 'chats-web', 'ext-bridge-token.json')
          : null

    this.ws = null
    this.closed = false
    this.connected = false
    this.nextTabId = 100
    this.tabs = new Map()
    this.recordedRpcs = []
    this.providerAuth = new Map(BRAIN_PROVIDERS.map((p) => [p.id, 'ready']))
    this.chromeConversations = new Map(
      BRAIN_PROVIDERS.map((p) => [
        p.id,
        [
          {
            id: `${p.id}-hist-1`,
            title: `${p.name} Architecture Session`,
            url: `${p.url.replace(/\/$/, '')}/c/${p.id}-hist-1`,
            active: false,
            history: [
              { role: 'user', text: `Initial ${p.id} question` },
              { role: 'assistant', text: `Initial ${p.id} answer.` },
            ],
          },
          {
            id: `${p.id}-hist-2`,
            title: `${p.name} Follow-up Session`,
            url: `${p.url.replace(/\/$/, '')}/c/${p.id}-hist-2`,
            active: false,
            history: [
              { role: 'user', text: `Second ${p.id} question` },
              { role: 'assistant', text: `Second ${p.id} answer.` },
            ],
          },
        ],
      ]),
    )
    this.replyFactory = null
    this.providerFailures = new Map()
    this.streamHolders = new Map()
    this.pendingTimers = new Set()
    this.heartbeatTimer = null
    this.reconnectTimer = null
    this.connectWaiters = []
    this.disconnectCount = 0
    this.composerOptionsByProvider = new Map()
  }

  setComposerOptions(providerId, options) {
    this.composerOptionsByProvider.set(providerId, Array.isArray(options) ? structuredClone(options) : [])
  }

  get url() {
    return `ws://${this.host}:${this.port}${this.path}`
  }

  setProviderAuth(providerId, status) {
    this.providerAuth.set(providerId, status)
  }

  setProviderFailure(providerId, errorMsgOrNull) {
    if (!errorMsgOrNull) this.providerFailures.delete(providerId)
    else this.providerFailures.set(providerId, errorMsgOrNull)
  }

  setReplyFactory(fn) {
    this.replyFactory = fn
  }

  seedChromeConversations(providerId, list) {
    this.chromeConversations.set(providerId, structuredClone(list))
  }

  holdProviderStream(providerId) {
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    this.streamHolders.set(providerId, { gate, release })
    return () => {
      const entry = this.streamHolders.get(providerId)
      if (entry) {
        this.streamHolders.delete(providerId)
        entry.release()
      }
    }
  }

  getRecordedRpcs(filterFn = null) {
    return filterFn ? this.recordedRpcs.filter(filterFn) : [...this.recordedRpcs]
  }

  clearRecordedRpcs() {
    this.recordedRpcs.length = 0
  }

  async connect({ timeoutMs = 10_000 } = {}) {
    this.closed = false
    this._openSocket()
    if (this.connected) return
    await this.waitForConnection(timeoutMs)
  }

  waitForConnection(timeoutMs = 10_000) {
    if (this.connected) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.connectWaiters = this.connectWaiters.filter((w) => w.resolve !== resolve)
        reject(new Error(`MockExtWsClient failed to connect to ${this.url} within ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      this.connectWaiters.push({
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject,
      })
    })
  }

  _resolvePairingToken() {
    if (this.authToken) return this.authToken
    const candidate =
      this.tokenFile ||
      (process.env.AEXUS_BOT_HOME
        ? nodePath.join(process.env.AEXUS_BOT_HOME, 'chats-web', 'ext-bridge-token.json')
        : null)
    if (!candidate) return null
    try {
      if (!fs.existsSync(candidate)) return null
      const raw = fs.readFileSync(candidate, 'utf8').trim()
      if (!raw) return null
      try {
        const parsed = JSON.parse(raw)
        if (typeof parsed?.token === 'string' && parsed.token.trim()) {
          return parsed.token.trim()
        }
      } catch {
        if (!raw.includes('\n')) return raw
      }
    } catch {
      return null
    }
    return null
  }

  _openSocket() {
    if (this.closed || this.ws) return
    if (typeof WebSocket !== 'function') {
      throw new Error('Global WebSocket is required (Node >= 22)')
    }
    const ws = new WebSocket(this.url)
    this.ws = ws

    ws.addEventListener('open', () => {
      if (this.ws !== ws || this.closed) {
        try { ws.close() } catch {}
      }
    })

    ws.addEventListener('message', (event) => {
      let msg
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      } catch {
        return
      }
      if (msg?.type === 'challenge' && typeof msg.serverNonce === 'string') {
        if (this.ws !== ws || this.closed) return
        const clientNonce = crypto.randomBytes(16).toString('hex')
        const token = this._resolvePairingToken()
        const authProof = token
          ? crypto.createHmac('sha256', token).update(`client:${msg.serverNonce}:${clientNonce}`, 'utf8').digest('hex')
          : undefined
        this._sendJson({
          type: 'hello',
          client: 'brain-chrome-extension',
          version: '1.0.0',
          clientNonce,
          ...(authProof ? { authProof } : {}),
        })
        return
      }
      if (msg?.type === 'helloAck') {
        if (this.ws !== ws || this.closed) return
        this.connected = true
        this._startHeartbeat()
        const waiters = this.connectWaiters.splice(0)
        for (const w of waiters) w.resolve()
        return
      }
      this._handleRpc(msg).catch((err) => {
        if (msg && msg.id !== undefined) {
          this._sendJson({ id: msg.id, ok: false, error: err?.message || String(err) })
        }
      })
    })

    ws.addEventListener('close', (event) => {
      if (this.ws === ws) {
        this.ws = null
      }
      const wasConnected = this.connected
      if (wasConnected && !ws._disconnectCounted) {
        ws._disconnectCounted = true
        this.disconnectCount += 1
      }
      this.connected = false
      this._stopHeartbeat()
      if (!wasConnected && !this.closed && !this.autoReconnect && this.connectWaiters.length > 0) {
        const waiters = this.connectWaiters.splice(0)
        const err = new Error(`MockExtWsClient closed before helloAck (code=${event?.code ?? 'unknown'})`)
        for (const w of waiters) w.reject(err)
      }
      if (!this.closed && this.autoReconnect) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = setTimeout(() => this._openSocket(), this.reconnectDelayMs)
        this.reconnectTimer.unref?.()
      }
    })

    ws.addEventListener('error', () => {
      // close event handles reconnect
    })
  }

  _startHeartbeat() {
    this._stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (this.connected) {
        this._sendJson({ type: 'heartbeat', ts: Date.now() })
      }
    }, this.heartbeatIntervalMs)
    this.heartbeatTimer.unref?.()
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  _sendJson(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj))
    }
  }

  async disconnectTemporarily() {
    this.autoReconnect = false
    clearTimeout(this.reconnectTimer)
    this._stopHeartbeat()
    if (this.ws) {
      const ws = this.ws
      const wasConnected = this.connected
      this.ws = null
      this.connected = false
      if (wasConnected && !ws._disconnectCounted) {
        ws._disconnectCounted = true
        this.disconnectCount += 1
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 300)
        timer.unref?.()
        ws.addEventListener('close', () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
        try { ws.close() } catch {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }

  async reconnectNow({ timeoutMs = 10_000 } = {}) {
    this.autoReconnect = true
    this.closed = false
    this._openSocket()
    await this.waitForConnection(timeoutMs)
  }

  async close() {
    this.closed = true
    this.autoReconnect = false
    clearTimeout(this.reconnectTimer)
    this._stopHeartbeat()
    for (const timer of this.pendingTimers) clearTimeout(timer)
    this.pendingTimers.clear()
    for (const [, holder] of this.streamHolders) holder.release()
    this.streamHolders.clear()
    if (this.ws) {
      const ws = this.ws
      this.ws = null
      this.connected = false
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 400)
        timer.unref?.()
        ws.addEventListener('close', () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
        try { ws.close() } catch {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }

  async _handleRpc(msg) {
    if (!msg || msg.id === undefined || !msg.method) return
    const { id, method, params = {} } = msg
    this.recordedRpcs.push({
      ts: Date.now(),
      method,
      op: method === 'tabOp' ? params.op : null,
      tabId: params.tabId ?? null,
      providerId: params.adapter?.id ?? null,
      params: structuredClone(params),
    })

    let result
    switch (method) {
      case 'botPage': {
        if (!this.bots || this.bots.offline) throw Error('Fixture Bot directory is offline')
        const {provider,url,operation,args={}}=params
        const base=provider==='dots'?'https://chatgpt.com/dots/':'https://grok.com/bots/'
        const directory=this.bots.items.filter(i=>i.provider===provider).map(i=>({
          nativeId:i.nativeId||i.id,messagingId:i.messagingId||i.id,name:i.name,kind:i.kind,url:base+(i.nativeId||i.id),
        }))
        const item=directory.find(i=>i.url===url)
        this.bots.calls.push({method:operation,provider,args})
        if(operation==='directory'){result=directory;break}
        if(operation==='inspect'){result={route:new URL(url).pathname,hasComposer:true};break}
        if(!item)throw Error('Unknown fixture Bot conversation')
        const rows=this.bots.messagesByKey.get(item.nativeId)??[]
        if(operation==='surface')result={ready:true,canStop:false}
        else if(operation==='history')result=args.withStatus||args.live?{rows,generating:false}:rows
        else if(operation==='composerOptions')result=[]
        else if(operation==='send'){
          const sent={id:crypto.randomUUID(),role:'user',text:args.text,createdAt:Date.now(),files:[]}
          rows.push(sent,{id:crypto.randomUUID(),role:'assistant',text:'Reply to '+args.text,createdAt:Date.now()+1,files:[]})
          this.bots.messagesByKey.set(item.nativeId,rows);result={id:sent.id,accepted:true}
        } else throw Error('Unsupported fixture Bot operation '+operation)
        break
      }
      case 'ping':
        result = { ok: true, ts: Date.now() }
        break
      case 'createTab': {
        const tabId = ++this.nextTabId
        const providerId = inferProviderFromUrl(params.url, null, { fallback: null })
        const def = providerId ? PROVIDER_MAP.get(providerId) : null
        this.tabs.set(tabId, {
          tabId,
          windowId: 1,
          providerId: def ? def.id : null,
          url: params.url || def?.url || 'about:blank',
          currentModel: def ? def.models[0] : null,
          surfaceMode: def && (def.id === 'gemini' || def.id === 'grok') ? 'chat' : undefined,
          activeTools: new Set(),
          responses: [],
          history: [],
          activeRun: null,
          turnSeq: 0,
        })
        result = { tabId, windowId: 1 }
        break
      }
      case 'navigateTab': {
        const tab = this.tabs.get(params.tabId)
        if (!tab) throw new Error(`Unknown tabId ${params.tabId}`)
        tab.url = params.url || tab.url
        const inferredFromUrl = inferProviderFromUrl(tab.url, null, { fallback: null })
        const prevProviderId = tab.providerId
        if (inferredFromUrl) {
          tab.providerId = inferredFromUrl
        } else if (!tab.providerId) {
          tab.providerId = 'gemini'
        }
        const def = PROVIDER_MAP.get(tab.providerId) || PROVIDER_MAP.get('gemini')
        if (tab.providerId !== prevProviderId) {
          tab.surfaceMode = def.id === 'gemini' || def.id === 'grok' ? 'chat' : undefined
        }
        if (tab.providerId !== prevProviderId || !tab.currentModel || !def.models.includes(tab.currentModel)) {
          tab.currentModel = def.models[0]
          tab.activeTools.clear()
        }
        const convs = this.chromeConversations.get(tab.providerId) || []
        const targetNorm = normalizeUrlForCompare(tab.url)
        const matched = convs.find((c) => c.url === tab.url || normalizeUrlForCompare(c.url) === targetNorm)
        if (matched && Array.isArray(matched.history)) {
          tab.history = structuredClone(matched.history)
          tab.responses = matched.history.filter((m) => m.role === 'assistant').map((m) => m.text)
          tab.activeRun = null
        } else if (
          targetNorm === normalizeUrlForCompare(def.url) ||
          (def.newChatUrl && targetNorm === normalizeUrlForCompare(def.newChatUrl))
        ) {
          tab.history = []
          tab.responses = []
          tab.activeRun = null
        }
        result = { ok: true, url: tab.url }
        break
      }
      case 'closeTab': {
        this.tabs.delete(params.tabId)
        result = { ok: true }
        break
      }
      case 'cleanupTabs': {
        this.tabs.clear()
        result = { ok: true }
        break
      }
      case 'reloadExtension': {
        result = { reloading: true }
        break
      }
      case 'setConfig': {
        result = { ok: true }
        break
      }
      case 'getCookies': {
        result = { cookies: [], count: 0 }
        break
      }
      case 'openBotPage': {
        result = { opened: true }
        break
      }
      case 'tabOp': {
        try {
          const data = await this._handleTabOp(params.tabId, params.op, params.params || {})
          result = { ok: true, data }
        } catch (err) {
          result = { ok: false, error: err?.message || String(err) }
        }
        break
      }
      default:
        throw new Error(`Unsupported mock RPC method: ${method}`)
    }

    this._sendJson({ id, ok: true, result })
  }

  _getTab(tabId, adapter) {
    let tab = this.tabs.get(tabId)
    if (!tab) {
      const providerId = inferProviderFromUrl(adapter?.url || '', adapter?.id, { fallback: 'gemini' })
      const def = PROVIDER_MAP.get(providerId) || PROVIDER_MAP.get('gemini')
      tab = {
        tabId,
        windowId: 1,
        providerId: def.id,
        url: adapter?.url || def.url,
        currentModel: def.models[0],
        surfaceMode: def.id === 'gemini' || def.id === 'grok' ? 'chat' : undefined,
        activeTools: new Set(),
        responses: [],
        history: [],
        activeRun: null,
        turnSeq: 0,
      }
      this.tabs.set(tabId, tab)
    } else if (adapter?.id && PROVIDER_MAP.has(adapter.id) && tab.providerId !== adapter.id) {
      const def = PROVIDER_MAP.get(adapter.id)
      tab.providerId = def.id
      tab.surfaceMode = def.id === 'gemini' || def.id === 'grok' ? 'chat' : undefined
      if (!tab.currentModel || !def.models.includes(tab.currentModel)) {
        tab.currentModel = def.models[0]
      }
    } else if (!tab.providerId) {
      const providerId = inferProviderFromUrl(tab.url, adapter?.id, { fallback: 'gemini' })
      const def = PROVIDER_MAP.get(providerId) || PROVIDER_MAP.get('gemini')
      tab.providerId = def.id
      tab.surfaceMode = def.id === 'gemini' || def.id === 'grok' ? 'chat' : undefined
      if (!tab.currentModel) tab.currentModel = def.models[0]
    }
    return tab
  }

  async _handleTabOp(tabId, op, params) {
    const adapter = params.adapter
    const tab = this._getTab(tabId, adapter)
    const def = PROVIDER_MAP.get(tab.providerId) || PROVIDER_MAP.get('gemini')
    const auth = this.providerAuth.get(tab.providerId) || 'ready'

    switch (op) {
      case 'composerStatus':
        return { hasWarmTab: true, hasComposer: auth === 'ready', hasDraft: false }
      case 'composerOptions': {
        const all = this.composerOptionsByProvider.get(tab.providerId) || []
        const trigger = params.trigger || '@'
        const query = String(params.query || '').trim().toLowerCase()
        return all.filter((item) => {
          if (item.trigger !== trigger) return false
          if (!query) return true
          return (
            String(item.label || '').toLowerCase().includes(query) ||
            String(item.description || '').toLowerCase().includes(query)
          )
        })
      }
      case 'inspectPage': {
        if (auth === 'error') {
          throw new Error(`Simulated page inspection error for ${tab.providerId}`)
        }
        if (auth === 'challenge_blocked') {
          return {
            url: tab.url,
            title: `${def.name} - Just a moment`,
            bodyText: 'Verify you are human',
            hasTurnstile: true,
            hasInput: false,
            matchedInput: null,
            hasLoginPrompt: false,
            matchedLogin: null,
            hasLoggedInMarker: false,
            hasLocalStorageAuth: false,
            readyState: 'complete',
          }
        }
        if (auth === 'unauthenticated') {
          return {
            url: `${def.url}#login`,
            title: `Sign in - ${def.name}`,
            bodyText: 'Sign in to continue',
            hasTurnstile: false,
            hasInput: false,
            matchedInput: null,
            hasLoginPrompt: true,
            matchedLogin: 'button:sign-in',
            hasLoggedInMarker: false,
            hasLocalStorageAuth: false,
            readyState: 'complete',
          }
        }
        return {
          url: tab.url,
          title: def.name,
          bodyText: '',
          singleSubmit: true,
          ...(tab.surfaceMode ? { surfaceMode: tab.surfaceMode } : {}),
          hasTurnstile: false,
          hasInput: true,
          matchedInput: 'div[contenteditable="true"]',
          hasLoginPrompt: false,
          matchedLogin: null,
          hasLoggedInMarker: true,
          hasLocalStorageAuth: true,
          readyState: 'complete',
        }
      }

      case 'extractMeta': {
        const currentAuth = this.providerAuth.get(tab.providerId) || 'ready'
        if (currentAuth !== 'ready') {
          return {
            currentModel: null,
            tools: [],
            conversations: [],
            supportsUpload: false,
            supportsTempChat: false,
            currentUrl: tab.url,
          }
        }
        const tools = def.tools.map((toolId) => {
          const meta = TOOL_METADATA[toolId] || { id: toolId, name: toolId, icon: 'wrench' }
          return { ...meta, active: tab.activeTools.has(toolId) }
        })
        const conversations = (this.chromeConversations.get(tab.providerId) || []).map((c) => ({
          id: c.id,
          title: c.title,
          url: c.url,
          active: c.url === tab.url,
        }))
        return {
          currentModel: tab.currentModel,
          tools,
          conversations,
          supportsUpload: true,
          supportsTempChat: def.tools.includes('temp_chat'),
          currentUrl: tab.url,
        }
      }

      case 'readModels': {
        return def.models.map((m, idx) => ({
          id: m,
          name: m,
          description: `${def.name} model ${m}`,
          selected: m === tab.currentModel || (idx === 0 && !def.models.includes(tab.currentModel)),
          disabled: false,
        }))
      }

      case 'switchModel': {
        const requested = String(params.modelName || '')
        const matched = def.models.find((m) => m.toLowerCase() === requested.toLowerCase() || m.toLowerCase().includes(requested.toLowerCase()))
        if (!matched) {
          throw new Error(`Unknown model "${requested}" for provider ${tab.providerId}`)
        }
        tab.currentModel = matched
        const tools = def.tools.map((toolId) => ({
          ...(TOOL_METADATA[toolId] || { id: toolId, name: toolId, icon: 'wrench' }),
          active: tab.activeTools.has(toolId),
        }))
        return { ok: true, currentModel: tab.currentModel, matched: true, tools }
      }

      case 'switchEffort': {
        const requested = String(params.effortName || '').trim()
        tab.currentEffort = requested
        return { ok: true, currentEffort: requested }
      }

      case 'toggleTool': {
        const needle = String(params.toolIdOrName || '').toLowerCase()
        if ((tab.providerId === 'gemini' && needle === 'task') || (tab.providerId === 'grok' && needle === 'builder')) {
          tab.surfaceMode = params.enabled === false ? 'chat' : needle
          return { ok: true, surfaceMode: tab.surfaceMode }
        }
        const resolved = def.tools.find((id) => {
          const meta = TOOL_METADATA[id]
          return id.toLowerCase() === needle || meta?.name?.toLowerCase() === needle
        })
        if (!resolved) {
          throw new Error(`Unsupported tool "${params.toolIdOrName}" for provider ${tab.providerId}`)
        }
        if (typeof params.enabled === 'boolean') {
          if (params.enabled) tab.activeTools.add(resolved)
          else tab.activeTools.delete(resolved)
        } else if (tab.activeTools.has(resolved)) {
          tab.activeTools.delete(resolved)
        } else {
          tab.activeTools.add(resolved)
        }
        const tools = def.tools.map((toolId) => ({
          ...(TOOL_METADATA[toolId] || { id: toolId, name: toolId, icon: 'wrench' }),
          active: tab.activeTools.has(toolId),
        }))
        return { ok: true, tool: resolved, tools, currentModel: tab.currentModel }
      }

      case 'clickConversation': {
        const convs = this.chromeConversations.get(tab.providerId) || []
        const found = convs.find((c) => c.title === params.title || c.id === params.title || c.url === params.url)
        if (!found) return { clicked: false }
        tab.url = found.url
        tab.history = structuredClone(found.history || [])
        tab.responses = tab.history.filter((m) => m.role === 'assistant').map((m) => m.text)
        return { clicked: true }
      }

      case 'extractHistory': {
        const convs = this.chromeConversations.get(tab.providerId) || []
        const found = convs.find((c) => c.url === tab.url)
        if (tab.turnSeq === 0 && found && Array.isArray(found.history)) {
          return structuredClone(found.history)
        }
        return structuredClone(tab.history)
      }

      case 'injectAndSubmitNative':
      case 'injectAndSubmit': {
        if (auth !== 'ready') {
          throw new Error(`Provider ${tab.providerId} is ${auth}`)
        }
        const failErr = this.providerFailures.get(tab.providerId)
        if (failErr) {
          throw new Error(typeof failErr === 'string' ? failErr : `Simulated failure for ${tab.providerId}`)
        }
        const prompt = String(params.prompt ?? '')
        const files = Array.isArray(params.files) ? params.files : []
        tab.turnSeq += 1
        // Ensure unique per-tab sessionUrl on first turn only when still on base/newChat/about:blank URL;
        // preserve established conversation URLs (e.g. imported Chrome sessions like https://claude.ai/chat/3turn).
        const currentNorm = normalizeUrlForCompare(tab.url)
        const isBaseOrBlank =
          !currentNorm ||
          currentNorm === 'about:blank' ||
          currentNorm === normalizeUrlForCompare(def.url) ||
          (def.newChatUrl && currentNorm === normalizeUrlForCompare(def.newChatUrl))
        if (isBaseOrBlank) {
          const base = def.url.replace(/\/$/, '')
          tab.url = `${base}/c/tab-${tab.tabId}-${crypto.randomUUID().slice(0, 8)}`
        }
        tab.history.push({ role: 'user', text: prompt })

        const selections = Array.isArray(params.selections) ? params.selections : []
        const customReply = this.replyFactory
          ? await this.replyFactory({
              tabId: tab.tabId,
              providerId: tab.providerId,
              url: tab.url,
              prompt,
              files,
              selections,
              model: tab.currentModel,
              tools: [...tab.activeTools],
              turnSeq: tab.turnSeq,
            })
          : null

        const fileSummary = files.length
          ? ` [files: ${files.map((f) => `${f.name}(${f.mimeType || 'unknown'},${f.base64 ? Buffer.from(f.base64, 'base64').length : 0}B)`).join(', ')}]`
          : ''
        const toolSummary = tab.activeTools.size ? ` [tools: ${[...tab.activeTools].join(',')}]` : ''
        const finalText =
          typeof customReply === 'string'
            ? customReply
            : customReply?.text ??
              `[${tab.providerId}:${tab.currentModel}:tab-${tab.tabId}] Reply #${tab.turnSeq}${toolSummary}${fileSummary}: ${prompt.slice(0, 80)}.`
        const chunks = Array.isArray(customReply?.chunks)
          ? customReply.chunks
          : [finalText.slice(0, Math.max(8, Math.floor(finalText.length / 2))), finalText]

        const index = tab.responses.length
        tab.responses.push(chunks[0] || '')
        tab.activeRun = {
          index,
          chunks,
          chunkIdx: 0,
          finalText,
          done: false,
          error: customReply?.error || null,
          polls: 0,
        }
        return {
          ok: true,
          accepted: true,
          remainingTextLen: 0,
          ...(selections.length ? { nativeSelections: selections.map((s) => s.label).filter(Boolean) } : {}),
        }
      }

      case 'waitForResponse': {
        const snap = await this._handleTabOp(tabId, 'responseSnapshot', params)
        const revision = `tab-${tab.tabId}:${tab.turnSeq}:${tab.activeRun?.polls ?? 0}:${(snap?.lastText || '').length}:${snap?.isGenerating ? 1 : 0}`
        if (params.after && params.after === revision) {
          const delayMs = Math.min(120, Math.max(25, Number(params.waitMs) || 80))
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              this.pendingTimers.delete(timer)
              resolve()
            }, delayMs)
            timer.unref?.()
            this.pendingTimers.add(timer)
          })
        }
        return { revision, snapshot: snap }
      }
      case 'stopGenerating': {
        if (tab.activeRun && !tab.activeRun.done) {
          tab.activeRun.done = true
        }
        return { stopped: true }
      }
      case 'responseSnapshot': {
        const run = tab.activeRun
        if (run && !run.done) {
          const holder = this.streamHolders.get(tab.providerId)
          if (holder) {
            return {
              count: tab.responses.length,
              matchedSelector: '.markdown',
              lastText: tab.responses[run.index] || '',
              isGenerating: true,
              livePhase: 'streaming',
              url: tab.url,
            }
          }
          run.polls += 1
          if (run.error) {
            run.done = true
            throw new Error(run.error)
          }
          if (run.chunkIdx < run.chunks.length - 1) {
            run.chunkIdx += 1
            tab.responses[run.index] = run.chunks[run.chunkIdx]
            const isLast = run.chunkIdx >= run.chunks.length - 1
            if (isLast) {
              // Emit one poll with isGenerating: true at final chunk before flipping false
              return {
                count: tab.responses.length,
                matchedSelector: '.markdown',
                lastText: tab.responses[run.index],
                isGenerating: true,
                livePhase: 'streaming',
                url: tab.url,
              }
            }
            return {
              count: tab.responses.length,
              matchedSelector: '.markdown',
              lastText: tab.responses[run.index],
              isGenerating: true,
              livePhase: 'streaming',
              url: tab.url,
            }
          }
          tab.responses[run.index] = run.finalText
          tab.history.push({ role: 'assistant', text: run.finalText })
          if (tab.providerId === 'grok') {
            const conversations = this.chromeConversations.get('grok');
            const known = conversations.find(item => item.url === tab.url);
            const history = structuredClone(tab.history);
            if (known) known.history = history;
            else conversations.unshift({id: tab.url, title: 'Grok conversation', url: tab.url, history});
          }
          run.done = true
          return {
            count: tab.responses.length,
            matchedSelector: '.markdown',
            lastText: run.finalText,
            isGenerating: false,
            livePhase: 'idle',
            url: tab.url,
          }
        }
        return {
          count: tab.responses.length,
          matchedSelector: tab.responses.length > 0 ? '.markdown' : null,
          lastText: tab.responses[tab.responses.length - 1] || '',
          isGenerating: false,
          livePhase: 'idle',
          url: tab.url,
        }
      }

      case 'getUrl': {
        return tab.url
      }

      case 'debugTab': {
        return {
          url: tab.url,
          title: def.name,
          input: { found: true },
          sendButton: { found: true },
          snap: { count: tab.responses.length, isGenerating: Boolean(tab.activeRun && !tab.activeRun.done) },
          fileInputs: 1,
          extraInspect: {},
          visibleButtons: [],
          bodyTail: '',
        }
      }

      default:
        throw new Error(`Unsupported mock tabOp: ${op}`)
    }
  }
}

async function runSelfTest() {
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  function encodeFrame(payload, opcode = 0x1) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
    const len = data.length
    let header
    if (len < 126) {
      header = Buffer.alloc(2)
      header[0] = 0x80 | opcode
      header[1] = len
    } else {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    }
    return Buffer.concat([header, data])
  }

  let activeSocket = null
  let buf = Buffer.alloc(0)
  let nextId = 1
  const pending = new Map()
  const receivedControl = []
  const selfTestToken = crypto.randomBytes(32).toString('hex')

  const srv = http.createServer()
  srv.on('upgrade', (req, socket) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    assert.equal(u.pathname, '/ext-ws')
    const key = req.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write(
      ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '\r\n'].join('\r\n'),
    )
    activeSocket = socket
    buf = Buffer.alloc(0)
    const serverNonce = crypto.randomBytes(32).toString('hex')
    socket.write(encodeFrame(JSON.stringify({ type: 'challenge', serverNonce, protocolVersion: 1 })))
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const b0 = buf[0]
        const b1 = buf[1]
        const opcode = b0 & 0x0f
        const masked = Boolean(b1 & 0x80)
        let len = b1 & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          offset = 4
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < offset + maskLen + len) return
        const maskKey = masked ? buf.subarray(offset, offset + 4) : null
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
        buf = buf.subarray(offset + maskLen + len)
        if (masked && maskKey) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3]
        }
        if (opcode === 0x8) {
          socket.end()
          return
        }
        if (opcode === 0x1) {
          const msg = JSON.parse(payload.toString('utf8'))
          if (msg.type === 'hello') {
            const expectedProof = crypto
              .createHmac('sha256', selfTestToken)
              .update(`client:${serverNonce}:${msg.clientNonce}`, 'utf8')
              .digest('hex')
            assert.equal(msg.authProof, expectedProof, 'MockExtWsClient must compute valid HMAC authProof')
            const serverProof = crypto
              .createHmac('sha256', selfTestToken)
              .update(`server:${msg.clientNonce}:${serverNonce}`, 'utf8')
              .digest('hex')
            socket.write(encodeFrame(JSON.stringify({ type: 'helloAck', protocolVersion: 1, serverNonce, serverProof })))
          }
          if (msg.type) receivedControl.push(msg)
          else if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)
            pending.delete(msg.id)
            p.resolve(msg)
          }
        }
      }
    })
  })

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      activeSocket.write(encodeFrame(JSON.stringify({ id, method, params })))
    })

  const client = new MockExtWsClient({ port, heartbeatIntervalMs: 80, authToken: selfTestToken })
  try {
    await client.connect()
    await new Promise((r) => setTimeout(r, 120))
    assert.ok(receivedControl.some((m) => m.type === 'hello'))
    assert.ok(receivedControl.some((m) => m.type === 'heartbeat'))

    const pingRes = await rpc('ping', {})
    assert.equal(pingRes.ok, true)
    assert.equal(pingRes.result.ok, true)

    const t1 = await rpc('createTab', { url: 'https://gemini.google.com/app' })
    const t2 = await rpc('createTab', { url: 'https://gemini.google.com/app' })
    assert.notEqual(t1.result.tabId, t2.result.tabId)

    await rpc('navigateTab', { tabId: t1.result.tabId, url: 'https://gemini.google.com/app' })

    const inspectReady = await rpc('tabOp', { tabId: t1.result.tabId, op: 'inspectPage', params: { adapter: { id: 'gemini' } } })
    assert.equal(inspectReady.result.ok, true)
    assert.equal(inspectReady.result.data.hasInput, true)

    client.setProviderAuth('gemini', 'challenge_blocked')
    const inspectBlocked = await rpc('tabOp', { tabId: t1.result.tabId, op: 'inspectPage', params: { adapter: { id: 'gemini' } } })
    assert.equal(inspectBlocked.result.data.hasTurnstile, true)
    client.setProviderAuth('gemini', 'ready')

    const meta = await rpc('tabOp', { tabId: t1.result.tabId, op: 'extractMeta', params: { adapter: { id: 'gemini' } } })
    assert.equal(meta.result.ok, true)
    assert.ok(meta.result.data.conversations.length >= 2)
    assert.ok(meta.result.data.tools.length > 0)

    client.setProviderAuth('gemini', 'unauthenticated')
    const unauthMeta = await rpc('tabOp', { tabId: t1.result.tabId, op: 'extractMeta', params: { adapter: { id: 'gemini' } } })
    assert.equal(unauthMeta.result.ok, true)
    assert.deepEqual(unauthMeta.result.data.conversations, [])
    assert.deepEqual(unauthMeta.result.data.tools, [])
    client.setProviderAuth('gemini', 'ready')
    const restoredMeta = await rpc('tabOp', { tabId: t1.result.tabId, op: 'extractMeta', params: { adapter: { id: 'gemini' } } })
    assert.ok(restoredMeta.result.data.conversations.length >= 2)
    assert.ok(restoredMeta.result.data.tools.length > 0)

    const models = await rpc('tabOp', { tabId: t1.result.tabId, op: 'readModels', params: { adapter: { id: 'gemini' } } })
    assert.ok(models.result.data.some((m) => m.id === 'gemini-2.5-pro'))

    const sw = await rpc('tabOp', { tabId: t1.result.tabId, op: 'switchModel', params: { adapter: { id: 'gemini' }, modelName: 'gemini-2.5-pro' } })
    assert.equal(sw.result.data.currentModel, 'gemini-2.5-pro')

    const tool = await rpc('tabOp', { tabId: t1.result.tabId, op: 'toggleTool', params: { adapter: { id: 'gemini' }, toolIdOrName: 'deep_research' } })
    assert.equal(tool.result.data.tools.find((t) => t.id === 'deep_research').active, true)

    const clickConv = await rpc('tabOp', { tabId: t2.result.tabId, op: 'clickConversation', params: { adapter: { id: 'gemini' }, title: meta.result.data.conversations[0].title } })
    assert.equal(clickConv.result.data.clicked, true)
    const hist = await rpc('tabOp', { tabId: t2.result.tabId, op: 'extractHistory', params: { adapter: { id: 'gemini' } } })
    assert.equal(hist.result.data.length, 2)

    const inject = await rpc('tabOp', {
      tabId: t1.result.tabId,
      op: 'injectAndSubmit',
      params: {
        adapter: { id: 'gemini' },
        prompt: 'Hello isolation',
        files: [{ name: 'arch.md', mimeType: 'text/markdown', base64: Buffer.from('# Arch').toString('base64') }],
      },
    })
    assert.equal(inject.result.data.remainingTextLen, 0)

    const snap1 = await rpc('tabOp', { tabId: t1.result.tabId, op: 'responseSnapshot', params: { adapter: { id: 'gemini' } } })
    assert.equal(snap1.result.data.isGenerating, true)
    const snap2 = await rpc('tabOp', { tabId: t1.result.tabId, op: 'responseSnapshot', params: { adapter: { id: 'gemini' } } })
    assert.equal(snap2.result.data.isGenerating, false)
    assert.ok(snap2.result.data.lastText.includes('arch.md(text/markdown,6B)'))

    const url1 = await rpc('tabOp', { tabId: t1.result.tabId, op: 'getUrl', params: {} })
    const url2 = await rpc('tabOp', { tabId: t2.result.tabId, op: 'getUrl', params: {} })
    assert.notEqual(url1.result.data, url2.result.data)

    const dbg = await rpc('tabOp', { tabId: t1.result.tabId, op: 'debugTab', params: { adapter: { id: 'gemini' } } })
    assert.equal(dbg.result.data.input.found, true)

    // Fix 1 & 2 verification: createTab('about:blank') -> navigateTab('https://chatgpt.com/') -> extractMeta
    const tBlank = await rpc('createTab', { url: 'about:blank' })
    await rpc('navigateTab', { tabId: tBlank.result.tabId, url: 'https://chatgpt.com/' })
    const gptMeta = await rpc('tabOp', { tabId: tBlank.result.tabId, op: 'extractMeta', params: {} })
    assert.equal(gptMeta.result.data.currentModel, 'gpt-5')
    assert.ok(gptMeta.result.data.tools.some((t) => t.id === 'think'))

    // Fix 2b verification: navigateTab Chrome history hydration after createTab('about:blank')
    const tHist = await rpc('createTab', { url: 'about:blank' })
    await rpc('navigateTab', { tabId: tHist.result.tabId, url: 'https://claude.ai/new/c/claude-hist-1' })
    const claudeHist = await rpc('tabOp', { tabId: tHist.result.tabId, op: 'extractHistory', params: {} })
    assert.equal(claudeHist.result.data.length, 2)

    // Fix 3 verification: imported sessionUrl preserved on injectAndSubmit
    await rpc('navigateTab', { tabId: tHist.result.tabId, url: 'https://claude.ai/chat/3turn' })
    await rpc('tabOp', {
      tabId: tHist.result.tabId,
      op: 'injectAndSubmit',
      params: { adapter: { id: 'claude' }, prompt: 'Follow-up on imported URL', files: [] },
    })
    const importedUrl = await rpc('tabOp', { tabId: tHist.result.tabId, op: 'getUrl', params: {} })
    assert.equal(importedUrl.result.data, 'https://claude.ai/chat/3turn')

    // Fix 4 verification: newChatUrl state reset clears history & responses
    await rpc('tabOp', { tabId: t1.result.tabId, op: 'responseSnapshot', params: { adapter: { id: 'gemini' } } })
    await rpc('navigateTab', { tabId: t1.result.tabId, url: 'https://gemini.google.com/app' })
    const resetHist = await rpc('tabOp', { tabId: t1.result.tabId, op: 'extractHistory', params: { adapter: { id: 'gemini' } } })
    assert.equal(resetHist.result.data.length, 0)
    const resetSnap = await rpc('tabOp', { tabId: t1.result.tabId, op: 'responseSnapshot', params: { adapter: { id: 'gemini' } } })
    assert.equal(resetSnap.result.data.count, 0)

    // Fix 5 verification: disconnectTemporarily increments disconnectCount >= 1
    assert.equal(client.disconnectCount, 0)
    await client.disconnectTemporarily()
    assert.ok(client.disconnectCount >= 1, `Expected disconnectCount >= 1, got ${client.disconnectCount}`)
    await client.reconnectNow()
    assert.equal(client.connected, true)

    await rpc('closeTab', { tabId: t2.result.tabId })
    await rpc('cleanupTabs', {})
    await rpc('reloadExtension', {})
    console.log('PASS mock-ext-ws self-test: hello, heartbeat, 7 RPCs, 11 tabOps, double-envelope, auth/challenge, streaming, per-tab isolation, newChatUrl reset, about:blank->navigateTab inference, sessionUrl preservation, disconnectCount')
  } finally {
    await client.close()
    activeSocket?.destroy()
    srv.closeAllConnections()
    await new Promise((resolve) => srv.close(resolve))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--self-test')) {
  await runSelfTest()
}
