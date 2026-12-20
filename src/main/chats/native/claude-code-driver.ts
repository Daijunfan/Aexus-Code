import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  ChatChromeConversation,
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatConnectorItem,
  ChatProtocolMetrics,
  ChatProviderModelOption,
  ChatReplyDocument,
} from '../../../shared/chats'
import { resolveStagedAttachment } from '../attachments'
import { getChatsConfig } from '../config'
import {
  isUsingIsolatedTestHome,
  type NativeAuthStatus,
  type NativeWebHost,
} from '../../bot-bridge/native-host'
import { beginVendorSendSlot } from '../../bot-bridge/provider-send'
import {
  createMetricsTracker,
  type NativeConversationHistory,
  type NativeMetaAndModels,
  type NativeProtocolDiagnostics,
  type NativeProviderDriver,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import { buildStaticToolList } from './webview-helper'
import {
  CLAUDE_CODE_TOOLS,
  buildChatUrl,
  extractChatIdFromUrl,
  getPortalOrigin,
  parsePortalConversationMessages,
  resolveClaudeCodeOutputFormat,
  toReplyDocument,
  type PortalChatDetail,
  type PortalChatRecord,
  type PortalFileRecord,
  type PortalModel,
  type PortalPool,
  type PortalStatusResponse,
} from './claude-code-protocol'

function isPortalAllowed(): boolean {
  if (process.env.AEXUS_BOT_CLAUDE_CODE_URL?.trim()) return true
  if (process.env.AEXUS_BOT_DISABLE_LOCAL_APP_CREDS === '1') return false
  return !isUsingIsolatedTestHome()
}

/**
 * Direct HTTP + NDJSON native protocol driver for the local Copilot / Claude portal (`http://127.0.0.1:8766`).
 */
export class ClaudeCodeNativeDriver implements NativeProviderDriver {
  readonly providerId = 'claude_code' as const
  private lastMetrics: ChatProtocolMetrics | undefined
  private lastUpdatedAt: string | undefined
  private activeStreams = 0
  private readonly activeStops = new Map<string, () => Promise<void>>()
  private readonly activeGenerationByKey = new Map<string, { chatId: string; generationId: number }>()
  private readonly chatMetaCache = new Map<string, { pool?: string; model?: string }>()
  private cachedModels: PortalModel[] = []
  private cachedPools: PortalPool[] = []
  private statusCachedAt = 0

  private async fetchPortalJson<T>(
    endpoint: string,
    init?: RequestInit & { timeoutMs?: number },
  ): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
    const origin = getPortalOrigin()
    const controller = new AbortController()
    const timeoutMs = init?.timeoutMs ?? 12_000
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const externalSignal = init?.signal
    const onExternalAbort = () => controller.abort()
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    try {
      const res = await fetch(`${origin}${endpoint}`, {
        ...init,
        signal: controller.signal,
      })
      const text = await res.text()
      let data: T | null = null
      try {
        data = text ? (JSON.parse(text) as T) : null
      } catch {
        data = null
      }
      if (!res.ok) {
        const detail =
          (data && typeof data === 'object' && 'detail' in data && typeof (data as any).detail === 'string'
            ? (data as any).detail
            : text.slice(0, 240)) || `HTTP ${res.status}`
        return { ok: false, status: res.status, data, error: detail }
      }
      return { ok: true, status: res.status, data }
    } catch (err) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }

  private async refreshPortalStatus(force = false): Promise<PortalStatusResponse | null> {
    if (!isPortalAllowed()) return null
    if (!force && this.statusCachedAt > 0 && Date.now() - this.statusCachedAt < 15_000 && this.cachedPools.length > 0) {
      return { pools: this.cachedPools, models: this.cachedModels }
    }
    const res = await this.fetchPortalJson<PortalStatusResponse>('/api/status', { timeoutMs: 3000 })
    if (!res.ok || !res.data) return null
    if (Array.isArray(res.data.models)) this.cachedModels = res.data.models
    if (Array.isArray(res.data.pools)) this.cachedPools = res.data.pools
    this.statusCachedAt = Date.now()
    return res.data
  }

  private resolvePoolId(requestedAccountId?: string, existingPool?: string): string {
    const pools = this.cachedPools
    const requested = (requestedAccountId || '').trim().toLowerCase()
    if (requested) {
      const byExact = pools.find(
        (p) =>
          p.id.toLowerCase() === requested ||
          (p.label || '').toLowerCase() === requested ||
          (p.email || '').toLowerCase() === requested,
      )
      if (byExact) return byExact.id
      if (requested === 'abc' || requested === 'bac') return requested
    }
    if (existingPool && (existingPool === 'abc' || existingPool === 'bac')) {
      const matched = pools.find((p) => p.id === existingPool && p.connected)
      if (matched) return matched.id
    }
    const connected = pools.find((p) => p.connected)
    return connected?.id || existingPool || 'abc'
  }

  private resolveModelId(requestedModel?: string, existingModel?: string): string {
    const models = this.cachedModels
    const req = (requestedModel || '').trim().toLowerCase()
    if (req) {
      const exact = models.find((m) => m.id.toLowerCase() === req || m.name.toLowerCase() === req)
      if (exact) return exact.id
      const partial = models.find(
        (m) => m.name.toLowerCase().includes(req) || req.includes(m.name.toLowerCase()),
      )
      if (partial) return partial.id
    }
    if (existingModel && models.some((m) => m.id === existingModel)) return existingModel
    const available = models.find((m) => m.available !== false)
    return available?.id || existingModel || 'opus'
  }

  async checkAuth(_host: NativeWebHost): Promise<NativeAuthStatus> {
    const origin = getPortalOrigin()
    const checkedAt = new Date().toISOString()
    if (!isPortalAllowed()) {
      return {
        providerId: 'claude_code',
        authenticated: false,
        state: 'login_required',
        url: `${origin}/`,
        checkedAt,
        detail: '隔离测试模式下未连接本地 Claude 工作台',
      }
    }
    const status = await this.refreshPortalStatus()
    if (!status) {
      return {
        providerId: 'claude_code',
        authenticated: false,
        state: 'login_required',
        url: `${origin}/`,
        checkedAt,
        detail: '本地 Claude 工作台 (127.0.0.1:8766) 未启动',
      }
    }
    const connected = (status.pools ?? []).filter((p) => p.connected)
    if (connected.length > 0) {
      const labels = connected.map((p) => p.label || p.id).join(', ')
      return {
        providerId: 'claude_code',
        authenticated: true,
        state: 'ready',
        accountLabel: labels,
        url: `${origin}/`,
        checkedAt,
        detail: `本地 Claude 工作台已连接 (${labels})`,
      }
    }
    return {
      providerId: 'claude_code',
      authenticated: false,
      state: 'login_required',
      url: `${origin}/`,
      checkedAt,
      detail: '本地 Claude 工作台运行中，请先连接至少一个账号',
    }
  }

  async getMetaAndModels(
    _host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels> {
    const origin = getPortalOrigin()
    const status = await this.refreshPortalStatus()
    const liveModels: ChatProviderModelOption[] = (status?.models ?? this.cachedModels).map((m, idx) => ({
      id: m.id,
      name: m.name,
      description: m.transport === 'office' ? 'Copilot Office · 支持文档生成与推理' : 'Copilot 对话模型',
      selected: idx === 0,
      disabled: m.available === false,
    }))
    const models: ChatProviderModelOption[] =
      liveModels.length > 0
        ? liveModels
        : [
            { id: 'opus', name: 'Claude Opus 5.5', description: 'Claude · 深度推理与代码', selected: true },
            { id: 'sol61', name: 'GPT-6.1 Sol', description: 'Office Copilot · 推理与写作', selected: false },
            { id: 'officeauto', name: 'Copilot 自动', description: '自动选择回答模型', selected: false },
          ]

    return {
      providerId: 'claude_code',
      currentModel: models[0]?.name || 'Claude Opus 5.5',
      models,
      tools: buildStaticToolList(CLAUDE_CODE_TOOLS),
      toolsVerified: true,
      connectors: [],
      supportsUpload: true,
      supportsTempChat: false,
      currentUrl: opts?.sessionUrl || `${origin}/`,
    }
  }

  async getConnectors(): Promise<ChatConnectorItem[]> {
    return []
  }

  async getComposerOptions(
    _host: NativeWebHost,
    opts: { trigger: ChatComposerTrigger; query: string },
  ): Promise<ChatComposerChoice[]> {
    if (opts.trigger !== '/') return []
    const q = opts.query.trim().toLowerCase()
    const items: ChatComposerChoice[] = [
      { trigger: '/', query: opts.query, label: 'docx', description: '生成 Word (.docx) 文档', kind: 'tool' },
      { trigger: '/', query: opts.query, label: 'xlsx', description: '生成 Excel (.xlsx) 表格', kind: 'tool' },
      { trigger: '/', query: opts.query, label: 'pptx', description: '生成 PowerPoint (.pptx) 演示文稿', kind: 'tool' },
    ]
    return q ? items.filter((i) => i.label.includes(q) || (i.description || '').toLowerCase().includes(q)) : items
  }

  async listConversations(
    _host: NativeWebHost,
    opts?: { limit?: number; offset?: number; query?: string },
  ): Promise<ChatChromeConversation[]> {
    if (!isPortalAllowed()) return []
    const origin = getPortalOrigin()
    const res = await this.fetchPortalJson<PortalChatRecord[]>('/api/chats', { timeoutMs: 8000 })
    if (!res.ok || !Array.isArray(res.data)) return []
    const q = (opts?.query || '').trim().toLowerCase()
    const filtered = q
      ? res.data.filter((c) => (c.title || '').toLowerCase().includes(q) || c.id.toLowerCase().includes(q))
      : res.data
    const offset = Math.max(0, opts?.offset ?? 0)
    const limit = Math.max(1, Math.min(opts?.limit ?? 50, 200))
    return filtered.slice(offset, offset + limit).map((c) => ({
      id: c.id,
      title: c.title || '新对话',
      url: buildChatUrl(origin, c.id),
      active: false,
      updatedAt: c.updated ? new Date(c.updated * 1000).toISOString() : undefined,
    }))
  }

  async readConversation(
    _host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory> {
    const origin = getPortalOrigin()
    const chatId = opts.remoteConversationId || extractChatIdFromUrl(opts.url)
    if (!chatId) {
      return {
        providerId: 'claude_code',
        title: opts.title || 'Claude 对话',
        url: opts.url || `${origin}/`,
        messages: [],
      }
    }
    const res = await this.fetchPortalJson<PortalChatDetail>(`/api/chats/${encodeURIComponent(chatId)}`, {
      timeoutMs: 10_000,
    })
    if (!res.ok || !res.data) {
      throw new Error(res.error || '无法读取本地 Claude 对话历史')
    }
    const detail = res.data
    return {
      providerId: 'claude_code',
      title: detail.title || opts.title || 'Claude 对话',
      url: buildChatUrl(origin, detail.id),
      remoteConversationId: detail.id,
      currentModel: detail.model,
      messages: parsePortalConversationMessages(origin, detail.messages ?? []),
    }
  }

  async sendPrompt(
    _host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult> {
    const tracker = createMetricsTracker('claude-code-portal-ndjson', '/api/chats/messages')
    const origin = getPortalOrigin()
    this.activeStreams += 1

    const abortCtrl = new AbortController()
    const onParentAbort = () => abortCtrl.abort(req.signal.reason)
    if (req.signal.aborted) abortCtrl.abort(req.signal.reason)
    else req.signal.addEventListener('abort', onParentAbort, { once: true })

    let chatId = req.newChat ? undefined : req.remoteConversationId || extractChatIdFromUrl(req.sessionUrl)
    let generationId = Number.NaN
    let stopSentPromise: Promise<unknown> | null = null

    const sendPortalStopOnce = (): Promise<unknown> => {
      if (stopSentPromise) return stopSentPromise
      if (chatId && Number.isFinite(generationId) && generationId > 0) {
        stopSentPromise = this.fetchPortalJson(
          `/api/chats/${encodeURIComponent(chatId)}/generation/${generationId}/stop`,
          { method: 'POST', timeoutMs: 4000 },
        ).catch(() => undefined)
        return stopSentPromise
      }
      return Promise.resolve()
    }

    const stopFn = async () => {
      const p = sendPortalStopOnce()
      abortCtrl.abort(new Error('Stopped by user'))
      await p
    }
    this.activeStops.set(req.characterId, stopFn)

    try {
      if (abortCtrl.signal.aborted) {
        tracker.setError('ABORTED')
        throw new Error('Stopped by user')
      }
      if (!isPortalAllowed()) {
        throw new Error('隔离测试模式下未连接本地 Claude 工作台')
      }
      await this.refreshPortalStatus()

      let existingDetail: PortalChatDetail | null = null
      const cachedChatMeta = chatId ? this.chatMetaCache.get(chatId) : undefined
      if (chatId && (req.branchAction || !cachedChatMeta)) {
        const detailRes = await this.fetchPortalJson<PortalChatDetail>(
          `/api/chats/${encodeURIComponent(chatId)}`,
          { timeoutMs: 8000, signal: abortCtrl.signal },
        )
        if (detailRes.ok && detailRes.data) {
          existingDetail = detailRes.data
          this.chatMetaCache.set(chatId, { pool: detailRes.data.pool, model: detailRes.data.model })
        } else {
          this.chatMetaCache.delete(chatId)
          chatId = undefined
        }
      }

      const pool = this.resolvePoolId(req.accountId, existingDetail?.pool ?? cachedChatMeta?.pool)
      const model = this.resolveModelId(req.model, existingDetail?.model ?? cachedChatMeta?.model)

      let retry = false
      if (req.branchAction === 'regenerate' && chatId && existingDetail) {
        retry = true
      } else if (req.branchAction === 'edit' && chatId && existingDetail?.messages?.length) {
        const userMsgs = existingDetail.messages.filter((m) => m.role === 'user')
        const idx =
          typeof req.sourceRoundIndex === 'number' && req.sourceRoundIndex >= 0 && req.sourceRoundIndex < userMsgs.length
            ? req.sourceRoundIndex
            : userMsgs.length - 1
        const targetMsg =
          (req.sourcePrompt
            ? userMsgs.find((m) => m.content.trim() === req.sourcePrompt?.trim())
            : undefined) ?? userMsgs[idx]
        if (targetMsg) {
          callbacks.onStatus('创建编辑分支…')
          const forkRes = await this.fetchPortalJson<PortalChatRecord>(
            `/api/chats/${encodeURIComponent(chatId)}/fork`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ message_id: targetMsg.id, pool, model }),
              timeoutMs: 10_000,
              signal: abortCtrl.signal,
            },
          )
          if (forkRes.ok && forkRes.data?.id) {
            chatId = forkRes.data.id
          }
        }
      }

      if (!chatId) {
        callbacks.onStatus('创建对话…')
        const createRes = await this.fetchPortalJson<PortalChatRecord>('/api/chats', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pool, model }),
          timeoutMs: 8000,
          signal: abortCtrl.signal,
        })
        if (!createRes.ok || !createRes.data?.id) {
          throw new Error(createRes.error || '创建本地 Claude 对话失败')
        }
        chatId = createRes.data.id
      }

      const currentUrl = buildChatUrl(origin, chatId)
      this.chatMetaCache.set(chatId, { pool, model })
      callbacks.onConversationUrl?.(currentUrl, chatId)

      const fileIds: string[] = []
      if (req.attachments.length > 0) {
        callbacks.onStatus('上传附件…')
        const cfg = getChatsConfig()
        const uploadedIds = await Promise.all(
          req.attachments.map(async (att) => {
            let filePath = att.path
            if (!filePath) {
              try {
                filePath = resolveStagedAttachment(att.storedName, cfg.attachmentsDir).fullPath
              } catch {
                return null
              }
            }
            const bytes = await fs.readFile(filePath)
            const form = new FormData()
            form.append(
              'file',
              new Blob([bytes], { type: att.mimeType || 'application/octet-stream' }),
              att.name || path.basename(filePath),
            )
            const upRes = await fetch(`${origin}/api/chats/${encodeURIComponent(chatId!)}/files`, {
              method: 'POST',
              body: form,
              signal: abortCtrl.signal,
            })
            if (!upRes.ok) {
              const errTxt = await upRes.text().catch(() => '')
              throw new Error(`附件上传失败 (HTTP ${upRes.status}): ${errTxt.slice(0, 180)}`)
            }
            const uploaded = (await upRes.json()) as PortalFileRecord
            return uploaded?.id || null
          }),
        )
        for (const id of uploadedIds) {
          if (id) fileIds.push(id)
        }
      }

      const outputFormat = resolveClaudeCodeOutputFormat(req.tools, req.composerSelections)

      callbacks.onStatus('Sending message…')
      const slot = await beginVendorSendSlot('claude_code', abortCtrl.signal)
      let response: Response
      try {
        response = await fetch(`${origin}/api/chats/${encodeURIComponent(chatId)}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: req.prompt,
            pool,
            model,
            retry,
            file_ids: fileIds,
            output_format: outputFormat,
          }),
          signal: abortCtrl.signal,
        })
      } finally {
        slot.release()
      }

      tracker.setStatus(response.status)
      if (!response.ok || !response.body) {
        const errBody = await response.text().catch(() => '')
        let detail = errBody.slice(0, 260)
        try {
          const parsed = JSON.parse(errBody)
          if (typeof parsed?.detail === 'string') detail = parsed.detail
        } catch {
          // ignore
        }
        throw new Error(detail || `Claude 工作台发送失败 (HTTP ${response.status})`)
      }

      const genIdHeader = response.headers.get('X-Generation-Id')
      generationId = genIdHeader ? Number(genIdHeader) : Number.NaN
      if (Number.isFinite(generationId) && generationId > 0) {
        this.activeGenerationByKey.set(req.characterId, { chatId, generationId })
      }

      const onAbort = () => {
        void sendPortalStopOnce()
      }
      abortCtrl.signal.addEventListener('abort', onAbort, { once: true })

      let fullText = ''
      let thinkingText = ''
      const replyDocuments: ChatReplyDocument[] = []
      let streamError: string | null = null

      const reader = response.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let lineBuf = ''

      const processLine = (rawLine: string) => {
        const trimmed = rawLine.trim()
        if (!trimmed) return
        let ev: Record<string, any>
        try {
          ev = JSON.parse(trimmed)
        } catch {
          return
        }
        const kind = ev.type
        if (kind === 'start') {
          callbacks.onStatus('正在生成回答…')
        } else if (kind === 'status' || kind === 'heartbeat') {
          if (typeof ev.text === 'string' && ev.text.trim()) {
            callbacks.onStatus(ev.text.trim(), thinkingText ? { thinkingText } : undefined)
          }
        } else if (kind === 'reasoning' && typeof ev.text === 'string' && ev.text) {
          thinkingText += ev.text
          callbacks.onStatus('深度思考中…', { thinkingText })
        } else if (kind === 'delta' && typeof ev.text === 'string' && ev.text) {
          tracker.markChunk()
          fullText += ev.text
          callbacks.onChunk(ev.text, fullText, thinkingText ? { thinkingText } : undefined)
        } else if (kind === 'artifact' && ev.file && typeof ev.file === 'object') {
          replyDocuments.push(toReplyDocument(origin, ev.file as PortalFileRecord))
        } else if (kind === 'error') {
          streamError = typeof ev.message === 'string' ? ev.message : 'Claude 工作台生成失败'
        }
      }

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          lineBuf += decoder.decode(value, { stream: true })
          let nl: number
          while ((nl = lineBuf.indexOf('\n')) !== -1) {
            const line = lineBuf.slice(0, nl)
            lineBuf = lineBuf.slice(nl + 1)
            processLine(line)
          }
        }
        const tail = decoder.decode()
        if (tail) lineBuf += tail
        if (lineBuf.trim()) processLine(lineBuf)
      } finally {
        abortCtrl.signal.removeEventListener('abort', onAbort)
        this.activeGenerationByKey.delete(req.characterId)
      }

      if (abortCtrl.signal.aborted) {
        throw new Error('Stopped by user')
      }
      if (streamError && !fullText.trim()) {
        throw new Error(streamError)
      }

      const metrics = tracker.finish()
      this.lastMetrics = metrics
      this.lastUpdatedAt = new Date().toISOString()

      return {
        fullText: fullText.trim(),
        currentUrl,
        remoteConversationId: chatId,
        ...(thinkingText ? { thinkingText } : {}),
        ...(replyDocuments.length > 0 ? { replyDocuments } : {}),
        protocolMetrics: metrics,
      }
    } catch (err) {
      tracker.setError(err instanceof Error ? err.message : String(err))
      this.lastMetrics = tracker.finish()
      this.lastUpdatedAt = new Date().toISOString()
      throw err
    } finally {
      req.signal.removeEventListener('abort', onParentAbort)
      this.activeStreams = Math.max(0, this.activeStreams - 1)
      if (this.activeStops.get(req.characterId) === stopFn) {
        this.activeStops.delete(req.characterId)
      }
    }
  }

  async stop(
    _host: NativeWebHost,
    opts: { characterId: string; sessionUrl?: string | null; remoteConversationId?: string },
  ): Promise<void> {
    const tracked = this.activeGenerationByKey.get(opts.characterId)
    const fn = this.activeStops.get(opts.characterId)
    if (fn && tracked) {
      await fn().catch(() => {})
      return
    }
    const chatId = tracked?.chatId || opts.remoteConversationId || extractChatIdFromUrl(opts.sessionUrl)
    let generationId = tracked?.generationId
    if (!generationId && chatId) {
      const detail = await this.fetchPortalJson<PortalChatDetail>(`/api/chats/${encodeURIComponent(chatId)}`, {
        timeoutMs: 4000,
      })
      if (detail.ok && typeof detail.data?.generation === 'number') {
        generationId = detail.data.generation
      }
    }
    if (chatId && generationId) {
      await this.fetchPortalJson(
        `/api/chats/${encodeURIComponent(chatId)}/generation/${generationId}/stop`,
        { method: 'POST', timeoutMs: 4000 },
      )
    }
    if (fn) {
      await fn().catch(() => {})
    }
  }

  async fetchReplyDocument(
    _host: NativeWebHost,
    opts: { url: string; fileId: string; name: string },
  ): Promise<{ name: string; dataBase64: string } | null> {
    const origin = getPortalOrigin()
    const targetUrl =
      opts.fileId
        ? `${origin}/api/files/${encodeURIComponent(opts.fileId)}/download`
        : opts.url && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/api\/files\//i.test(opts.url)
          ? opts.url
          : `${origin}/api/files/${encodeURIComponent(opts.fileId)}/download`
    try {
      const res = await fetch(targetUrl)
      if (!res.ok) return null
      const buf = Buffer.from(await res.arrayBuffer())
      return { name: opts.name, dataBase64: buf.toString('base64') }
    } catch {
      return null
    }
  }

  getProtocolDiagnostics(): NativeProtocolDiagnostics {
    return {
      providerId: 'claude_code',
      transport: 'native_webview',
      available: isPortalAllowed(),
      lastMetrics: this.lastMetrics,
      lastUpdatedAt: this.lastUpdatedAt,
      activeStreams: this.activeStreams,
    }
  }
}
