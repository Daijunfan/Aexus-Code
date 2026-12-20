import fs from 'node:fs/promises'
import type {
  ChatImageGenState,
  ChatInteractiveAction,
  ChatProtocolMetrics,
  ChatsResearchState,
} from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { beginVendorSendSlot } from '../../bot-bridge/provider-send'
import { sleepWithSignal } from './interactive-action'
import {
  createMetricsTracker,
  createNdjsonParser,
  resolveRequestedConnectors,
  stripRequestedConnectorMentions,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import {
  applySlashSelectionsToTools,
  createWakeSignal,
  detectInteractiveButtonsInNativeView,
} from './webview-helper'
import {
  GROK_AUTH_REQUIRED_MSG,
  GROK_INPUT_SELECTORS,
  GROK_REST,
  GROK_TURN_SELECTORS,
  buildGrokUrl,
  createGrokChallengeError,
  createGrokTurnStreamController,
  grokHeaders,
  isCloudflareChallengeResponse,
  uploadGrokAttachments,
} from './grok-protocol'
import {
  buildGrokClickMentionScript,
  buildGrokPollViewSnapshotScript,
  buildGrokPrepareViewScript,
  buildGrokRemoveTrailingDraftScript,
  buildGrokStopViewScript,
  buildGrokSubmitViewScript,
  type GrokPrepareViewResult,
  type GrokViewPollSnapshot,
} from './grok-view-scripts'

export type GrokSendDriverContext = {
  host: NativeWebHost
  viewKey: string
  req: NativeSendRequest
  callbacks: NativeSendCallbacks
  remoteConnectorIds: ReadonlyMap<string, string>
  documentDownloadUrls: Map<string, string>
  activeStops: Map<string, () => Promise<void>>
  resolveModelId: (requested?: string) => string
  isPreferOfficialViewActive: () => boolean
  setPreferOfficialViewUntil: (untilMs: number) => void
  markChallenge: () => void
  clearChallenge: () => void
  incrementActiveStreams: () => void
  decrementActiveStreams: () => void
  recordMetrics: (metrics: ChatProtocolMetrics) => void
}

async function sendGrokViaOfficialView(opts: {
  host: NativeWebHost
  viewKey: string
  req: NativeSendRequest
  conversationId: string | undefined
  connectors: string[]
  signal: AbortSignal
  markChallenge: () => void
  clearChallenge: () => void
  onNdjsonObj: (obj: Record<string, any>) => void
  sink: {
    onText: (text: string) => void
    onUrl: (url: string) => void
    onStatus?: (status: number) => void
    onImageGen?: (patch: Partial<ChatImageGenState>) => void
    onLiveDomImage?: (src: string) => void
    hasText: () => boolean
    hasImage?: () => boolean
  }
}): Promise<{ confirmedMentions: string[]; interactiveActions: ChatInteractiveAction[]; imageUrls: string[] }> {
  const { host, viewKey, req, conversationId, connectors, signal, markChallenge, clearChallenge, onNdjsonObj, sink } = opts
  if (signal.aborted) throw new Error('Stopped by user')

  const targetUrl = buildGrokUrl(conversationId)
  await host.ensureView(viewKey, 'grok', targetUrl)
  if (signal.aborted) throw new Error('Stopped by user')

  let streamFinished = false
  let receivedStreamChunks = false
  let lastStreamActivityAt = 0
  let lastTapStatus: number | undefined
  let activeChunkReqId: string | undefined
  const wake = createWakeSignal()
  const tapParser = createNdjsonParser((obj) => {
    receivedStreamChunks = true
    lastStreamActivityAt = Date.now()
    onNdjsonObj(obj)
  })

  const removeTap = await host.installNetworkTap(
    viewKey,
    { urlPatterns: ['/rest/app-chat/conversations/new', '/responses'], methods: ['POST'] },
    (ev) => {
      const piece = ev.chunk || ev.bodySnippet
      if (ev.kind === 'response' && ev.status) {
        lastTapStatus = ev.status
        sink.onStatus?.(ev.status)
        wake.wake()
      } else if (ev.kind === 'chunk' && typeof piece === 'string' && piece) {
        if (ev.requestId) activeChunkReqId = ev.requestId
        streamFinished = false
        lastStreamActivityAt = Date.now()
        tapParser.push(piece)
        wake.wake()
      } else if (ev.kind === 'finished' || ev.kind === 'failed' || ev.kind === 'error') {
        if (activeChunkReqId) {
          if (ev.requestId && ev.requestId !== activeChunkReqId) return
        } else if (ev.requestId && !ev.requestId.startsWith('ft_') && !ev.requestId.startsWith('xhr_')) {
          return
        }
        tapParser.end()
        streamFinished = true
        wake.wake()
      }
    },
  )

  try {
    const stagedFiles = await Promise.all(
      req.attachments.map(async (item) => ({
        name: item.name,
        mimeType: item.mimeType || 'application/octet-stream',
        base64: (await fs.readFile(item.path)).toString('base64'),
      })),
    )
    const nativeSkills = Array.isArray(req.composerSelections)
      ? req.composerSelections
          .filter((sel) => sel?.trigger === '@' && sel.kind === 'skill' && typeof sel.label === 'string' && sel.label.trim())
          .map((sel) => sel.label.trim())
      : []

    const prepared = await host.executeInView<GrokPrepareViewResult>(
      viewKey,
      buildGrokPrepareViewScript({
        wantModel: req.model || '',
        wantEffort: req.effort || '',
        wantBuilder: /^(?:builder|build|grok_builder)$/i.test(String(req.providerMode || '').trim()),
        wantTools: req.tools ?? [],
        connectors,
        nativeSkills,
        files: stagedFiles,
      }),
    )
    if (!prepared?.ok) {
      if (prepared?.challengeRequired) {
        markChallenge()
        throw createGrokChallengeError()
      }
      if (prepared?.authRequired) {
        throw Object.assign(new Error(GROK_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      throw new Error(prepared?.error || 'Failed to prepare Grok in-app session.')
    }

    const grokInputSelector = GROK_INPUT_SELECTORS.join(', ')
    const activatedViaMenu = new Set<string>((prepared.activatedViaMenu ?? []).filter(Boolean))
    const pickedViaAt: string[] = []
    const pendingAtConnectors = connectors.filter((c) => !activatedViaMenu.has(c))

    if (pendingAtConnectors.length > 0 && typeof host.replaceFocusedTextInView === 'function') {
      const tryClickGrokMention = async (label: string): Promise<boolean> =>
        Boolean(await host.executeInView<boolean>(viewKey, buildGrokClickMentionScript(label)))

      const removeTrailingGrokDraft = async (suffix: string): Promise<boolean> =>
        Boolean(
          await host
            .executeInView<boolean>(viewKey, buildGrokRemoveTrailingDraftScript(grokInputSelector, suffix))
            .catch(() => false),
        )

      for (const label of pendingAtConnectors) {
        if (signal.aborted) throw new Error('Stopped by user')
        const append = pickedViaAt.length > 0
        await host.replaceFocusedTextInView(viewKey, append ? ' @' : '@', grokInputSelector, { append })
        if (await sleepWithSignal(180, signal)) throw new Error('Stopped by user')
        await host.replaceFocusedTextInView(viewKey, label, grokInputSelector, { append: true })
        let picked = await tryClickGrokMention(label)
        let lastToken = `@${label}`
        if (!picked && /[-_]/.test(label)) {
          const prefix = label.split(/[-_]/)[0] || label
          if (append) {
            await removeTrailingGrokDraft(`@${label}`)
            await host.replaceFocusedTextInView(viewKey, ` @${prefix}`, grokInputSelector, { append: true })
          } else {
            await host.replaceFocusedTextInView(viewKey, `@${prefix}`, grokInputSelector)
          }
          lastToken = `@${prefix}`
          picked = await tryClickGrokMention(label)
        }
        if (picked) {
          pickedViaAt.push(label)
        } else {
          if (typeof host.pressKeyInView === 'function') {
            await host.pressKeyInView(viewKey, 'Escape', grokInputSelector).catch(() => {})
          }
          if (append) {
            await removeTrailingGrokDraft(lastToken)
          } else {
            await host.replaceFocusedTextInView(viewKey, '', grokInputSelector)
          }
        }
      }
    }

    const confirmedMentions = [...new Set([...activatedViaMenu, ...pickedViaAt])]
    const strippedBody = stripRequestedConnectorMentions(req.prompt, confirmedMentions)
    const unconfirmedMentions = connectors
      .filter((c) => !confirmedMentions.includes(c) && !strippedBody.toLowerCase().includes(`@${c.toLowerCase()}`))
      .map((c) => `@${c}`)
      .join(' ')
    const finalPrompt = unconfirmedMentions ? `${unconfirmedMentions} ${strippedBody}`.trim() : strippedBody
    const hasBoundMentions = pickedViaAt.length > 0

    if (typeof host.replaceFocusedTextInView === 'function') {
      if (hasBoundMentions) {
        await host.replaceFocusedTextInView(viewKey, ` ${finalPrompt}`, grokInputSelector, { append: true })
      } else {
        await host.replaceFocusedTextInView(viewKey, finalPrompt, grokInputSelector)
      }
    }

    if (signal.aborted) throw new Error('Stopped by user')
    const grokViewSlot = await beginVendorSendSlot('grok', signal, { maxHoldMs: 4500 })
    let submitted: { ok: boolean; error?: string; url?: string } | undefined
    try {
      submitted = await host.executeInView<{ ok: boolean; error?: string; url?: string }>(
        viewKey,
        buildGrokSubmitViewScript(finalPrompt, hasBoundMentions),
      )
    } finally {
      grokViewSlot.release()
    }
    if (!submitted?.ok) {
      throw new Error(submitted?.error || 'Grok in-app submission failed.')
    }
    clearChallenge()
    const beforeCount = prepared.beforeCount ?? 0
    const beforeImgCount = prepared.beforeImgCount ?? 0
    const pollScript = buildGrokPollViewSnapshotScript(beforeCount, beforeImgCount)

    const deadline = Date.now() + 180_000
    const noActivityDeadline = Date.now() + 35_000
    let quietTicks = 0
    let lastObserved = ''
    let imageGenStartedAt = 0
    const capturedDomImages = new Set<string>()
    const seenDomFrameKeys = new Set<string>()

    while (!signal.aborted && Date.now() < deadline) {
      await wake.wait(150, signal)
      if (signal.aborted) break

      if (lastTapStatus === 401 && !sink.hasText() && !lastObserved) {
        throw Object.assign(new Error(GROK_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }

      let snap: GrokViewPollSnapshot | null = null
      try {
        snap = await host.executeInView<GrokViewPollSnapshot>(viewKey, pollScript)
      } catch {
        // Transient execution error during SPA navigation (/ -> /c/<id>); keep polling.
        continue
      }
      if (signal.aborted) break
      if (snap?.challenge) {
        markChallenge()
        throw createGrokChallengeError()
      }
      if (snap?.loginWall && !sink.hasText() && !lastObserved) {
        throw Object.assign(new Error(GROK_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      if (snap?.url && snap.url !== targetUrl) sink.onUrl(snap.url)
      if (snap?.imageGenerating) {
        if (!imageGenStartedAt) imageGenStartedAt = Date.now()
        const estProgress = Math.min(82, Math.max(10, Math.round(((Date.now() - imageGenStartedAt) / 18_000) * 80)))
        sink.onImageGen?.({ status: capturedDomImages.size > 0 ? 'partial' : 'generating', progress: estProgress })
        quietTicks = 0
      }
      if (snap?.liveImages?.length) {
        for (const frame of snap.liveImages) {
          capturedDomImages.add(frame.src)
          if (!seenDomFrameKeys.has(frame.key)) {
            seenDomFrameKeys.add(frame.key)
            quietTicks = 0
            sink.onLiveDomImage?.(frame.src)
          }
        }
      }
      const hasAnyOutput = Boolean(lastObserved || sink.hasText() || sink.hasImage?.() || capturedDomImages.size > 0)
      const streamRecentlyActive = lastStreamActivityAt > 0 && Date.now() - lastStreamActivityAt < 2_500
      if (streamRecentlyActive) {
        quietTicks = 0
      }
      if (streamFinished && receivedStreamChunks && hasAnyOutput && !snap?.generating && !snap?.imageGenerating) {
        break
      }
      if (streamFinished && !hasAnyOutput && lastTapStatus && lastTapStatus >= 400) {
        if (lastTapStatus === 403) {
          markChallenge()
          throw createGrokChallengeError()
        }
        throw new Error(`Grok request failed (HTTP ${lastTapStatus})`)
      }
      if ((!receivedStreamChunks || !sink.hasText()) && snap && snap.count > beforeCount && snap.text && snap.text !== lastObserved) {
        lastObserved = snap.text
        quietTicks = 0
        sink.onText(snap.text)
      } else if (hasAnyOutput && !snap?.generating && !snap?.imageGenerating && !streamRecentlyActive) {
        quietTicks += 1
        if (streamFinished || quietTicks >= 6) break
      } else if (!hasAnyOutput && !snap?.generating && !snap?.imageGenerating && !receivedStreamChunks && Date.now() > noActivityDeadline) {
        break
      }
    }

    if (signal.aborted) throw new Error('Stopped by user')
    if (!lastObserved && !sink.hasText() && !sink.hasImage?.() && capturedDomImages.size === 0) {
      throw new Error('Grok returned no reply. Check sign-in status and try again.')
    }
    const interactiveActions = await detectInteractiveButtonsInNativeView(host, viewKey, {
      turnSelectors: GROK_TURN_SELECTORS,
    }).catch(() => [])
    return {
      confirmedMentions,
      interactiveActions,
      imageUrls: [...capturedDomImages],
    }
  } finally {
    removeTap()
  }
}

export async function runGrokSendPrompt(ctx: GrokSendDriverContext): Promise<NativeSendResult> {
  const { host, viewKey, req, callbacks } = ctx
  const initialConversationId = req.newChat
    ? undefined
    : req.remoteConversationId || (req.sessionUrl ? /\/c\/([a-zA-Z0-9_-]{8,})/.exec(req.sessionUrl)?.[1] : undefined)
  const endpoint = initialConversationId
    ? `${GROK_REST}/app-chat/conversations/${encodeURIComponent(initialConversationId)}/responses`
    : `${GROK_REST}/app-chat/conversations/new`

  const tracker = createMetricsTracker('grok-rest-ndjson', endpoint)
  ctx.incrementActiveStreams()

  const requestedConnectors = resolveRequestedConnectors(req.prompt, req.connectors, req.composerSelections)
  const wireConnectorIds = requestedConnectors.map(
    (c) => ctx.remoteConnectorIds.get(c.toLowerCase()) || c,
  )
  const nativeGrokSkills = Array.isArray(req.composerSelections)
    ? req.composerSelections
        .filter((sel) => sel?.trigger === '@' && sel.kind === 'skill' && typeof sel.label === 'string' && sel.label.trim())
        .map((sel) => sel.label.trim())
    : []
  const hasComposerAtApps =
    Array.isArray(req.composerSelections) &&
    req.composerSelections.some((sel) => sel?.trigger === '@' && sel.kind === 'app' && typeof sel.label === 'string' && sel.label.trim())
  const tools = applySlashSelectionsToTools(req.tools, req.composerSelections)
  const providerModeLower = String(req.providerMode || '').trim().toLowerCase()
  const isBuilderMode = providerModeLower === 'builder' || providerModeLower === 'build' || providerModeLower === 'grok_builder'
  const requiresOfficialView = isBuilderMode || nativeGrokSkills.length > 0 || hasComposerAtApps
  const effortLower = (req.effort || '').toLowerCase()
  const isThinking = tools.includes('think') || effortLower === 'think' || effortLower === 'high'
  const isDeepSearch =
    tools.includes('deep_research') || effortLower === 'deep_search' || effortLower === 'deepsearch'
  const isDeeperSearch = effortLower === 'deeper_search' || effortLower === 'deepersearch'
  const temporary = tools.includes('temp_chat')
  const initialResearchState: ChatsResearchState | undefined =
    isDeepSearch || isDeeperSearch ? { stage: 'researching' } : undefined

  const streamCtrl = createGrokTurnStreamController({
    host,
    initialConversationId,
    initialResearchState,
    tracker,
    callbacks,
    documentDownloadUrls: ctx.documentDownloadUrls,
  })

  let usingViewFallback = false
  const abortController = new AbortController()
  const onParentAbort = () => abortController.abort(req.signal.reason)
  if (req.signal.aborted) abortController.abort(req.signal.reason)
  else req.signal.addEventListener('abort', onParentAbort, { once: true })

  const stopFn = async () => {
    abortController.abort(new Error('Stopped by user'))
    if (usingViewFallback) {
      await host.executeInView(viewKey, buildGrokStopViewScript()).catch(() => {})
    }
  }
  ctx.activeStops.set(req.characterId, stopFn)

  try {
    if (abortController.signal.aborted) {
      tracker.setError('ABORTED')
      throw new Error('Stopped by user')
    }

    let fileAttachmentIds: string[] = []
    let imageAttachmentIds: string[] = []
    let uploadHitFallback = false
    if (req.attachments.length > 0) {
      try {
        const uploaded = await uploadGrokAttachments(host, req.attachments, {
          onChallenge: ctx.markChallenge,
          onClearChallenge: ctx.clearChallenge,
        })
        fileAttachmentIds = uploaded.fileAttachmentIds
        imageAttachmentIds = uploaded.imageAttachmentIds
      } catch (err) {
        if ((err as any)?.code === 'NATIVE_CHALLENGE_REQUIRED') {
          tracker.setError('NATIVE_CHALLENGE_REQUIRED')
          throw err
        }
        const msg = (err as Error)?.message || ''
        if (/HTTP (?:400|403|429)\b/.test(msg)) {
          uploadHitFallback = true
        } else {
          throw err
        }
      }
    }

    const explicitImageGen = tools.includes('image')
    const payload: Record<string, any> = {
      temporary,
      modelName: ctx.resolveModelId(req.model),
      message: req.prompt,
      fileAttachments: fileAttachmentIds,
      imageAttachments: imageAttachmentIds,
      disableSearch: false,
      enableImageGeneration: true,
      returnImageBytes: false,
      enableImageStreaming: true,
      imageGenerationCount: 2,
      forceConcise: false,
      toolOverrides: {
        ...(explicitImageGen ? { imageGen: true } : {}),
        ...(wireConnectorIds.length ? { connectors: wireConnectorIds, mcpServers: wireConnectorIds } : {}),
      },
      enableSideBySide: false,
      sendFinalMetadata: true,
      isReasoning: isThinking,
      deepsearchPreset: isDeeperSearch ? 'deeper' : isDeepSearch ? 'default' : '',
      ...(wireConnectorIds.length ? { connectorIds: wireConnectorIds } : {}),
    }

    const parser = createNdjsonParser(streamCtrl.handleObject)
    let rawErrorBody = ''
    callbacks.onStatus('waiting_reply')
    const preferOfficialView = ctx.isPreferOfficialViewActive()

    const meta =
      uploadHitFallback || requiresOfficialView || preferOfficialView
        ? {
            ok: false,
            status: 403,
            statusText: isBuilderMode
              ? 'Builder View Route'
              : nativeGrokSkills.length > 0
                ? 'Native Skill View Route'
                : preferOfficialView
                  ? 'Preferred Official View Route'
                  : 'Forbidden',
            url: endpoint,
            headers: {},
            errorBodyText: '',
          }
        : await (async () => {
            const slot = await beginVendorSendSlot('grok', abortController.signal)
            try {
              return await host.streamFetchInSession(
                'grok',
                endpoint,
                {
                  method: 'POST',
                  headers: grokHeaders({
                    'content-type': 'application/json',
                    accept: 'application/x-ndjson, text/event-stream, application/json',
                  }),
                  body: JSON.stringify(payload),
                  timeoutMs: isDeepSearch || isDeeperSearch ? 900_000 : 180_000,
                  onResponseHeaders: () => slot.release(),
                },
                (chunk) => {
                  slot.release()
                  if (!streamCtrl.hasText() && rawErrorBody.length < 4096) {
                    rawErrorBody += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
                  }
                  parser.push(chunk)
                },
                abortController.signal,
              )
            } finally {
              slot.release()
            }
          })()
    parser.end()
    tracker.setStatus(meta.status)

    if (abortController.signal.aborted) {
      tracker.setError('ABORTED')
      throw new Error('Stopped by user')
    }

    const errBodySnippet = rawErrorBody || meta.errorBodyText || ''
    if (
      !meta.ok &&
      !streamCtrl.hasText() &&
      !streamCtrl.hasGeneratedImage() &&
      isCloudflareChallengeResponse(meta.status, meta.headers, errBodySnippet)
    ) {
      ctx.markChallenge()
      tracker.setError('NATIVE_CHALLENGE_REQUIRED')
      throw createGrokChallengeError()
    }
    if (meta.ok) {
      ctx.clearChallenge()
    }

    let viewTapStatus: number | undefined
    let interactiveActions: ChatInteractiveAction[] = []
    let nativeSelections: string[] = [...requestedConnectors, ...nativeGrokSkills]
    let viewDomImageUrls: string[] = []
    const shouldFallbackToView =
      requiresOfficialView ||
      preferOfficialView ||
      (!meta.ok &&
        !streamCtrl.hasText() &&
        !streamCtrl.hasGeneratedImage() &&
        (meta.status === 400 ||
          meta.status === 403 ||
          meta.status === 404 ||
          meta.status === 418 ||
          meta.status === 422 ||
          meta.status === 429 ||
          meta.status >= 500))

    if (shouldFallbackToView) {
      usingViewFallback = true
      tracker.markFallback()
      const viewMeta = await sendGrokViaOfficialView({
        host,
        viewKey,
        req: { ...req, tools },
        conversationId: streamCtrl.getConversationId(),
        connectors: requestedConnectors,
        signal: abortController.signal,
        markChallenge: ctx.markChallenge,
        clearChallenge: ctx.clearChallenge,
        onNdjsonObj: streamCtrl.handleObject,
        sink: {
          onText: streamCtrl.applyDomText,
          onUrl: streamCtrl.onViewUrl,
          onStatus: (status) => {
            viewTapStatus = status
            tracker.setStatus(status)
          },
          onImageGen: streamCtrl.emitImageGenPatch,
          onLiveDomImage: streamCtrl.onLiveDomImage,
          hasText: streamCtrl.hasText,
          hasImage: () => streamCtrl.hasGeneratedImage() || viewDomImageUrls.length > 0,
        },
      })
      if (!preferOfficialView && (meta.status === 403 || meta.status === 400 || meta.status === 418)) {
        ctx.setPreferOfficialViewUntil(Date.now() + 10 * 60_000)
      }
      if (viewMeta.interactiveActions.length) interactiveActions = viewMeta.interactiveActions
      if (viewMeta.confirmedMentions.length) nativeSelections = viewMeta.confirmedMentions
      if (viewMeta.imageUrls.length) {
        viewDomImageUrls = viewMeta.imageUrls
        streamCtrl.addViewDomImages(viewMeta.imageUrls)
      }
    } else if (!meta.ok && !streamCtrl.hasText() && !streamCtrl.hasGeneratedImage()) {
      if (meta.status === 401) {
        throw Object.assign(new Error(GROK_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      throw new Error(`Grok request failed (HTTP ${meta.status})`)
    } else if (meta.ok && !streamCtrl.hasText() && !streamCtrl.hasGeneratedImage() && streamCtrl.getStreamErrorMsg()) {
      const streamErrorMsg = streamCtrl.getStreamErrorMsg()
      if (/unauthorized|unauthenticated|sign[- ]?in|login/i.test(streamErrorMsg)) {
        throw Object.assign(new Error(GROK_AUTH_REQUIRED_MSG), {
          code: 'NATIVE_AUTH_REQUIRED',
          status: 401,
        })
      }
      throw new Error(`Grok returned error: ${streamErrorMsg}`)
    }

    await streamCtrl.finalize()

    const fullText = streamCtrl.getFullText()
    if (usingViewFallback && viewTapStatus === undefined && fullText) {
      tracker.setStatus(200)
    }
    const metrics = tracker.finish()
    if (usingViewFallback) {
      metrics.endpoint = 'webview-ndjson'
    }
    ctx.recordMetrics(metrics)

    const activeConversationId = streamCtrl.getConversationId()
    const thinkingText = streamCtrl.getThinkingText()
    const researchState = streamCtrl.getResearchState()
    const toolCalls = streamCtrl.getToolCalls()
    const citations = streamCtrl.getCitations()
    const replyDocuments = streamCtrl.getReplyDocuments()

    return {
      fullText,
      currentUrl: buildGrokUrl(activeConversationId),
      ...(activeConversationId ? { remoteConversationId: activeConversationId } : {}),
      ...(thinkingText ? { thinkingText } : {}),
      ...(researchState ? { researchState } : {}),
      ...(interactiveActions.length ? { interactiveActions } : {}),
      ...(nativeSelections.length ? { nativeSelections } : {}),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(citations.length ? { citations } : {}),
      ...(replyDocuments.length ? { replyDocuments } : {}),
      protocolMetrics: metrics,
    }
  } catch (err) {
    tracker.setError(err instanceof Error ? err.message : String(err))
    ctx.recordMetrics(tracker.finish())
    throw err
  } finally {
    req.signal.removeEventListener('abort', onParentAbort)
    ctx.decrementActiveStreams()
    if (ctx.activeStops.get(req.characterId) === stopFn) {
      ctx.activeStops.delete(req.characterId)
    }
  }
}
