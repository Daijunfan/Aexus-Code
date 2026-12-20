import { randomUUID } from 'node:crypto'
import type { ChatsResearchState } from '../../shared/chats'
import { getNativeWebHost } from '../bot-bridge/native-host'
import { archiveReplyImages } from './attachments'
import type { RelayEngineContext } from './relay-context'
import { finalizeRunBuffer, pruneRunBuffers, recordStreamEvent } from './relay-run-buffers'

export async function confirmCharacterResearchImpl(ctx: RelayEngineContext, id: string) {
  const confirm = ctx.researchPlans.get(id)
  if (confirm) return confirm()
  const char = ctx.store.get(id)
  const host = getNativeWebHost()
  if (ctx._useNativeDriver(char.providerId, char.transport) && host) {
    const driver = ctx.nativeDrivers.get(char.providerId)
    if (driver?.confirmResearch) {
      const latestRound = char.rounds.at(-1)
      if (!latestRound) {
        throw Error('当前没有待确认的研究计划。')
      }
      const roundId = latestRound.id
      const originalResearchState = latestRound.researchState
      const runId = `crun_${randomUUID()}`
      const ctrl = new AbortController()
      ctx.activeRuns.set(runId, new Map([[id, ctrl]]))
      ctx.runBuffers.set(runId, {
        runId,
        characterIds: [id],
        status: 'running',
        events: [],
        createdAt: Date.now(),
      })
      pruneRunBuffers(ctx)

      let startedAt = Date.now()
      try {
        await ctx.store.updateRound(id, roundId, {
          status: 'streaming',
          researchState: { ...(originalResearchState ?? {}), stage: 'researching' },
        })
        ctx.emitEvent('chats:changed', { kind: 'character', characterId: id, roundId })
        startedAt = Date.now()
        recordStreamEvent(ctx, runId, {
          runId,
          characterId: id,
          roundId,
          providerId: char.providerId,
          event: 'start',
          timestamp: startedAt,
        })
      } catch (setupErr) {
        ctx.activeRuns.delete(runId)
        finalizeRunBuffer(ctx, runId, ctrl.signal.aborted)
        throw setupErr
      }

      void (async () => {
        let latestText = latestRound.assistantText || ''
        let latestThinking = latestRound.thinkingText
        let latestResearch: ChatsResearchState | undefined = {
          ...(originalResearchState ?? {}),
          stage: 'researching',
        }
        let latestToolCalls = latestRound.toolCalls
        let latestCitations = latestRound.citations
        let enteredDriver = false
        const nativeEntry = {
          driver,
          host,
          remoteConversationId: char.remoteConversationId,
          sessionUrl: char.sessionUrl || undefined,
          signal: ctrl.signal,
        }
        try {
          await ctx._withCharacterLock(id, async () => {
            if (ctrl.signal.aborted) {
              throw Error('Research confirmation aborted')
            }
            enteredDriver = true
            ctx.nativeSending.set(id, nativeEntry)
            try {
              const confirmRes = await driver.confirmResearch!(
                host,
                { characterId: id, sessionUrl: char.sessionUrl, signal: ctrl.signal },
                {
                  onStatus: (phase, extra) => {
                    if (extra?.thinkingText !== undefined) latestThinking = extra.thinkingText
                    if (extra?.researchState) latestResearch = extra.researchState
                    recordStreamEvent(ctx, runId, {
                      runId,
                      characterId: id,
                      roundId,
                      providerId: char.providerId,
                      event: 'status',
                      phase,
                      ...(latestThinking !== undefined ? { thinkingText: latestThinking } : {}),
                      ...(latestResearch ? { researchState: latestResearch } : {}),
                    })
                  },
                  onChunk: (delta, fullText, extra) => {
                    const archived = archiveReplyImages(fullText, ctx.config.attachmentsDir)
                    latestText = archived.text
                    if (extra?.thinkingText !== undefined) latestThinking = extra.thinkingText
                    if (extra?.researchState) latestResearch = extra.researchState
                    if (extra?.toolCalls?.length) latestToolCalls = extra.toolCalls
                    if (extra?.citations?.length) latestCitations = extra.citations
                    recordStreamEvent(ctx, runId, {
                      runId,
                      characterId: id,
                      roundId,
                      providerId: char.providerId,
                      event: 'chunk',
                      delta,
                      fullText: latestText,
                      ...(latestThinking !== undefined ? { thinkingText: latestThinking } : {}),
                      ...(latestResearch ? { researchState: latestResearch } : {}),
                      ...(latestToolCalls?.length ? { toolCalls: latestToolCalls } : {}),
                      ...(latestCitations?.length ? { citations: latestCitations } : {}),
                    })
                  },
                  onToolCall: (toolCalls) => {
                    latestToolCalls = toolCalls
                  },
                  onCitations: (citations) => {
                    latestCitations = citations
                  },
                },
              )
              if (ctrl.signal.aborted || (confirmRes as { aborted?: boolean }).aborted) {
                throw Error(confirmRes.error || 'Research confirmation aborted')
              }
              if (!confirmRes.confirmed) {
                throw Error(confirmRes.error || 'Research confirmation cancelled')
              }
              const res = confirmRes.result
              const archived = archiveReplyImages(res?.fullText || '', ctx.config.attachmentsDir)
              const finalText = archived.text || latestText
              const latencyMs = Date.now() - startedAt
              await ctx.store.updateRound(
                id,
                roundId,
                {
                  status: 'done',
                  assistantText: finalText,
                  ...(res?.thinkingText ?? latestThinking
                    ? { thinkingText: res?.thinkingText ?? latestThinking }
                    : {}),
                  researchState: res?.researchState ?? { stage: 'completed' },
                  ...(res?.toolCalls?.length || latestToolCalls?.length
                    ? { toolCalls: res?.toolCalls?.length ? res.toolCalls : latestToolCalls }
                    : {}),
                  ...(res?.citations?.length || latestCitations?.length
                    ? { citations: res?.citations?.length ? res.citations : latestCitations }
                    : {}),
                  ...(res?.protocolMetrics ? { protocolMetrics: res.protocolMetrics } : {}),
                  sessionUrl: res?.currentUrl || char.sessionUrl || null,
                  latencyMs,
                },
                res?.currentUrl || char.sessionUrl,
              )
              recordStreamEvent(ctx, runId, {
                runId,
                characterId: id,
                roundId,
                providerId: char.providerId,
                event: 'done',
                fullText: finalText,
                currentUrl: res?.currentUrl || char.sessionUrl || '',
                latencyMs,
                researchState: res?.researchState ?? { stage: 'completed' },
              })
              recordStreamEvent(ctx, runId, { runId, event: 'complete', completedCount: 1, failedCount: 0 })
              ctx.emitEvent('chats:changed', { kind: 'character', characterId: id, roundId })
            } finally {
              if (ctx.nativeSending.get(id) === nativeEntry) {
                ctx.nativeSending.delete(id)
              }
            }
          })
        } catch (err) {
          const aborted = ctrl.signal.aborted
          const errMsg = (err as Error)?.message || String(err)
          await ctx.store
            .updateRound(id, roundId, {
              status: aborted ? 'interrupted' : 'error',
              assistantText: latestText,
              ...(!enteredDriver && originalResearchState ? { researchState: originalResearchState } : {}),
              error: errMsg,
            })
            .catch(() => {})
          recordStreamEvent(ctx, runId, {
            runId,
            characterId: id,
            roundId,
            providerId: char.providerId,
            event: 'error',
            error: errMsg,
          })
          recordStreamEvent(ctx, runId, {
            runId,
            event: 'complete',
            completedCount: 0,
            failedCount: 1,
            ...(aborted ? { aborted: true } : {}),
          })
          ctx.emitEvent('chats:changed', { kind: 'character', characterId: id, roundId })
        } finally {
          ctx.activeRuns.delete(runId)
          finalizeRunBuffer(ctx, runId, ctrl.signal.aborted)
        }
      })()
      return { ok: true as const, confirmed: true as const, runId, roundId }
    }
  }
  throw Error('当前没有待确认的研究计划。')
}
