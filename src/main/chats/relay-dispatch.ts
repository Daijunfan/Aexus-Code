import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { packPromptWithSkills } from '../../shared/bot-skills'
import {
  isRetiredChatProvider,
  type ChatAttachmentDescriptor,
  type ChatCitation,
  type ChatComposerChoice,
  type ChatImageGenState,
  type ChatRound,
  type ChatSkillRef,
  type ChatsResearchState,
  type ChatToolCall,
} from '../../shared/chats'
import { normalizeConnectorKey } from '../../shared/chats-capabilities'
import { discardComposerChoices } from '../bot-bridge/composer-cache'
import { beginVendorSendSlot, canonicalSendVendor, waitForPredecessor } from '../bot-bridge/provider-send'
import { getProviderById } from './adapters'
import { resolveStagedAttachment } from './attachments'
import { isVendorWideBlockingError } from './relay-auth'
import { isProvisionalChatGPTUrl, type RelayEngineContext } from './relay-context'
import { runCharacterPromptImpl, type RunCharacterPromptResult } from './relay-prompt-runner'
import { finalizeRunBuffer, pruneRunBuffers, recordStreamEvent, stopRunImpl } from './relay-run-buffers'
import type { ChatsSendResponse, ChatsSendRunResult } from './types'

export { confirmCharacterResearchImpl } from './relay-research'

export async function triggerRoundActionImpl(
  ctx: RelayEngineContext,
  opts: { characterId: string; roundId: string; actionId: string; label?: string },
) {
  const char = ctx.store.get(opts.characterId)
  const action = char.rounds
    .find((r) => r.id === opts.roundId)
    ?.interactiveActions?.find((a) => a.id === opts.actionId)
  if (action?.disabled || !action?.replyText) throw Error('请在原网页完成此操作。')
  return sendToCharactersImpl(ctx, { characterIds: [char.id], prompt: action.replyText, async: true })
}

export async function regenerateRoundImpl(
  ctx: RelayEngineContext,
  opts: { id: string; roundId?: string; async?: boolean },
): Promise<ChatsSendResponse> {
  const chat = ctx.store.get(opts.id)
  const targetIndex = opts.roundId ? chat.rounds.findIndex((r) => r.id === opts.roundId) : chat.rounds.length - 1
  const target = targetIndex >= 0 ? chat.rounds[targetIndex] : undefined
  if (!target) {
    throw Object.assign(Error('No round available to regenerate.'), { code: 'ROUND_NOT_FOUND', status: 404 })
  }
  return await sendToCharactersImpl(ctx, {
    characterIds: [chat.id],
    prompt: target.prompt,
    attachments: target.attachments?.length ? target.attachments.map((att) => att.id) : undefined,
    model: target.model ?? chat.model,
    effort: target.effort ?? chat.effort,
    providerMode: target.providerMode ?? chat.providerMode,
    tools: target.tools ?? chat.tools,
    connectors: target.connectors ?? chat.connectors,
    composerSelections: target.composerSelections,
    ...(target.skills?.length ? { skills: target.skills } : {}),
    regeneratedFromRoundId: target.id,
    branchAction: 'regenerate',
    sourceRoundIndex: targetIndex,
    sourcePrompt: target.prompt,
    async: Boolean(opts.async),
  })
}

export async function editAndResendRoundImpl(
  ctx: RelayEngineContext,
  opts: { id: string; roundId: string; prompt: string; async?: boolean },
): Promise<ChatsSendResponse> {
  const chat = ctx.store.get(opts.id)
  const targetIndex = chat.rounds.findIndex((r) => r.id === opts.roundId)
  const target = targetIndex >= 0 ? chat.rounds[targetIndex] : undefined
  if (!target) {
    throw Object.assign(Error('Round not found in this conversation.'), { code: 'ROUND_NOT_FOUND', status: 404 })
  }
  return await sendToCharactersImpl(ctx, {
    characterIds: [chat.id],
    prompt: opts.prompt,
    attachments: target.attachments?.length ? target.attachments.map((att) => att.id) : undefined,
    model: target.model ?? chat.model,
    effort: target.effort ?? chat.effort,
    providerMode: target.providerMode ?? chat.providerMode,
    tools: target.tools ?? chat.tools,
    connectors: target.connectors ?? chat.connectors,
    composerSelections: target.composerSelections,
    ...(target.skills?.length ? { skills: target.skills } : {}),
    editedFromRoundId: target.id,
    branchAction: 'edit',
    sourceRoundIndex: targetIndex,
    sourcePrompt: target.prompt,
    async: Boolean(opts.async),
  })
}

