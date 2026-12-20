import fs from 'node:fs/promises'
import {
  replyDocumentsForRound,
  type ChatAttachmentDescriptor,
  type ChatCharacter,
  type ChatCitation,
  type ChatComposerChoice,
  type ChatImageGenState,
  type ChatInteractiveAction,
  type ChatProtocolMetrics,
  type ChatReplyDocument,
  type ChatsResearchState,
  type ChatToolCall,
} from '../../shared/chats'
import { normalizeConnectorKey, resolveProviderMode } from '../../shared/chats-capabilities'
import { getNativeWebHost } from '../bot-bridge/native-host'
import { withProviderSend } from '../bot-bridge/provider-send'
import { computeDelta, validateProviderUrl } from './adapters'
import { archiveReplyImages } from './attachments'
import type { NativeProviderDriver } from './native'
import {
  applyNativeAuthState,
  hydratePendingDeepSeekToken,
  inspectPageWithState,
  isNativeAuthError,
  isNativeChallengeError,
  withNativeAuthAutoSync,
} from './relay-auth'
import { getComposerOptionsImpl } from './relay-composer'
import { isProvisionalChatGPTUrl, sameThread, type ProviderHistoryMessage, type RelayEngineContext } from './relay-context'
import type { ProviderAdapter, ResponseSnapshotResult } from './types'

export type RunCharacterPromptOptions = {
  newChat: boolean
  attachments: ChatAttachmentDescriptor[]
  model?: string
  effort?: string
  providerMode?: string
  tools?: string[]
  connectors?: string[]
  expectedUrl: string
  signal: AbortSignal
  assertRequestAccess?: () => void
  selections?: ChatComposerChoice[]
  branchAction?: 'regenerate' | 'edit'
  sourceRoundIndex?: number
  sourcePrompt?: string
  onNativeSelections?: (labels: string[]) => Promise<void>
  onEffortUnavailable?: (requested: string, applied?: string) => Promise<void>
  rememberSubmittedThread?: (url: string, remoteConversationId?: string) => void
  onStatus: (
    phase: string,
    extra?: {
      thinkingText?: string
      researchState?: ChatsResearchState
      imageGen?: ChatImageGenState
      providerHistoryVerified?: true
    },
  ) => void
  onChunk: (
    delta: string,
    fullText: string,
    extra?: {
      thinkingText?: string
      researchState?: ChatsResearchState
      imageGen?: ChatImageGenState
      toolCalls?: ChatToolCall[]
      citations?: ChatCitation[]
      providerHistoryVerified?: true
    },
  ) => void
  onToolCall?: (toolCalls: ChatToolCall[]) => void
  onCitations?: (citations: ChatCitation[]) => void
}

export type RunCharacterPromptResult = {
  fullText: string
  currentUrl: string
  remoteConversationId?: string
  thinkingText?: string
  researchState?: ChatsResearchState
  interactiveActions?: ChatInteractiveAction[]
  nativeSelections?: string[]
  toolCalls?: ChatToolCall[]
  citations?: ChatCitation[]
  protocolMetrics?: ChatProtocolMetrics
  providerHistoryVerified?: true
  replyDocuments?: ChatReplyDocument[]
}

