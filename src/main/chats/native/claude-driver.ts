import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  ChatChromeConversation,
  ChatCitation,
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatConnectorItem,
  ChatInteractiveAction,
  ChatProtocolMetrics,
} from '../../../shared/chats'
import { resolveStagedAttachment } from '../attachments'
import { getChatsConfig } from '../config'
import type { NativeAuthStatus, NativeWebHost } from '../../bot-bridge/native-host'
import { beginVendorSendSlot } from '../../bot-bridge/provider-send'
import { runNativeInteractiveAction } from './interactive-action'
import {
  createMetricsTracker,
  createSseParser,
  type NativeConversationHistory,
  type NativeMetaAndModels,
  type NativeProtocolDiagnostics,
  type NativeProviderDriver,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import {
  applySlashSelectionsToTools,
  buildStaticToolList,
  clickStopInNativeView,
} from './webview-helper'
import {
  CLAUDE_AUTH_REQUIRED_MSG,
  CLAUDE_DEFAULT_MODELS,
  CLAUDE_ORIGIN,
  CLAUDE_RESPONSE_SELECTORS,
  CLAUDE_STOP_SELECTORS,
  CLAUDE_STREAMING_SELECTORS,
  CLAUDE_TOOLS,
  buildClaudeUrl,
  claudeHeaders,
  extractClaudeConversationId,
  isClaudeCloudflareChallenge,
  parseClaudeConversationMessages,
  parseClaudeSsePayload,
  resolveClaudeModelSlug,
  sendClaudeViaWebViewFallback,
} from './claude-protocol'

export {
  buildClaudeUrl,
  extractClaudeConversationId,
  parseClaudeSsePayload,
} from './claude-protocol'

/**
 * Native REST + SSE protocol driver for Claude (`https://claude.ai/`).
 */
export class ClaudeNativeDriver implements NativeProviderDriver {
  readonly providerId = 'claude' as const
  private lastMetrics: ChatProtocolMetrics | undefined
  private lastUpdatedAt: string | undefined
  private activeStreams = 0
  private readonly activeStops = new Map<string, () => Promise<void>>()
  private cachedOrgId: string | null = null
  private challengeDetectedAt = 0

  private viewKey(characterId?: string): string {
    return characterId ? `claude:${characterId}` : 'claude:default'
  }

  clearAuthCache(): void {
    this.cachedOrgId = null
    this.challengeDetectedAt = 0
  }

  hasRecentChallenge(): boolean {
    return this.challengeDetectedAt > 0 && Date.now() - this.challengeDetectedAt < 10 * 60_000
  }

  private async resolveOrgId(host: NativeWebHost): Promise<{ orgId: string | null; challenge?: boolean; label?: string }> {
    if (this.cachedOrgId) return { orgId: this.cachedOrgId }
    const res = await host.fetchInSession('claude', `${CLAUDE_ORIGIN}/api/organizations`, {
      method: 'GET',
      headers: claudeHeaders(),
      timeoutMs: 8000,
    })
    if (isClaudeCloudflareChallenge(res.status, res.headers, res.bodyText)) {
      this.challengeDetectedAt = Date.now()
      return { orgId: null, challenge: true }
    }
    if (!res.ok) return { orgId: null }
    this.challengeDetectedAt = 0
    try {
      const orgs = JSON.parse(res.bodyText || '[]') as Array<{ uuid?: string; name?: string }>
      const first = Array.isArray(orgs) ? orgs.find((o) => o?.uuid) : undefined
      if (first?.uuid) {
        this.cachedOrgId = first.uuid
        return { orgId: first.uuid, label: first.name }
      }
    } catch {
      // ignore
    }
    return { orgId: null }
  }

  async checkAuth(host: NativeWebHost, opts?: { force?: boolean }): Promise<NativeAuthStatus> {
    const checkedAt = new Date().toISOString()
    if (opts?.force) {
      this.cachedOrgId = null
      const org = await this.resolveOrgId(host)
      if (org.challenge) {
        return {
          providerId: 'claude',
          authenticated: false,
          state: 'challenge_required',
          url: `${CLAUDE_ORIGIN}/new`,
          checkedAt,
          detail: 'Claude security verification required. Click "Verify in App" to complete it.',
        }
      }
      if (org.orgId) {
        return {
          providerId: 'claude',
          authenticated: true,
          state: 'ready',
          ...(org.label ? { accountLabel: org.label } : {}),
          url: `${CLAUDE_ORIGIN}/new`,
          checkedAt,
          detail: org.label ? `${org.label} signed in` : 'Claude native session signed in',
        }
      }
      return {
        providerId: 'claude',
        authenticated: false,
        state: 'login_required',
        url: `${CLAUDE_ORIGIN}/login`,
        checkedAt,
        detail: CLAUDE_AUTH_REQUIRED_MSG,
      }
    }
    if (this.hasRecentChallenge()) {
      let hasClearance = false
      try {
        const cookies = await host.getCookies('claude', `${CLAUDE_ORIGIN}/`)
        hasClearance = cookies.some((c) => c.name === 'cf_clearance' && Boolean(c.value))
      } catch {
        hasClearance = false
      }
      if (!hasClearance) {
        return {
          providerId: 'claude',
          authenticated: false,
          state: 'challenge_required',
          url: `${CLAUDE_ORIGIN}/new`,
          checkedAt,
          detail: 'Claude security verification required. Click "Verify in App" to complete it.',
        }
      }
      this.challengeDetectedAt = 0
    }
    const base = await host.getAuthStatus('claude')
    return base.authenticated ? { ...base, detail: 'Claude native session signed in' } : base
  }

  async getMetaAndModels(
    _host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels> {
    return {
      providerId: 'claude',
      currentModel: CLAUDE_DEFAULT_MODELS[0].name,
      models: CLAUDE_DEFAULT_MODELS.map((m) => ({ ...m })),
      tools: buildStaticToolList(CLAUDE_TOOLS),
      toolsVerified: true,
      connectors: [],
      supportsUpload: true,
      supportsTempChat: false,
      currentUrl: opts?.sessionUrl || `${CLAUDE_ORIGIN}/new`,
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
    const items: ChatComposerChoice[] = CLAUDE_TOOLS.map((t) => ({
      trigger: '/',
      query: opts.query,
      label: t.name,
      description: `Claude · ${t.name}`,
      kind: 'tool',
    }))
    return q ? items.filter((i) => i.label.toLowerCase().includes(q)) : items
  }

  async listConversations(
    host: NativeWebHost,
    opts?: { limit?: number; offset?: number; query?: string },
  ): Promise<ChatChromeConversation[]> {
    const org = await this.resolveOrgId(host)
    if (org.challenge) {
      throw Object.assign(
        new Error('NATIVE_CHALLENGE_REQUIRED: Claude security verification required. Click "Verify in App" to complete it and retry.'),
        {
          code: 'NATIVE_CHALLENGE_REQUIRED',
          status: 403,
        },
      )
    }
    if (!org.orgId) return []
    const res = await host.fetchInSession(
      'claude',
      `${CLAUDE_ORIGIN}/api/organizations/${encodeURIComponent(org.orgId)}/chat_conversations`,
      { method: 'GET', headers: claudeHeaders(), timeoutMs: 10_000 },
    )
    if (!res.ok) return []
    let rows: Array<Record<string, any>> = []
    try {
      const parsed = JSON.parse(res.bodyText || '[]')
      if (Array.isArray(parsed)) rows = parsed
    } catch {
      return []
    }
    const q = (opts?.query || '').trim().toLowerCase()
    const filtered = q ? rows.filter((r) => String(r.name || '').toLowerCase().includes(q)) : rows
    const offset = Math.max(0, opts?.offset ?? 0)
    const limit = Math.max(1, Math.min(opts?.limit ?? 40, 100))
    return filtered.slice(offset, offset + limit).map((r) => ({
      id: String(r.uuid),
      title: String(r.name || 'Claude Chat'),
      url: buildClaudeUrl(String(r.uuid)),
      active: false,
      updatedAt: typeof r.updated_at === 'string' ? r.updated_at : undefined,
    }))
  }

  async readConversation(
    host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory> {
    const cid = opts.remoteConversationId || extractClaudeConversationId(opts.url)
    const org = await this.resolveOrgId(host)
    if (!cid || !org.orgId) {
      return {
        providerId: 'claude',
        title: opts.title || 'Claude Chat',
        url: opts.url || buildClaudeUrl(cid),
        remoteConversationId: cid,
        messages: [],
      }
    }
    const res = await host.fetchInSession(
      'claude',
      `${CLAUDE_ORIGIN}/api/organizations/${encodeURIComponent(org.orgId)}/chat_conversations/${encodeURIComponent(cid)}?tree=True`,
      { method: 'GET', headers: claudeHeaders(), timeoutMs: 10_000 },
    )
    if (!res.ok) {
      throw new Error(`Failed to read Claude conversation (HTTP ${res.status})`)
    }
    const data = JSON.parse(res.bodyText || '{}') as {
      name?: string
      model?: string
      chat_messages?: Array<{
        uuid?: string
        sender?: string
        text?: string
        content?: Array<{ type?: string; text?: string; thinking?: string }>
        created_at?: string
      }>
    }
    return {
      providerId: 'claude',
      title: data.name || opts.title || 'Claude Chat',
      url: buildClaudeUrl(cid),
      remoteConversationId: cid,
      currentModel: data.model,
      messages: parseClaudeConversationMessages(data.chat_messages ?? []),
    }
  }

  async sendPrompt(
    host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult> {
    const tracker = createMetricsTracker('claude-web-sse', '/api/organizations/completion')
    this.activeStreams += 1

    const abortCtrl = new AbortController()
    const onParentAbort = () => abortCtrl.abort(req.signal.reason)
    if (req.signal.aborted) abortCtrl.abort(req.signal.reason)
    else req.signal.addEventListener('abort', onParentAbort, { once: true })

    let resolvedOrgId: string | null = null
    let conversationId = req.newChat ? undefined : req.remoteConversationId || extractClaudeConversationId(req.sessionUrl)
    let usingWebViewFallback = false

    const stopFn = async () => {
      abortCtrl.abort(new Error('Stopped by user'))
      if (resolvedOrgId && conversationId) {
        await host
          .fetchInSession(
            'claude',
            `${CLAUDE_ORIGIN}/api/organizations/${encodeURIComponent(resolvedOrgId)}/chat_conversations/${encodeURIComponent(conversationId)}/stop_response`,
            { method: 'POST', headers: claudeHeaders(), timeoutMs: 5000 },
          )
          .catch(() => undefined)
      }
      if (usingWebViewFallback) {
        await clickStopInNativeView(host, this.viewKey(req.characterId), CLAUDE_STOP_SELECTORS).catch(() => {})
      }
    }
    this.activeStops.set(req.characterId, stopFn)

    try {
      if (abortCtrl.signal.aborted) {
        tracker.setError('ABORTED')
        throw new Error('Stopped by user')
      }

      const org = await this.resolveOrgId(host)
      if (org.challenge) {
        throw Object.assign(
          new Error('NATIVE_CHALLENGE_REQUIRED: Claude security verification required. Click "Verify in App" to complete it and retry.'),
          {
            code: 'NATIVE_CHALLENGE_REQUIRED',
            status: 403,
          },
        )
      }
      if (!org.orgId) {
        throw Object.assign(new Error(CLAUDE_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      resolvedOrgId = org.orgId

      let parentMessageUuid: string | undefined
      if (conversationId && req.branchAction) {
        const treeRes = await host.fetchInSession(
          'claude',
          `${CLAUDE_ORIGIN}/api/organizations/${encodeURIComponent(org.orgId)}/chat_conversations/${encodeURIComponent(conversationId)}?tree=True`,
          { method: 'GET', headers: claudeHeaders(), timeoutMs: 8000 },
        )
        if (treeRes.ok) {
          const tree = JSON.parse(treeRes.bodyText || '{}') as {
            chat_messages?: Array<{ uuid?: string; parent_message_uuid?: string; sender?: string; text?: string }>
          }
          const msgs = tree.chat_messages ?? []
          const humanMsgs = msgs.filter((m) => m.sender === 'human')
          const idx =
            typeof req.sourceRoundIndex === 'number' && req.sourceRoundIndex >= 0 && req.sourceRoundIndex < humanMsgs.length
              ? req.sourceRoundIndex
              : humanMsgs.length - 1
          const targetHuman =
            (req.sourcePrompt ? humanMsgs.find((m) => (m.text || '').trim() === req.sourcePrompt?.trim()) : undefined) ??
            humanMsgs[idx]
          if (targetHuman) {
            parentMessageUuid =
              req.branchAction === 'regenerate' ? targetHuman.uuid : targetHuman.parent_message_uuid || undefined
          }
        }
      }

      if (!conversationId) {
        callbacks.onStatus('Preparing…')
        const newUuid = randomUUID()
        const createRes = await host.fetchInSession(
          'claude',
          `${CLAUDE_ORIGIN}/api/organizations/${encodeURIComponent(org.orgId)}/chat_conversations`,
          {
            method: 'POST',
            headers: claudeHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ uuid: newUuid, name: '' }),
            timeoutMs: 10_000,
          },
        )
        if (isClaudeCloudflareChallenge(createRes.status, createRes.headers, createRes.bodyText)) {
          this.challengeDetectedAt = Date.now()
          throw Object.assign(
            new Error('NATIVE_CHALLENGE_REQUIRED: Claude security verification required. Click "Verify in App" to complete it and retry.'),
            {
              code: 'NATIVE_CHALLENGE_REQUIRED',
              status: 403,
            },
          )
        }
        if (!createRes.ok) {
          throw new Error(`Failed to create Claude conversation (HTTP ${createRes.status})`)
        }
        conversationId = newUuid
      }

      const currentUrl = buildClaudeUrl(conversationId)
      callbacks.onConversationUrl?.(currentUrl, conversationId)

      const runFallback = async () => {
        usingWebViewFallback = true
        tracker.markFallback()
        const res = await sendClaudeViaWebViewFallback({
          host,
          key: this.viewKey(req.characterId),
          req: { ...req, signal: abortCtrl.signal },
          callbacks,
          tracker,
          targetUrl: currentUrl,
          conversationId,
        })
        this.lastMetrics = res.protocolMetrics
        this.lastUpdatedAt = new Date().toISOString()
        return res
      }

      const requestedTools = applySlashSelectionsToTools(req.tools, req.composerSelections)
      const hasBinaryAttachment = req.attachments.some(
        (att) => !/^text\/|json|xml|javascript|typescript|markdown/i.test(att.mimeType || ''),
      )
      const needsWebViewForTools = requestedTools.some((t) =>
        ['think', 'web_search', 'deep_research', 'canvas'].includes(t.toLowerCase()),
      )
      if ((hasBinaryAttachment || needsWebViewForTools) && host.isAvailable()) {
        return await runFallback()
      }

      const claudeAttachments: Array<Record<string, unknown>> = []
      if (req.attachments.length > 0) {
        const cfg = getChatsConfig()
        for (const att of req.attachments) {
          try {
            const filePath = att.path || resolveStagedAttachment(att.storedName, cfg.attachmentsDir).fullPath
            const buf = await fs.readFile(filePath)
            const isText = /^text\/|json|xml|javascript|typescript|markdown/i.test(att.mimeType || '')
            if (isText) {
              claudeAttachments.push({
                file_name: att.name || path.basename(filePath),
                file_size: buf.length,
                file_type: att.mimeType || 'text/plain',
                extracted_content: buf.toString('utf8').slice(0, 120_000),
              })
            }
          } catch {
            // ignore
          }
        }
      }

      const streamState = {
        text: '',
        thinking: '',
        citations: new Map<string, ChatCitation>(),
        done: false,
      }

      const sseParser = createSseParser((data) => {
        const { textDelta, thinkingDelta } = parseClaudeSsePayload(data, streamState)
        if (thinkingDelta && !textDelta) {
          callbacks.onStatus('thinking', { thinkingText: streamState.thinking })
        }
        if (textDelta) {
          tracker.markChunk()
          const cits = streamState.citations.size > 0 ? [...streamState.citations.values()] : undefined
          callbacks.onChunk(textDelta, streamState.text, {
            ...(streamState.thinking ? { thinkingText: streamState.thinking } : {}),
            ...(cits ? { citations: cits } : {}),
          })
          if (cits) callbacks.onCitations?.(cits)
        }
      })

      callbacks.onStatus('Sending message…')
      const bodyPayload: Record<string, unknown> = {
        prompt: req.prompt,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
        attachments: claudeAttachments,
        files: [],
        model: resolveClaudeModelSlug(req.model),
        rendering_mode: 'messages',
      }
      if (parentMessageUuid) bodyPayload.parent_message_uuid = parentMessageUuid

      const slot = await beginVendorSendSlot('claude', abortCtrl.signal)
      let meta: Awaited<ReturnType<NativeWebHost['streamFetchInSession']>>
      try {
        meta = await host.streamFetchInSession(
          'claude',
          `${CLAUDE_ORIGIN}/api/organizations/${encodeURIComponent(org.orgId)}/chat_conversations/${encodeURIComponent(conversationId)}/completion`,
          {
            method: 'POST',
            headers: claudeHeaders({
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
            }),
            body: JSON.stringify(bodyPayload),
            timeoutMs: 180_000,
            onResponseHeaders: () => slot.release(),
          },
          (chunk) => {
            slot.release()
            sseParser.push(chunk)
          },
          abortCtrl.signal,
        )
      } finally {
        slot.release()
      }
      sseParser.end()
      tracker.setStatus(meta.status)

      if (abortCtrl.signal.aborted) {
        throw new Error('Stopped by user')
      }

      if (meta.status === 403 && !streamState.text.trim()) {
        const check = await this.checkAuth(host, { force: true })
        if (check.state === 'challenge_required') {
          throw Object.assign(
            new Error('NATIVE_CHALLENGE_REQUIRED: Claude security verification required. Click "Verify in App" to complete it and retry.'),
            {
              code: 'NATIVE_CHALLENGE_REQUIRED',
              status: 403,
            },
          )
        }
        return await runFallback()
      }

      if (!meta.ok && !streamState.text.trim()) {
        throw new Error(`Claude request failed (HTTP ${meta.status})`)
      }

      const citations = streamState.citations.size > 0 ? [...streamState.citations.values()] : undefined
      const metrics = tracker.finish()
      this.lastMetrics = metrics
      this.lastUpdatedAt = new Date().toISOString()

      return {
        fullText: streamState.text.trim(),
        currentUrl,
        remoteConversationId: conversationId,
        ...(streamState.thinking ? { thinkingText: streamState.thinking } : {}),
        ...(citations ? { citations } : {}),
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

  async triggerInteractiveAction(
    host: NativeWebHost,
    opts: {
      characterId: string
      sessionUrl?: string | null
      action: ChatInteractiveAction
      signal: AbortSignal
    },
    callbacks: NativeSendCallbacks,
  ): Promise<{ triggered: boolean; result?: NativeSendResult; error?: string }> {
    return runNativeInteractiveAction({
      host,
      viewKey: this.viewKey(opts.characterId),
      providerId: 'claude',
      providerLabel: 'Claude',
      protocolName: 'claude-action',
      streamEndpoint: '/completion',
      defaultUrl: `${CLAUDE_ORIGIN}/new`,
      opts,
      callbacks,
      extractConvId: extractClaudeConversationId,
      turnSelectors: CLAUDE_RESPONSE_SELECTORS,
      responseSelectors: CLAUDE_RESPONSE_SELECTORS,
      streamingSelectors: CLAUDE_STREAMING_SELECTORS,
      stopSelectors: CLAUDE_STOP_SELECTORS,
      driverState: {
        incrementActiveStreams: () => {
          this.activeStreams += 1
        },
        decrementActiveStreams: () => {
          this.activeStreams = Math.max(0, this.activeStreams - 1)
        },
        activeStops: this.activeStops,
        onMetrics: (m) => {
          this.lastMetrics = m
          this.lastUpdatedAt = new Date().toISOString()
        },
      },
    })
  }

  async stop(
    host: NativeWebHost,
    opts: { characterId: string; sessionUrl?: string | null; remoteConversationId?: string },
  ): Promise<void> {
    const fn = this.activeStops.get(opts.characterId)
    if (fn) {
      await fn().catch(() => {})
      return
    }
    const cid = opts.remoteConversationId || extractClaudeConversationId(opts.sessionUrl)
    const org = await this.resolveOrgId(host).catch(() => ({ orgId: null }))
    if (org.orgId && cid) {
      await host
        .fetchInSession(
          'claude',
          `${CLAUDE_ORIGIN}/api/organizations/${encodeURIComponent(org.orgId)}/chat_conversations/${encodeURIComponent(cid)}/stop_response`,
          { method: 'POST', headers: claudeHeaders(), timeoutMs: 5000 },
        )
        .catch(() => undefined)
    }
    await clickStopInNativeView(host, this.viewKey(opts.characterId), CLAUDE_STOP_SELECTORS)
  }

  getProtocolDiagnostics(host: NativeWebHost | null): NativeProtocolDiagnostics {
    return {
      providerId: 'claude',
      transport: 'native_webview',
      available: Boolean(host?.isAvailable()),
      lastMetrics: this.lastMetrics,
      lastUpdatedAt: this.lastUpdatedAt,
      activeStreams: this.activeStreams,
    }
  }
}