export type SendToCharactersOptions = {
  signal?: AbortSignal
  characterIds: string[]
  groupId?: string
  prompt: string
  attachments?: string[]
  newChat?: boolean
  model?: string
  effort?: string
  providerMode?: string
  tools?: string[]
  connectors?: string[]
  composerSelections?: ChatComposerChoice[]
  skills?: ChatSkillRef[]
  editedFromRoundId?: string
  regeneratedFromRoundId?: string
  branchAction?: 'regenerate' | 'edit'
  sourceRoundIndex?: number
  sourcePrompt?: string
  async?: boolean
  request?: Omit<NonNullable<ChatRound['request']>, 'runId'>
  assertRequestAccess?: () => void
}

export async function sendToCharactersImpl(
  ctx: RelayEngineContext,
  opts: SendToCharactersOptions,
): Promise<ChatsSendResponse> {
  opts.signal?.throwIfAborted()
  const uniqueIds = [...new Set(opts.characterIds)]
  if (uniqueIds.length === 0) throw new Error('characterIds must be non-empty')

  if (opts.assertRequestAccess && (opts.connectors?.length || opts.composerSelections?.length)) {
    throw Error('网页应用仅限管理者明确选择。')
  }
  if (opts.request && uniqueIds.length !== 1) throw new Error('A delegated request needs one conversation')
  opts.assertRequestAccess?.()
  const characters = uniqueIds.map((id) => ctx.store.get(id))
  if (characters.some((character) => character.groupId !== opts.groupId)) {
    throw Error('Send to group conversations through their Chats group.')
  }
  if (characters.some((character) => isRetiredChatProvider(character.providerId))) {
    throw new Error('This Web AI provider has been retired from Chats. Existing history is still available.')
  }
  const resolvedAttachments: ChatAttachmentDescriptor[] = []
  for (const ref of opts.attachments ?? []) {
    const staged = resolveStagedAttachment(ref, ctx.config.attachmentsDir)
    const stat = await fs.stat(staged.fullPath)
    resolvedAttachments.push({
      id: staged.id,
      name: staged.name,
      storedName: staged.storedName,
      path: staged.fullPath,
      mimeType: staged.mimeType,
      size: stat.size,
      url: `/api/chats-attachments/${encodeURIComponent(staged.storedName)}`,
      isImage: staged.mimeType.startsWith('image/'),
    })
  }

  const promptText = typeof opts.prompt === 'string' ? opts.prompt : ''
  const attachedSkills = opts.skills?.length ? opts.skills : undefined
  const wirePromptText = attachedSkills?.length ? packPromptWithSkills(promptText, attachedSkills) : promptText
  const selections = opts.composerSelections?.length ? opts.composerSelections : undefined
  if (!promptText.trim() && !resolvedAttachments.length && !attachedSkills?.length) throw Error('Message is empty')
  if (!ctx._isTransportConnected() && characters.some((c) => !ctx._isFixtureProvider(c.providerId))) {
    throw Object.assign(Error('Web conversation unavailable'), { code: 'CHATS_RELAY_OFFLINE' })
  }
  const runId = `crun_${randomUUID()}`
  const roundIds: Record<string, string> = {}
  const persistedRounds: Array<{ characterId: string; roundId: string }> = []
  const runControllers = new Map<string, AbortController>()
  for (const char of characters) {
    runControllers.set(char.id, new AbortController())
  }
  ctx.activeRuns.set(runId, runControllers)
  ctx.runBuffers.set(runId, {
    runId,
    characterIds: uniqueIds,
    status: 'running',
    events: [],
    createdAt: Date.now(),
  })

  pruneRunBuffers(ctx)

  const abortRun = () => stopRunImpl(ctx, { runId })
  if (opts.signal?.aborted) abortRun()
  else opts.signal?.addEventListener('abort', abortRun, { once: true })

  const settleRunState = (aborted: boolean) => {
    opts.signal?.removeEventListener('abort', abortRun)
    ctx.activeRuns.delete(runId)
    try {
      finalizeRunBuffer(ctx, runId, aborted)
    } catch {
      const buf = ctx.runBuffers.get(runId)
      if (buf && buf.status === 'running') {
        buf.status = aborted ? 'aborted' : 'completed'
      }
    }
  }

  try {
    const now = new Date().toISOString()
    for (const char of characters) {
      const retryInPlaceTarget =
        opts.branchAction === 'regenerate' && opts.regeneratedFromRoundId && characters.length === 1
          ? char.rounds.find(
              (r) =>
                r.id === opts.regeneratedFromRoundId &&
                !r.assistantText &&
                (r.status === 'error' || r.status === 'interrupted'),
            )
          : undefined
      const roundId = retryInPlaceTarget ? retryInPlaceTarget.id : `cr_${randomUUID()}`
      roundIds[char.id] = roundId
      if (retryInPlaceTarget) {
        await ctx.store.updateRound(char.id, roundId, {
          prompt: promptText,
          ...(attachedSkills
            ? { skills: attachedSkills, wirePrompt: wirePromptText }
            : { skills: undefined, wirePrompt: undefined }),
          attachments: resolvedAttachments,
          assistantText: '',
          status: 'streaming',
          error: undefined,
          thinkingText: undefined,
          researchState: undefined,
          imageGen: undefined,
          toolCalls: undefined,
          citations: undefined,
          interactiveActions: undefined,
          replyDocuments: undefined,
          latencyMs: undefined,
          ...(char.accountId ? { accountId: char.accountId } : {}),
          ...(char.transport !== 'mac_ax'
            ? {
                model: opts.model || char.model,
                effort: opts.effort || char.effort || undefined,
                providerMode: opts.providerMode || char.providerMode || undefined,
                tools: opts.tools ?? char.tools,
                connectors:
                  !opts.assertRequestAccess && (opts.connectors?.length || char.connectors?.length)
                    ? (opts.connectors ?? char.connectors ?? []).map(normalizeConnectorKey)
                    : undefined,
              }
            : {}),
          ...(selections ? { composerSelections: selections } : {}),
        })
      } else {
        const round: ChatRound = {
          id: roundId,
          prompt: promptText,
          ...(attachedSkills ? { skills: attachedSkills, wirePrompt: wirePromptText } : {}),
          attachments: resolvedAttachments,
          assistantText: '',
          status: 'streaming',
          ...(char.accountId ? { accountId: char.accountId } : {}),
          ...(char.transport !== 'mac_ax'
            ? {
                model: opts.model || char.model,
                ...(opts.effort || char.effort ? { effort: opts.effort || char.effort } : {}),
                ...(opts.providerMode || char.providerMode
                  ? { providerMode: opts.providerMode || char.providerMode }
                  : {}),
                tools: opts.tools ?? char.tools,
                ...(!opts.assertRequestAccess && (opts.connectors?.length || char.connectors?.length)
                  ? { connectors: (opts.connectors ?? char.connectors ?? []).map(normalizeConnectorKey) }
                  : {}),
              }
            : {}),
          ...(selections ? { composerSelections: selections } : {}),
          ...(opts.editedFromRoundId ? { editedFromRoundId: opts.editedFromRoundId } : {}),
          ...(opts.regeneratedFromRoundId ? { regeneratedFromRoundId: opts.regeneratedFromRoundId } : {}),
          ...(opts.groupId ? { groupTurnId: runId } : {}),
          ...(opts.request ? { request: { ...opts.request, runId } } : {}),
          createdAt: now,
          updatedAt: now,
        }
        await ctx.store.appendRound(char.id, round)
      }
      persistedRounds.push({ characterId: char.id, roundId })
    }
    ctx.emitEvent('chats:changed', { kind: 'rounds', characterIds: uniqueIds, runId })
  } catch (setupErr) {
    const aborted = Boolean(opts.signal?.aborted)
    const errMsg = (setupErr as Error)?.message || String(setupErr)
    for (const { characterId, roundId } of persistedRounds) {
      await ctx.store
        .updateRound(characterId, roundId, {
          status: aborted ? 'interrupted' : 'error',
          error: errMsg,
        })
        .catch(() => {})
    }
    settleRunState(aborted)
    throw setupErr
  }

  const executeAll = async (): Promise<ChatsSendRunResult[]> => {
    let completedCount = 0
    let failedCount = 0
    let anyAborted = false
    const sendingByVendor = new Map<string, Promise<void>>()
    const blockedErrorByVendor = new Map<string, string>()

    try {
      const settled = await Promise.allSettled(
      characters.map(async (char): Promise<ChatsSendRunResult> => {
        const roundId = roundIds[char.id]
        const ctrl = runControllers.get(char.id)!
        const startedAt = Date.now()
        const adapter = getProviderById(char.providerId, ctx.adapters)
        const vendorKey = canonicalSendVendor(char.providerId)
        const previous = sendingByVendor.get(vendorKey)

        recordStreamEvent(ctx, runId, {
          runId,
          characterId: char.id,
          roundId,
          providerId: char.providerId,
          event: 'start',
          timestamp: startedAt,
        })
        if (previous) {
          recordStreamEvent(ctx, runId, {
            runId,
            characterId: char.id,
            roundId,
            providerId: char.providerId,
            event: 'status',
            phase: 'staggered_queue',
          })
        }

        if (!adapter) {
          failedCount++
          const errMsg = `未知的 AI 提供商: ${char.providerId}`
          await ctx.store.updateRound(char.id, roundId, { status: 'error', error: errMsg }).catch(() => {})
          recordStreamEvent(ctx, runId, {
            runId,
            characterId: char.id,
            roundId,
            providerId: char.providerId,
            event: 'error',
            error: errMsg,
          })
          return { characterId: char.id, roundId, providerId: char.providerId, ok: false, error: errMsg }
        }

        let admitted = false
        let admitNextRaw!: () => void
        const ready = new Promise<void>((resolve) => {
          admitNextRaw = resolve
        })
        const admitNext = () => {
          if (admitted) return
          admitted = true
          admitNextRaw()
        }
        sendingByVendor.set(vendorKey, previous ? previous.then(() => ready) : ready)
        let saved = 0
        const saveProgress = (assistantText: string) => {
          if (assistantText) admitNext()
          if (!assistantText || Date.now() - saved < 1000) return
          saved = Date.now()
          void ctx.store
            .updateRound(char.id, roundId, { assistantText })
            .catch((error) => ctx.logger.error?.('[Chats progress]', error))
        }
        let latestText = ''
        let latestThinkingText: string | undefined
        let latestResearchState: ChatsResearchState | undefined
        let latestImageGen: ChatImageGenState | undefined
        let latestToolCalls: ChatToolCall[] | undefined
        let latestCitations: ChatCitation[] | undefined
        let submittedThreadUrl: string | undefined
        let submittedRemoteConversationId: string | undefined
        try {
          if (previous) await waitForPredecessor(previous, ctrl.signal)
          const vendorBlocker = blockedErrorByVendor.get(vendorKey)
          if (vendorBlocker) throw Error(vendorBlocker)
          const result = await ctx._withCharacterLock(char.id, async () => {
            if (ctrl.signal.aborted) throw Error('Stopped by user')
            opts.assertRequestAccess?.()
            if (opts.newChat) {
              await ctx.store.update(char.id, { sessionUrl: null, remoteConversationId: null, resetAccess: true })
              discardComposerChoices(ctx.composerScope(char.id))
            }
            const latestChar = ctx.store.get(char.id)
            if (ctx._isFixtureProvider(adapter.id)) {
              const fixtureSlot = await beginVendorSendSlot(char.providerId, ctrl.signal)
              try {
                return (await ctx.fixtureDriver.runPrompt({
                  character: latestChar,
                  prompt: wirePromptText,
                  attachments: resolvedAttachments,
                  newChat: Boolean(opts.newChat),
                  model: opts.model,
                  tools: opts.tools,
                  signal: ctrl.signal,
                  onStatus: (phase) => {
                    fixtureSlot.release()
                    recordStreamEvent(ctx, runId, {
                      runId,
                      characterId: char.id,
                      roundId,
                      providerId: char.providerId,
                      event: 'status',
                      phase,
                    })
                  },
                  onChunk: (delta, fullText) => {
                    fixtureSlot.release()
                    latestText = fullText
                    saveProgress(fullText)
                    recordStreamEvent(ctx, runId, {
                      runId,
                      characterId: char.id,
                      roundId,
                      providerId: char.providerId,
                      event: 'chunk',
                      delta,
                      fullText,
                    })
                  },
                })) as RunCharacterPromptResult
              } finally {
                fixtureSlot.release()
              }
            }

            return await runCharacterPromptImpl(ctx, latestChar, adapter, wirePromptText, {
              newChat: Boolean(opts.newChat || (opts.request && !latestChar.sessionUrl)),
              attachments: resolvedAttachments,
              model: opts.model,
              effort: opts.effort,
              providerMode: opts.providerMode,
              tools: opts.tools,
              connectors: opts.assertRequestAccess ? [] : opts.connectors ?? char.connectors,
              selections,
              branchAction: opts.branchAction,
              sourceRoundIndex: opts.sourceRoundIndex,
              sourcePrompt: opts.sourcePrompt,
              onEffortUnavailable: async (requested, effort) => {
                await ctx.store.updateRound(char.id, roundId, { requestedEffort: requested, effort })
                ctx.emitEvent('chats:changed', { kind: 'character', characterId: char.id, roundId })
              },
              onNativeSelections: async (nativeSelections) => {
                await ctx.store.updateRound(char.id, roundId, { nativeSelections })
                ctx.emitEvent('chats:changed', { kind: 'character', characterId: char.id, roundId })
              },
              rememberSubmittedThread: (url, remoteConversationId) => {
                admitNext()
                if (remoteConversationId && submittedRemoteConversationId !== remoteConversationId) {
                  submittedRemoteConversationId = remoteConversationId
                  void ctx.store.update(char.id, { remoteConversationId }).catch(() => {})
                }
                if (submittedThreadUrl === url || isProvisionalChatGPTUrl(url)) return
                submittedThreadUrl = url
                void ctx.store.updateRound(char.id, roundId, { sessionUrl: url }, url).catch(() => {})
              },
              expectedUrl: opts.newChat ? '' : (latestChar.sessionUrl || ''),
              signal: ctrl.signal,
              assertRequestAccess: opts.assertRequestAccess,
              onStatus: (phase, extra) => {
                if (
                  phase === 'thinking' ||
                  phase === 'streaming' ||
                  phase === 'provider_creating_image' ||
                  phase === 'researching'
                ) {
                  admitNext()
                }
                if (extra?.thinkingText !== undefined) latestThinkingText = extra.thinkingText
                if (extra?.researchState !== undefined) latestResearchState = extra.researchState
                if (extra?.imageGen !== undefined) latestImageGen = extra.imageGen
                const statusImageGen =
                  extra?.imageGen ?? (phase === 'provider_creating_image' ? latestImageGen : undefined)
                recordStreamEvent(ctx, runId, {
                  runId,
                  characterId: char.id,
                  roundId,
                  providerId: char.providerId,
                  event: 'status',
                  phase,
                  ...(latestThinkingText !== undefined ? { thinkingText: latestThinkingText } : {}),
                  ...(latestResearchState ? { researchState: latestResearchState } : {}),
                  ...(statusImageGen ? { imageGen: statusImageGen } : {}),
                })
              },
              onChunk: (delta, fullText, extra) => {
                latestText = fullText
                saveProgress(fullText)
                if (extra?.thinkingText !== undefined) latestThinkingText = extra.thinkingText
                if (extra?.researchState !== undefined) latestResearchState = extra.researchState
                if (extra?.imageGen !== undefined) latestImageGen = extra.imageGen
                if (extra?.toolCalls?.length) latestToolCalls = extra.toolCalls
                if (extra?.citations?.length) latestCitations = extra.citations
                recordStreamEvent(ctx, runId, {
                  runId,
                  characterId: char.id,
                  roundId,
                  providerId: char.providerId,
                  event: 'chunk',
                  delta,
                  fullText,
                  ...(latestThinkingText !== undefined ? { thinkingText: latestThinkingText } : {}),
                  ...(latestResearchState ? { researchState: latestResearchState } : {}),
                  ...(extra?.imageGen ? { imageGen: extra.imageGen } : {}),
                  ...(latestToolCalls?.length ? { toolCalls: latestToolCalls } : {}),
                  ...(latestCitations?.length ? { citations: latestCitations } : {}),
                })
              },
              onToolCall: (toolCalls) => {
                latestToolCalls = toolCalls
                recordStreamEvent(ctx, runId, {
                  runId,
                  characterId: char.id,
                  roundId,
                  providerId: char.providerId,
                  event: 'chunk',
                  delta: '',
                  fullText: latestText,
                  ...(latestThinkingText !== undefined ? { thinkingText: latestThinkingText } : {}),
                  ...(latestResearchState ? { researchState: latestResearchState } : {}),
                  toolCalls: latestToolCalls,
                  ...(latestCitations?.length ? { citations: latestCitations } : {}),
                })
              },
              onCitations: (citations) => {
                latestCitations = citations
                recordStreamEvent(ctx, runId, {
                  runId,
                  characterId: char.id,
                  roundId,
                  providerId: char.providerId,
                  event: 'chunk',
                  delta: '',
                  fullText: latestText,
                  ...(latestThinkingText !== undefined ? { thinkingText: latestThinkingText } : {}),
                  ...(latestResearchState ? { researchState: latestResearchState } : {}),
                  ...(latestToolCalls?.length ? { toolCalls: latestToolCalls } : {}),
                  citations: latestCitations,
                })
              },
            })
          })

          const latencyMs = Date.now() - startedAt
          completedCount++
          const finalThinking = result.thinkingText ?? latestThinkingText
          const finalResearchState = result.researchState ?? latestResearchState
          const finalToolCalls = result.toolCalls?.length ? result.toolCalls : latestToolCalls
          const finalCitations = result.citations?.length ? result.citations : latestCitations
          const finalInteractiveActions = result.interactiveActions?.length ? result.interactiveActions : undefined
          const finalNativeSelections = result.nativeSelections?.length ? result.nativeSelections : undefined
          await ctx.store.updateRound(
            char.id,
            roundId,
            {
              status: 'done',
              assistantText: result.fullText,
              error: undefined,
              imageGen: undefined,
              ...(result.replyDocuments?.length ? { replyDocuments: result.replyDocuments } : {}),
              ...(finalThinking !== undefined ? { thinkingText: finalThinking } : {}),
              ...(finalResearchState ? { researchState: finalResearchState } : {}),
              ...(finalInteractiveActions ? { interactiveActions: finalInteractiveActions } : {}),
              ...(finalNativeSelections ? { nativeSelections: finalNativeSelections } : {}),
              ...(finalToolCalls?.length ? { toolCalls: finalToolCalls } : {}),
              ...(finalCitations?.length ? { citations: finalCitations } : {}),
              ...(result.protocolMetrics ? { protocolMetrics: result.protocolMetrics } : {}),
              sessionUrl: result.currentUrl || null,
              ...(result.providerHistoryVerified ? { providerHistoryVerified: true } : {}),
              latencyMs,
            },
            result.currentUrl || (opts.newChat ? null : char.sessionUrl),
          )
          if (result.remoteConversationId || submittedRemoteConversationId) {
            await ctx.store
              .update(char.id, { remoteConversationId: result.remoteConversationId || submittedRemoteConversationId })
              .catch(() => {})
          }
          recordStreamEvent(ctx, runId, {
            runId,
            characterId: char.id,
            roundId,
            providerId: char.providerId,
            event: 'done',
            fullText: result.fullText,
            currentUrl: result.currentUrl || '',
            latencyMs,
            ...(finalThinking !== undefined ? { thinkingText: finalThinking } : {}),
            ...(finalResearchState ? { researchState: finalResearchState } : {}),
            ...(finalInteractiveActions ? { interactiveActions: finalInteractiveActions } : {}),
            ...(finalNativeSelections ? { nativeSelections: finalNativeSelections } : {}),
            ...(finalToolCalls?.length ? { toolCalls: finalToolCalls } : {}),
            ...(finalCitations?.length ? { citations: finalCitations } : {}),
            ...(result.replyDocuments?.length ? { replyDocuments: result.replyDocuments } : {}),
          })
          ctx.emitEvent('chats:changed', { kind: 'character', characterId: char.id, roundId })
          return {
            characterId: char.id,
            roundId,
            providerId: char.providerId,
            ok: true,
            fullText: result.fullText,
            sessionUrl: result.currentUrl || null,
            latencyMs,
          }
        } catch (err) {
          const aborted = ctrl.signal.aborted
          const errMsg = (err as Error)?.message || String(err)
          if (!aborted && !ctx._isFixtureProvider(adapter.id) && isVendorWideBlockingError(err)) {
            blockedErrorByVendor.set(vendorKey, errMsg)
          }
          if (aborted) anyAborted = true
          failedCount++
          await ctx.store
            .updateRound(
              char.id,
              roundId,
              {
                status: aborted ? 'interrupted' : 'error',
                assistantText: latestText,
                imageGen: undefined,
                ...(latestThinkingText !== undefined ? { thinkingText: latestThinkingText } : {}),
                ...(latestResearchState ? { researchState: latestResearchState } : {}),
                ...(latestToolCalls?.length ? { toolCalls: latestToolCalls } : {}),
                ...(latestCitations?.length ? { citations: latestCitations } : {}),
                error: errMsg,
                ...(submittedThreadUrl ? { sessionUrl: submittedThreadUrl } : {}),
              },
              submittedThreadUrl,
            )
            .catch(() => {})
          recordStreamEvent(ctx, runId, {
            runId,
            characterId: char.id,
            roundId,
            providerId: char.providerId,
            event: 'error',
            error: errMsg,
          })
          ctx.emitEvent('chats:changed', { kind: 'character', characterId: char.id, roundId })
          return {
            characterId: char.id,
            roundId,
            providerId: char.providerId,
            ok: false,
            error: errMsg,
            aborted,
          }
        } finally {
          admitNext()
        }
      }),
    )

    opts.signal?.removeEventListener('abort', abortRun)
    ctx.activeRuns.delete(runId)
    recordStreamEvent(ctx, runId, {
      runId,
      event: 'complete',
      completedCount,
      failedCount,
      ...(anyAborted ? { aborted: true } : {}),
    })

    return settled.map((item, idx) =>
      item.status === 'fulfilled'
        ? item.value
        : {
            characterId: characters[idx].id,
            roundId: roundIds[characters[idx].id],
            providerId: characters[idx].providerId,
            ok: false,
            error: item.reason instanceof Error ? item.reason.message : String(item.reason),
          },
    )
    } finally {
      settleRunState(anyAborted || Boolean(opts.signal?.aborted))
    }
  }

  let runDispatched = false
  try {
    const runPromise = executeAll()
    runDispatched = true
    if (opts.async) {
      void runPromise.catch((err) => {
        ctx.logger.error?.('[chats] Background sendToCharacters failed:', err)
      })
      return { runId, roundIds, results: [] }
    }

    const results = await runPromise
    return { runId, roundIds, results }
  } finally {
    if (!runDispatched) {
      settleRunState(Boolean(opts.signal?.aborted))
    }
  }
}
