import { randomUUID } from 'node:crypto'
import type {
  ChatAttachmentDescriptor,
  ChatInteractiveAction,
} from '../../../shared/chats'
import { normalizeConnectorKey } from '../../../shared/chats-capabilities'
import type { NativeFetchInit, NativeFetchResponse, NativeWebHost } from '../../bot-bridge/native-host'
import { beginVendorSendSlot } from '../../bot-bridge/provider-send'
import { computeDelta } from '../adapters/base'
import {
  buildChatGptUrl,
  CHATGPT_AUTH_REQUIRED_MSG,
  CHATGPT_BACKEND,
  CHATGPT_STOP_SELECTORS,
  createChatGptWireAccumulator,
  extractChatGptConversationId,
  SENTINEL_FALLBACK_STATUSES,
  type ChatGptOfficialViewSink,
  type ChatGptSessionCache,
} from './chatgpt-wire-stream'
import type { NativeDriverStreamState } from './interactive-action'
import { buildViewIife } from './js-eval'
import {
  createMetricsTracker,
  createSseParser,
  resolveRequestedConnectors,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import { applySlashSelectionsToTools } from './webview-helper'

export * from './chatgpt-wire-stream'

export type ChatGptWireSendContext = {
  host: NativeWebHost
  viewKey: string
  req: NativeSendRequest
  callbacks: NativeSendCallbacks
  driverState: NativeDriverStreamState
  gizmoIdByName: Map<string, string>
  lastNodeByConversation: Map<string, string>
  getPreferOfficialViewUntil: () => number
  setPreferOfficialViewUntil: (until: number) => void
  clearSessionCache: () => void
  resolveSession: (host: NativeWebHost, force?: boolean) => Promise<ChatGptSessionCache | null>
  authHeaders: (session: ChatGptSessionCache, extra?: Record<string, string>) => Record<string, string>
  fetchWithAuthRetry: (
    host: NativeWebHost,
    url: string,
    init?: NativeFetchInit,
  ) => Promise<{ res: NativeFetchResponse; session: ChatGptSessionCache }>
  uploadAttachments: (
    host: NativeWebHost,
    attachments: readonly ChatAttachmentDescriptor[],
  ) => Promise<Array<{ id: string; name: string; mimeType: string; size: number; isImage: boolean }>>
  resolveModelSlug: (requested?: string) => string
  stageChatGptImage: (
    host: NativeWebHost,
    imageUrl: string,
    session?: ChatGptSessionCache | null,
  ) => Promise<string | null>
  resolveFileServiceImages: (
    host: NativeWebHost,
    markdown: string,
    opts?: {
      fallbackDomImageUrls?: readonly string[]
      stagedPointerMap?: ReadonlyMap<string, string>
      session?: ChatGptSessionCache | null
    },
  ) => Promise<string>
  sendViaOfficialView: (
    host: NativeWebHost,
    viewKey: string,
    req: NativeSendRequest,
    conversationId: string | undefined,
    requestedMentions: string[],
    signal: AbortSignal,
    onSseData: (raw: string) => void,
    sink: ChatGptOfficialViewSink,
  ) => Promise<{ confirmedMentions: string[]; interactiveActions: ChatInteractiveAction[]; imageUrls: string[] }>
}

export async function runChatGptWireSend(ctx: ChatGptWireSendContext): Promise<NativeSendResult> {
  const { host, req, callbacks, viewKey } = ctx
  let activeStopFn: (() => Promise<void>) | null = null
  const tracker = createMetricsTracker('chatgpt-backend-sse', `${CHATGPT_BACKEND}/conversation`)
  ctx.driverState.incrementActiveStreams()

  let activeConversationId = req.newChat
    ? undefined
    : req.remoteConversationId || extractChatGptConversationId(req.sessionUrl)
  let usingViewFallback = false

  const abortController = new AbortController()
  const onParentAbort = () => abortController.abort(req.signal.reason)
  if (req.signal.aborted) abortController.abort(req.signal.reason)
  else req.signal.addEventListener('abort', onParentAbort, { once: true })

  const registerStop = (getSession: () => ChatGptSessionCache | null) => {
    const stopFn = async () => {
      abortController.abort(new Error('Stopped by user'))
      const sess = getSession()
      if (sess && activeConversationId) {
        await host
          .fetchInSession('chatgpt', `${CHATGPT_BACKEND}/stop_conversation`, {
            method: 'POST',
            headers: ctx.authHeaders(sess, { 'content-type': 'application/json' }),
            body: JSON.stringify({ conversation_id: activeConversationId }),
            timeoutMs: 5000,
          })
          .catch(() => {})
      }
      if (usingViewFallback) {
        await host
          .executeInView(
            viewKey,
            buildViewIife(
              `(stopSel) => {
                const btn = document.querySelector(stopSel);
                btn?.click();
              }`,
              CHATGPT_STOP_SELECTORS.join(', '),
            ),
          )
          .catch(() => {})
      }
    }
    activeStopFn = stopFn
    ctx.driverState.activeStops.set(req.characterId, stopFn)
  }

  try {
    let session = await ctx.resolveSession(host)
    if (!session) {
      tracker.setError('NATIVE_AUTH_REQUIRED')
      throw Object.assign(new Error(CHATGPT_AUTH_REQUIRED_MSG), {
        code: 'NATIVE_AUTH_REQUIRED',
        status: 401,
      })
    }
    registerStop(() => session)

    const requestedConnectors = resolveRequestedConnectors(req.prompt, req.connectors, req.composerSelections)
    const mapChatGptMentionLabel = (raw: string): string => {
      const norm = normalizeConnectorKey(raw)
      if (norm === 'djf-mac') return 'djf_mac'
      if (norm === 'djf-GPU') return 'djf_gpu'
      return raw.trim()
    }
    const seenAtCompact = new Set<string>()
    const requestedAtLabels: string[] = []
    for (const rawLabel of [
      ...(req.composerSelections ?? [])
        .filter((s) => s?.trigger === '@' && s.kind !== 'skill' && s.label?.trim())
        .map((s) => s.label.trim()),
      ...requestedConnectors,
    ]) {
      const mapped = mapChatGptMentionLabel(rawLabel)
      const compact = mapped.toLowerCase().replace(/[-_\s]+/g, '')
      if (!compact || seenAtCompact.has(compact)) continue
      seenAtCompact.add(compact)
      requestedAtLabels.push(mapped)
    }
    const tools = applySlashSelectionsToTools(req.tools, req.composerSelections)
    const tempChat = tools.includes('temp_chat')
    const deepResearch = tools.includes('deep_research')
    const webSearch = tools.includes('web_search')
    const thinkTool = tools.includes('think')
    const imageGen = tools.includes('image')
    const canvas = tools.includes('canvas')
    const matchedGizmoId = requestedAtLabels
      .map((lbl) => ctx.gizmoIdByName.get(normalizeConnectorKey(lbl).toLowerCase()))
      .find(Boolean)
    const needsOfficialViewForMentions = Boolean(
      !matchedGizmoId &&
        (requestedConnectors.length > 0 ||
          req.composerSelections?.some((s) => s?.trigger === '@' && s.kind !== 'skill')) &&
        typeof host.replaceFocusedTextInView === 'function' &&
        host.isAvailable(),
    )

    let parentMessageId: string = randomUUID()
    let wireAction: 'next' | 'variant' = 'next'
    const cachedParent =
      activeConversationId && !req.branchAction ? ctx.lastNodeByConversation.get(activeConversationId) : undefined
    if (cachedParent) {
      parentMessageId = cachedParent
    } else if (activeConversationId) {
      try {
        const { res: convRes, session: refreshed } = await ctx.fetchWithAuthRetry(
          host,
          `${CHATGPT_BACKEND}/conversation/${encodeURIComponent(activeConversationId)}`,
          { method: 'GET', headers: { accept: 'application/json' }, timeoutMs: 8000 },
        )
        session = refreshed
        if (convRes.ok) {
          const conv = JSON.parse(convRes.bodyText || '{}') as {
            current_node?: string
            mapping?: Record<
              string,
              {
                id?: string
                parent?: string | null
                message?: { id?: string; author?: { role?: string }; content?: { parts?: unknown[] } } | null
              }
            >
          }
          if (conv.current_node) parentMessageId = conv.current_node
          if (req.branchAction && conv.mapping && conv.current_node) {
            const chain: Array<{ id: string; parent: string | null; role: string; text: string }> = []
            const visited = new Set<string>()
            let cur: string | null | undefined = conv.current_node
            while (cur && !visited.has(cur)) {
              visited.add(cur)
              const node:
                | {
                    id?: string
                    parent?: string | null
                    message?: { id?: string; author?: { role?: string }; content?: { parts?: unknown[] } } | null
                  }
                | undefined = conv.mapping[cur]
              if (!node) break
              const role = node.message?.author?.role || ''
              const parts: unknown[] = Array.isArray(node.message?.content?.parts) ? node.message!.content!.parts! : []
              const text = parts
                .filter((p: unknown): p is string => typeof p === 'string')
                .join('\n')
                .trim()
              if (role === 'user' || role === 'assistant') {
                chain.push({
                  id: node.message?.id || node.id || cur,
                  parent: node.parent ?? null,
                  role,
                  text,
                })
              }
              cur = node.parent
            }
            chain.reverse()
            const userNodes = chain.filter((n) => n.role === 'user')
            const idx =
              typeof req.sourceRoundIndex === 'number' &&
              req.sourceRoundIndex >= 0 &&
              req.sourceRoundIndex < userNodes.length
                ? req.sourceRoundIndex
                : userNodes.length - 1
            const targetUser =
              (req.sourcePrompt
                ? userNodes.find((n) => n.text === req.sourcePrompt?.trim())
                : undefined) ?? userNodes[idx]
            if (targetUser) {
              if (req.branchAction === 'regenerate') {
                wireAction = 'variant'
                parentMessageId = targetUser.id
              } else if (req.branchAction === 'edit' && targetUser.parent) {
                wireAction = 'next'
                parentMessageId = targetUser.parent
              }
            }
          }
        }
      } catch {
        // Fall back to fresh parentMessageId.
      }
    }

    let uploadedFiles: Array<{ id: string; name: string; mimeType: string; size: number; isImage: boolean }> = []
    let uploadHitSentinel = false
    if (req.attachments.length > 0) {
      try {
        uploadedFiles = await ctx.uploadAttachments(host, req.attachments)
      } catch (err) {
        const msg = (err as Error)?.message || ''
        if (/HTTP (?:400|403|404|418|422|429)\b/.test(msg)) {
          uploadHitSentinel = true
        } else {
          throw err
        }
      }
    }
    const hasImages = uploadedFiles.some((f) => f.isImage)
    const messageContent = hasImages
      ? {
          content_type: 'multimodal_text',
          parts: [
            ...uploadedFiles
              .filter((f) => f.isImage)
              .map((f) => ({
                content_type: 'image_asset_pointer',
                asset_pointer: `file-service://${f.id}`,
                size_bytes: f.size,
              })),
            ...(req.prompt ? [req.prompt] : []),
          ],
        }
      : {
          content_type: 'text',
          parts: [req.prompt],
        }

    const systemHints: string[] = []
    if (webSearch) systemHints.push('search')
    if (deepResearch) systemHints.push('research')
    if (imageGen) systemHints.push('picture_v2')
    if (canvas) systemHints.push('canvas')

    const payload: Record<string, any> = {
      action: wireAction,
      ...(wireAction === 'next'
        ? {
            messages: [
              {
                id: randomUUID(),
                author: { role: 'user' },
                content: messageContent,
                metadata: {
                  ...(uploadedFiles.length
                    ? {
                        attachments: uploadedFiles.map((f) => ({
                          id: f.id,
                          name: f.name,
                          mimeType: f.mimeType,
                          size: f.size,
                        })),
                      }
                    : {}),
                  ...(requestedConnectors.length ? { selected_connectors: requestedConnectors } : {}),
                },
              },
            ],
          }
        : {}),
      parent_message_id: parentMessageId,
      model: ctx.resolveModelSlug(req.model),
      timezone_offset_min: new Date().getTimezoneOffset(),
      history_and_training_disabled: tempChat,
      conversation_mode: matchedGizmoId
        ? { kind: 'gizmo_interaction', gizmo_id: matchedGizmoId }
        : { kind: 'primary_assistant' },
      ...(activeConversationId ? { conversation_id: activeConversationId } : {}),
      ...(systemHints.length ? { system_hints: systemHints } : {}),
      ...(req.effort
        ? { reasoning_effort: req.effort.toLowerCase().replace(/\s+/g, '_') }
        : thinkTool
          ? { reasoning_effort: 'high' }
          : {}),
    }

    const acc = createChatGptWireAccumulator({
      host,
      deepResearch,
      callbacks,
      markChunk: () => tracker.markChunk(),
      getSession: () => session,
      setSession: (next) => {
        session = next
      },
      getConversationId: () => activeConversationId,
      setConversationId: (cid) => {
        activeConversationId = cid
      },
      fetchWithAuthRetry: ctx.fetchWithAuthRetry,
      stageChatGptImage: ctx.stageChatGptImage,
    })

    const executeStream = async (sess: ChatGptSessionCache) => {
      const parser = createSseParser((data) => acc.handleSsePayload(data))
      const slot = await beginVendorSendSlot('chatgpt', req.signal)
      try {
        const meta = await host.streamFetchInSession(
          'chatgpt',
          `${CHATGPT_BACKEND}/conversation`,
          {
            method: 'POST',
            headers: ctx.authHeaders(sess, {
              'content-type': 'application/json',
              accept: 'text/event-stream',
            }),
            body: JSON.stringify(payload),
            timeoutMs: deepResearch ? 900_000 : 180_000,
            onResponseHeaders: () => slot.release(),
          },
          (chunk) => {
            slot.release()
            parser.push(chunk)
          },
          abortController.signal,
        )
        parser.end()
        acc.flushPartialB64()
        return meta
      } finally {
        slot.release()
      }
    }

    callbacks.onStatus('waiting_reply')
    const skipDirectForSentinel =
      uploadHitSentinel || needsOfficialViewForMentions || Date.now() < ctx.getPreferOfficialViewUntil()
    let meta = skipDirectForSentinel
      ? { ok: false, status: 403, statusText: 'Forbidden', url: `${CHATGPT_BACKEND}/conversation`, headers: {} }
      : await executeStream(session)

    if (meta.status === 401 && !acc.getFullText()) {
      ctx.clearSessionCache()
      const refreshed = await ctx.resolveSession(host, true)
      if (!refreshed) {
        throw Object.assign(new Error(CHATGPT_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      session = refreshed
      meta = await executeStream(session)
    }
    tracker.setStatus(meta.status)

    let viewTapStatus: number | undefined
    let interactiveActions: ChatInteractiveAction[] = []
    let nativeSelections: string[] = matchedGizmoId ? [...requestedAtLabels] : []
    let viewImageUrls: string[] = []
    const shouldFallbackToOfficialView =
      !acc.getFullText() &&
      !acc.hasImageActivity() &&
      acc.generatedAssetPointers.size === 0 &&
      ((!meta.ok && SENTINEL_FALLBACK_STATUSES.has(meta.status)) || (meta.ok && !abortController.signal.aborted))
    if (shouldFallbackToOfficialView) {
      if (!meta.ok && !uploadHitSentinel && !needsOfficialViewForMentions) {
        ctx.setPreferOfficialViewUntil(Date.now() + 10 * 60_000)
      }
      usingViewFallback = true
      tracker.markFallback()
      const viewMeta = await ctx.sendViaOfficialView(
        host,
        viewKey,
        { ...req, tools },
        activeConversationId,
        requestedAtLabels,
        abortController.signal,
        acc.handleSsePayload,
        {
          onText: (nextText) => {
            const cur = acc.getFullText()
            if (nextText && nextText !== cur) {
              acc.emitAnswerDelta(computeDelta(cur, nextText))
            }
          },
          onThinking: (nextThinking) => {
            const cur = acc.getThinkingText()
            if (nextThinking && nextThinking !== cur) {
              acc.setThinkingText(nextThinking)
              callbacks.onStatus('thinking', { thinkingText: nextThinking })
            }
          },
          onToolCalls: (nextTools) => {
            if (nextTools.length) {
              acc.toolCalls.length = 0
              acc.toolCalls.push(...nextTools)
              callbacks.onToolCall?.([...acc.toolCalls])
            }
          },
          onUrl: (url) => {
            const cid = extractChatGptConversationId(url)
            if (cid) activeConversationId = cid
            callbacks.onConversationUrl?.(url, cid)
          },
          onStatus: (status) => {
            viewTapStatus = status
            tracker.setStatus(status)
          },
          onImageGen: (patch) => {
            acc.emitImageGenStatus(patch)
          },
          onLiveDomImage: (src, isPartial) => {
            acc.stageLivePreviewSource(src, isPartial ? undefined : 95)
          },
          hasText: () => acc.getFullText().length > 0,
          hasImage: () =>
            acc.hasImageActivity() || acc.generatedAssetPointers.size > 0 || acc.stagedPointerMap.size > 0,
          getTextLength: () => acc.getFullText().length,
        },
      )
      if (viewMeta.confirmedMentions.length) nativeSelections = viewMeta.confirmedMentions
      if (viewMeta.interactiveActions.length) interactiveActions = viewMeta.interactiveActions
      if (viewMeta.imageUrls.length) viewImageUrls = viewMeta.imageUrls
    } else if (!meta.ok && !acc.getFullText() && !acc.hasImageActivity() && acc.generatedAssetPointers.size === 0) {
      if (meta.status === 401) {
        ctx.clearSessionCache()
        throw Object.assign(new Error(CHATGPT_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      throw new Error(`ChatGPT request failed (HTTP ${meta.status})`)
    }

    acc.flushPartialB64()

    for (const tc of acc.toolCalls) {
      if (tc.status === 'running') tc.status = 'done'
    }

    if (acc.pendingImageTasks.length > 0) {
      await Promise.allSettled(acc.pendingImageTasks)
    }

    let fullText = acc.getFullText()
    const thinkingText = acc.getThinkingText()
    let researchState = acc.getResearchState()

    if (acc.generatedAssetPointers.size > 0) {
      const missingPointers: string[] = []
      for (const pointer of acc.generatedAssetPointers) {
        const preStaged = acc.stagedPointerMap.get(pointer)
        if (fullText.includes(pointer) || (preStaged && fullText.includes(preStaged))) continue
        missingPointers.push(`![image](${preStaged || pointer})`)
      }
      if (missingPointers.length) {
        fullText += `${fullText ? '\n\n' : ''}${missingPointers.join('\n\n')}`
      }
    }

    if (fullText.includes('file-service://') || fullText.includes('sediment://')) {
      fullText = await ctx.resolveFileServiceImages(host, fullText, {
        fallbackDomImageUrls: viewImageUrls,
        stagedPointerMap: acc.stagedPointerMap,
        session,
      })
    }

    if (viewImageUrls.length > 0) {
      const stagedMd: string[] = []
      let lastFinalStaged: string | undefined
      for (const imgUrl of viewImageUrls) {
        const alreadyResolved = [...acc.stagedPointerMap.entries()].some(
          ([key, val]) => (key === imgUrl || imgUrl.includes(key)) && fullText.includes(val),
        )
        if (alreadyResolved) continue
        const staged = await ctx.stageChatGptImage(host, imgUrl, session)
        if (staged && !fullText.includes(staged)) {
          stagedMd.push(`![image](${staged})`)
          lastFinalStaged = staged
        }
      }
      if (stagedMd.length) {
        const addition = `${fullText ? '\n\n' : ''}${stagedMd.join('\n\n')}`
        fullText += addition
        callbacks.onChunk(addition, fullText, {
          ...(thinkingText ? { thinkingText } : {}),
          ...(researchState ? { researchState } : {}),
          ...(lastFinalStaged ? { imageGen: { status: 'done', progress: 100, previewUrl: lastFinalStaged } } : {}),
          ...(interactiveActions.length ? { interactiveActions } : {}),
          ...(acc.toolCalls.length ? { toolCalls: [...acc.toolCalls] } : {}),
          ...(acc.citationMap.size ? { citations: [...acc.citationMap.values()] } : {}),
        })
      }
    } else if (acc.hasImageActivity() && fullText.includes('/api/chats-attachments/')) {
      const lastImg = [...acc.stagedPointerMap.values()].at(-1)
      callbacks.onChunk('', fullText, {
        ...(thinkingText ? { thinkingText } : {}),
        ...(researchState ? { researchState } : {}),
        imageGen: { status: 'done', progress: 100, ...(lastImg ? { previewUrl: lastImg } : {}) },
        ...(interactiveActions.length ? { interactiveActions } : {}),
        ...(acc.toolCalls.length ? { toolCalls: [...acc.toolCalls] } : {}),
        ...(acc.citationMap.size ? { citations: [...acc.citationMap.values()] } : {}),
      })
    }

    if (interactiveActions.some((a) => a.kind === 'confirm_research') && researchState?.stage !== 'plan_ready') {
      researchState = {
        ...(researchState ?? {}),
        stage: 'plan_ready',
        canConfirm: true,
        planSummary: fullText.slice(0, 500),
      }
    }

    const activeMessageId = acc.getActiveMessageId()
    if (activeConversationId && activeMessageId) {
      if (ctx.lastNodeByConversation.size > 200) {
        const oldest = ctx.lastNodeByConversation.keys().next().value
        if (oldest) ctx.lastNodeByConversation.delete(oldest)
      }
      ctx.lastNodeByConversation.set(activeConversationId, activeMessageId)
    }
    if (usingViewFallback && viewTapStatus === undefined && fullText) {
      tracker.setStatus(200)
    }
    const metrics = tracker.finish()
    if (usingViewFallback) {
      metrics.endpoint = 'webview-sse'
    }
    ctx.driverState.onMetrics(metrics)

    return {
      fullText,
      currentUrl: buildChatGptUrl(activeConversationId),
      ...(activeConversationId ? { remoteConversationId: activeConversationId } : {}),
      ...(thinkingText ? { thinkingText } : {}),
      ...(researchState ? { researchState } : {}),
      ...(interactiveActions.length ? { interactiveActions } : {}),
      ...(nativeSelections.length ? { nativeSelections } : {}),
      ...(acc.toolCalls.length ? { toolCalls: acc.toolCalls } : {}),
      ...(acc.citationMap.size ? { citations: [...acc.citationMap.values()] } : {}),
      protocolMetrics: metrics,
    }
  } finally {
    req.signal.removeEventListener('abort', onParentAbort)
    ctx.driverState.decrementActiveStreams()
    if (activeStopFn && ctx.driverState.activeStops.get(req.characterId) === activeStopFn) {
      ctx.driverState.activeStops.delete(req.characterId)
    }
  }
}