export async function runCharacterPromptImpl(
  ctx: RelayEngineContext,
  character: ChatCharacter,
  adapter: ProviderAdapter,
  prompt: string,
  opts: RunCharacterPromptOptions,
): Promise<RunCharacterPromptResult> {
  const { signal } = opts
  const host = getNativeWebHost()
  let fallbackToChromeExtension = false
  if (ctx._useNativeDriver(adapter.id, character.transport) && host) {
    ctx._bindAuthListeners()
    const driver = ctx.nativeDrivers.get(adapter.id)! as NativeProviderDriver & { hasRecentChallenge?: () => boolean }
    const canFallbackToChrome =
      character.transport !== 'native_webview' &&
      !character.accountId &&
      Boolean(ctx.extBridge?.connected)
    if (canFallbackToChrome && driver.hasRecentChallenge?.()) {
      fallbackToChromeExtension = true
      opts.onStatus('provider_reconnecting')
    } else {
      if (adapter.id === 'deepseek') {
        await hydratePendingDeepSeekToken(ctx, host, character.id)
      }
      const effectivePrompt = (prompt && prompt.trim()) || (opts.attachments.length > 0 ? '请查看并分析我发送的附件内容。' : '')
      const nativeEntry = {
        driver,
        host,
        remoteConversationId: opts.newChat ? undefined : character.remoteConversationId,
        sessionUrl: opts.expectedUrl || undefined,
        signal,
      }
      ctx.nativeSending.set(character.id, nativeEntry)
      let archivedText = ''
      let archivedDocs: ChatReplyDocument[] = []
      let sawFirstChunk = false
      try {
        const res = await withNativeAuthAutoSync(
          ctx,
          adapter.id,
          () =>
            driver.sendPrompt(
              host,
              {
                characterId: character.id,
                prompt: effectivePrompt,
                attachments: opts.attachments,
                sessionUrl: opts.newChat ? null : (opts.expectedUrl || character.sessionUrl),
                remoteConversationId: opts.newChat ? undefined : character.remoteConversationId,
                newChat: opts.newChat,
                accountId: character.accountId,
                model: opts.model || character.model,
                effort: opts.effort || character.effort,
                providerMode: opts.providerMode || character.providerMode,
                tools: opts.tools ?? character.tools,
                connectors: opts.connectors,
                composerSelections: opts.selections,
                branchAction: opts.branchAction,
                sourceRoundIndex: opts.sourceRoundIndex,
                sourcePrompt: opts.sourcePrompt,
                signal,
              },
              {
                onStatus: (phase, extra) => opts.onStatus(phase, extra),
                onChunk: (delta, fullText, extra) => {
                  sawFirstChunk = true
                  if (fullText.includes('data:image/')) {
                    const saved = archiveReplyImages(fullText, ctx.config.attachmentsDir)
                    const nextDelta = computeDelta(archivedText, saved.text)
                    archivedText = saved.text
                    archivedDocs = saved.documents
                    opts.onChunk(nextDelta, archivedText, extra)
                  } else {
                    archivedText = fullText
                    opts.onChunk(delta, fullText, extra)
                  }
                },
                onToolCall: opts.onToolCall,
                onCitations: opts.onCitations,
                onConversationUrl: (url, remoteConversationId) => {
                  if (remoteConversationId) nativeEntry.remoteConversationId = remoteConversationId
                  if (url) nativeEntry.sessionUrl = url
                  opts.rememberSubmittedThread?.(url, remoteConversationId)
                },
              },
            ),
          () => !sawFirstChunk,
        )
        const finalSaved = res.fullText.includes('data:image/')
          ? archiveReplyImages(res.fullText, ctx.config.attachmentsDir)
          : { text: res.fullText, documents: archivedDocs }
        const mergedDocs = [...(res.replyDocuments ?? []), ...finalSaved.documents]
        applyNativeAuthState(ctx, adapter.id, {
          providerId: adapter.id,
          authenticated: true,
          state: 'ready',
          checkedAt: new Date().toISOString(),
          detail: 'Connected',
        })
        return {
          ...res,
          fullText: finalSaved.text,
          ...(mergedDocs.length ? { replyDocuments: mergedDocs } : {}),
        }
      } catch (nativeErr) {
        const errMsg = String((nativeErr as Error)?.message || nativeErr || '')
        const recoverableByChrome =
          canFallbackToChrome &&
          !sawFirstChunk &&
          !signal.aborted &&
          (isNativeChallengeError(nativeErr) ||
            isNativeAuthError(nativeErr) ||
            /page submission did not start|did not detect message submission|ECONN|network|timeout|ERR_CONNECTION|ERR_PROXY/i.test(errMsg))
        if (recoverableByChrome) {
          fallbackToChromeExtension = true
          opts.onStatus('provider_reconnecting')
        } else {
          throw nativeErr
        }
      } finally {
        ctx.nativeSending.delete(character.id)
      }
    }
  }
  if (character.accountId) throw Error('请在原网页确认所选工作台账号，未发送消息。')
  const target = opts.expectedUrl || adapter.newChatUrl || adapter.url
  const effectiveTransport = fallbackToChromeExtension ? 'chrome_extension' : character.transport
  let page = await ctx.pages.open(character.id, adapter, target, effectiveTransport)
  let info = await inspectPageWithState(ctx, page, adapter, signal)
  if (opts.expectedUrl && !sameThread(info.url, opts.expectedUrl)) throw Error('未打开指定的原会话，已停止发送。')
  if (!info.singleSubmit) throw Error('请更新 Chrome 扩展以启用单次提交。')
  const mode = resolveProviderMode(adapter.id, opts.providerMode || character.providerMode)
  const tools = new Set([...(opts.tools ?? character.tools), ...(mode?.applyTools ?? [])])
  const deepResearch = tools.has('deep_research')
  const selections = [...(opts.selections ?? [])]
  if (opts.connectors?.length) {
    const catalog = await getComposerOptionsImpl(ctx, character.id, '@')
    for (const id of opts.connectors.map(normalizeConnectorKey)) {
      if (selections.some((s) => s.kind === 'app' && normalizeConnectorKey(s.label) === id)) continue
      const app = catalog.find((s) => s.kind === 'app' && normalizeConnectorKey(s.label) === id)
      if (!app) throw Error('请在 @ 菜单同步并选择 ' + id + '，消息尚未发送。')
      selections.push(app)
    }
  }
  const special = adapter.id === 'gemini' ? 'task' : adapter.id === 'grok' ? 'builder' : undefined
  const requested = mode?.applyProviderMode ?? (special && tools.has(special) ? special : 'chat')
  if (special) tools.delete(special)
  if (special && info.surfaceMode !== requested && (requested !== 'chat' || info.surfaceMode === special)) {
    await page('toggleTool', { toolIdOrName: special, enabled: requested === special })
    info = await inspectPageWithState(ctx, page, adapter, signal)
    if (info.surfaceMode !== requested) throw Error('网页没有确认选定的模式，未发送消息。')
    if (opts.expectedUrl && !sameThread(info.url, opts.expectedUrl)) throw Error('切换模式后原会话已改变，未发送消息。')
  }
  const expectedMode = special && info.surfaceMode === requested ? requested : undefined
  const model = opts.model || character.model
  if (model && model !== info.currentModel) await page('switchModel', { modelName: model })
  const effort = opts.effort || character.effort
  const defaultEffort = adapter.id === 'grok' && effort === 'Auto' && !info.currentEffort
  if (effort && !defaultEffort && effort !== info.currentEffort) await page('switchEffort', { effortName: effort })
  for (const tool of tools) await page('toggleTool', { toolIdOrName: tool, enabled: true })
  if (selections.length > 6) throw Error('最多同时选择 6 个网页应用或工具。')
  const files = await Promise.all(
    opts.attachments.map(async ({ name, mimeType, path }) => ({
      name,
      mimeType,
      base64: (await fs.readFile(path)).toString('base64'),
    })),
  )
  const watch = {
    deepResearchEnabled: deepResearch,
    openResearchReport: deepResearch,
    imageGenerationEnabled: tools.has('image'),
  }
  const snapshot = () => page<ResponseSnapshotResult>('responseSnapshot', watch)
  opts.onStatus('staggered_queue')
  let currentUrl = opts.expectedUrl
  const before = await withProviderSend(
    adapter.id,
    async () => {
      const baseline = await snapshot()
      if (baseline.isGenerating || baseline.providerError) {
        throw Error(baseline.providerError || '当前会话仍在生成回复。')
      }
      signal.throwIfAborted()
      opts.assertRequestAccess?.()
      ctx.sending.set(character.id, { page, signal, url: info.url })
      opts.onStatus('submitting')
      const receipt = await page<{ nativeSelections?: string[]; currentUrl?: string }>('injectAndSubmit', {
        prompt,
        files,
        selections,
        singleSubmit: true,
        tools: [...tools],
        expectedMode,
        expectedPageUrl: info.url,
      })
      if (
        receipt.currentUrl &&
        !currentUrl &&
        !isProvisionalChatGPTUrl(receipt.currentUrl) &&
        !sameThread(receipt.currentUrl, adapter.newChatUrl || adapter.url)
      ) {
        currentUrl = validateProviderUrl(adapter, receipt.currentUrl)
        ctx.sending.set(character.id, { page, signal, url: currentUrl })
        opts.rememberSubmittedThread?.(currentUrl)
      }
      if (selections.length) {
        if (receipt.nativeSelections?.length !== selections.length) {
          throw Error('未收到完整的网页应用选择回执。请检查原会话，未自动重发。')
        }
        await opts.onNativeSelections?.(receipt.nativeSelections)
      }
      return baseline
    },
    signal,
  ).catch((error) => {
    ctx.sending.delete(character.id)
    throw error
  })
  const started = Date.now()
  let lastChange = started
  let text = ''
  let rawText = ''
  let replyDocuments: ChatReplyDocument[] = []
  let liveImage: ChatImageGenState | undefined
  let observedNewTurn = false
  let confirmed = false
  let phase = ''
  let revision: string | undefined
  let observed: ResponseSnapshotResult | undefined
  let receiptDeadline = 0
  let reloads = 0
  let planId: string | undefined
  const timeout = deepResearch ? 30 * 60_000 : adapter.totalTimeoutMs ?? 300_000
  try {
    while (Date.now() - started < timeout) {
      signal.throwIfAborted()
      const waitMs =
        !receiptDeadline && text && !observed?.isGenerating
          ? Math.max(100, (adapter.settleDelayMs ?? 1300) - (Date.now() - lastChange))
          : 900
      const response = await page<{
        revision: string
        snapshot?: ResponseSnapshotResult
        patch?: Omit<ResponseSnapshotResult, 'lastText'> & { append: string }
      }>('waitForResponse', { after: revision, waitMs, ...watch }).catch(async (error) => {
        if (error?.code !== 'VIEW_NAVIGATED' || ++reloads > 2) throw error
        signal.throwIfAborted()
        page = await ctx.pages.open(character.id, adapter, undefined, character.transport)
        const reboundInfo = await inspectPageWithState(ctx, page, adapter, signal)
        if (currentUrl && !sameThread(reboundInfo.url, currentUrl)) {
          throw Error('网页已切换会话，已保留原有回复。')
        }
        ctx.sending.set(character.id, { page, signal, url: reboundInfo.url })
        return null
      })
      signal.throwIfAborted()
      if (!response) {
        observed = undefined
        revision = undefined
        receiptDeadline = Date.now() + 12_000
        continue
      }
      if (revision && revision.split(':')[0] !== response.revision.split(':')[0]) {
        receiptDeadline = Date.now() + 12_000
      }
      revision = response.revision
      if (response.snapshot) observed = response.snapshot
      else if (response.patch && observed) {
        const { append, ...next } = response.patch
        observed = { ...next, lastText: observed.lastText + append }
      }
      if (!observed) throw Error('未收到网页响应状态。')
      const snap: ResponseSnapshotResult = observed
      if (snap.providerError) throw Error(snap.providerError)
      const url = validateProviderUrl(adapter, snap.url || (await page<string>('getUrl')))
      if (currentUrl && !sameThread(url, currentUrl)) throw Error('会话已切换，已停止读取。')
      if (receiptDeadline) {
        if (Date.now() > receiptDeadline) throw Error('网页尚未恢复会话记录，已保留原有回复，未重发。')
        if (!snap.lastText && !snap.researchPlanReady) continue
        const history = await page<ProviderHistoryMessage[]>('extractHistory')
        const latest = history[history.length - 1]
        if (!latest || latest.role !== 'assistant') continue
        const lastUser = history.reverse().find((message) => message.role === 'user')
        const normalized = (s: string) => s.trim().replace(/\s+/g, ' ')
        if (
          !lastUser ||
          !prompt.trim() ||
          normalized(lastUser.text) !== normalized(prompt) ||
          url !== (await page('getUrl'))
        ) {
          throw Error('网页已重新加载，未能核对本次提问。已保留原有回复，未重发。')
        }
        receiptDeadline = 0
        lastChange = Date.now()
      }
      if (!isProvisionalChatGPTUrl(url) && !sameThread(url, adapter.newChatUrl || adapter.url)) {
        if (currentUrl !== url) {
          currentUrl = url
          ctx.sending.set(character.id, { page, signal, url })
          opts.rememberSubmittedThread?.(url)
        }
      }
      if (!observedNewTurn && snap.imageGen && before.lastText && snap.count === before.count) continue
      if (!observedNewTurn && (snap.count > before.count || (snap.lastText && snap.lastText !== before.lastText))) {
        observedNewTurn = true
      }
      if (
        snap.researchPlanId &&
        snap.researchPlanId !== before.researchPlanId &&
        snap.researchPlanReady &&
        !confirmed
      ) {
        if (planId !== snap.researchPlanId) {
          planId = snap.researchPlanId
          const expected = planId
          const confirm = async () => {
            if (ctx.researchPlans.get(character.id) !== confirm) throw Error('研究计划已处理或已失效。')
            ctx.researchPlans.delete(character.id)
            const result = await withProviderSend(
              adapter.id,
              async () => {
                opts.assertRequestAccess?.()
                return page<{ confirmed: boolean; label?: string; error?: string }>('confirmResearch', {
                  planId: expected,
                  expectedPageUrl: url,
                  providerId: adapter.id,
                })
              },
              signal,
            )
            if (!result.confirmed) throw Error(result.error || '网页未确认研究计划。')
            confirmed = true
            opts.onStatus('正在启动深度研究…', {
              researchState: { stage: 'researching', title: snap.researchState?.title },
            })
            return result
          }
          ctx.researchPlans.set(character.id, confirm)
          if (deepResearch && observedNewTurn && snap.researchCanAutoStart && !opts.assertRequestAccess) {
            await confirm()
            continue
          }
        }
      } else {
        ctx.researchPlans.delete(character.id)
        planId = undefined
      }
      const imageChanged =
        snap.imageGen?.previewUrl !== liveImage?.previewUrl ||
        snap.imageGen?.progress !== liveImage?.progress ||
        snap.imageGen?.status !== liveImage?.status
      if (imageChanged || (snap.livePhase && snap.livePhase !== phase)) {
        liveImage = snap.imageGen
        phase = snap.livePhase
        opts.onStatus(phase, {
          researchState: snap.researchState,
          thinkingText: snap.thinkingText,
          ...(imageChanged ? { imageGen: liveImage ?? { status: 'done' } } : {}),
        })
      }
      if (observedNewTurn && snap.lastText && snap.lastText !== rawText) {
        rawText = snap.lastText
        const saved = archiveReplyImages(rawText, ctx.config.attachmentsDir)
        const delta = computeDelta(text, saved.text)
        text = saved.text
        replyDocuments = saved.documents
        lastChange = Date.now()
        opts.onChunk(delta, text, { thinkingText: snap.thinkingText, researchState: snap.researchState })
      }
      if (
        text &&
        snap.lastText === rawText &&
        !snap.isGenerating &&
        Date.now() - lastChange >= (adapter.settleDelayMs ?? 1300)
      ) {
        if (adapter.id === 'grok') {
          replyDocuments.push(...replyDocumentsForRound({ sessionUrl: currentUrl, assistantText: text }))
        }
        return {
          fullText: text,
          currentUrl,
          thinkingText: snap.thinkingText,
          replyDocuments,
          researchState: snap.researchState ?? (confirmed ? { stage: 'completed' } : undefined),
        }
      }
      if (!text && !snap.isGenerating && Date.now() - started > (adapter.firstTokenTimeoutMs ?? 45_000)) break
    }
    throw Error('未能确认网页回复，已保存已有内容。请查看原网页，未自动重发。')
  } finally {
    ctx.researchPlans.delete(character.id)
    ctx.sending.delete(character.id)
  }
}
