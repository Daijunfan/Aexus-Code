import { validateDelegation } from '../authorization'
import type { Delegation } from '../../shared/management'
import type { ScheduledAction } from '../../shared/scheduler'
import { ensureChannelContent, refreshChannelSummaries } from '../channel-content'
import { channelStorageSettings, waitForChannelStorageCollectorOnline } from '../channel-storage-transport'
import { dispatchPool } from '../dispatch-pool'
import { catalogReadOnly } from '../chat-group-store'
import { readStoreReadOnly } from '../store'
import { transcriptItemsReadOnly } from '../transcripts'
import {
  startSession,
  getLive,
  sessionInfo,
  reserveEmployee,
  onSessionEvent,
  sendMessage,
  setPlanMode,
  setFastMode,
  setModel,
  setEffort,
  setThinking,
  closeSession,
} from '../sessions'

const REFERENCES_CHANNEL_RE =
  /\bnc_[0-9a-z_-]{4,}\b|\bchannel(?:\.|\s+)(?:fetch-text|fetch-images|search|sources|context|posts|timeline|post|save)\b|\bfetch(?:img)?_cst\.py\b/i
const ABORT_CLOSE_GRACE_MS = 2000

function createAbortRace(signal: AbortSignal): { promise: Promise<never>; cleanup: () => void } {
  if (signal.aborted) {
    return {
      promise: Promise.reject(signal.reason ?? new Error('Aborted')),
      cleanup: () => {},
    }
  }
  let onAbort = () => {}
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('Aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return {
    promise,
    cleanup: () => signal.removeEventListener('abort', onAbort),
  }
}

async function raceWithAbort<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  signal.throwIfAborted()
  void work.catch(() => {})
  const race = createAbortRace(signal)
  try {
    return await Promise.race([work, race.promise])
  } finally {
    race.cleanup()
  }
}

async function closeSessionBounded(sessionId: string, graceMs = ABORT_CLOSE_GRACE_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      closeSession(sessionId).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function warmChannelStorageForScheduledAction(action: ScheduledAction, signal: AbortSignal): Promise<void> {
  if (!channelStorageSettings()) return
  if (!action.channelId && !REFERENCES_CHANNEL_RE.test(action.prompt)) return
  const online = await raceWithAbort(signal, waitForChannelStorageCollectorOnline(signal, 35000))
  signal.throwIfAborted()
  if (!online) return
  await raceWithAbort(signal, ensureChannelContent().catch(() => {}))
  signal.throwIfAborted()
  await raceWithAbort(signal, refreshChannelSummaries(true).catch(() => {}))
}

export type ScheduledTaskOutcome = {
  sessionId?: string
  messageId?: string
  digest?: string
  fullText?: string
}

function extractTurnDigest(employeeId: string, previousAssistantId?: string): Omit<ScheduledTaskOutcome, 'sessionId'> {
  try {
    const items = transcriptItemsReadOnly(employeeId)
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]
      if (item.role === 'user') break
      if (item.role !== 'assistant') continue
      if (previousAssistantId && item.id === previousAssistantId) break
      const text = item.blocks.filter((b) => b.kind === 'text')
      const tagged = text.some((b) => b.phase)
      const rawText = text
        .filter((b) => !tagged || b.phase === 'final_answer')
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join('\n\n')
      if (!rawText && tagged) return {}
      if (!rawText) continue
      const chars = Array.from(rawText)
      const digest = chars.length > 1600 ? chars.slice(0, 1600).join('').trimEnd() + '…' : rawText
      return { messageId: item.id, digest, fullText: rawText }
    }
  } catch {
    /* ignore transcript inspection failure */
  }
  return {}
}

/** A scheduled turn uses the employee's one conversation and inherited scope.
 * Overrides are live-only: persisted/manual model preferences survive crashes.
 * Concurrency, 429 cooldowns and same-engine fallback model failover are coordinated by `dispatchPool`. */
export async function executeTask(
  action: ScheduledAction,
  owner: string,
  signal: AbortSignal = new AbortController().signal,
  opened: (id: string) => void = () => {},
  delegation?: Delegation,
): Promise<ScheduledTaskOutcome> {
  signal.throwIfAborted()
  delegation ??= { requestedBy: { kind: 'operator' }, requestId: owner }
  validateDelegation(delegation, action.employeeId)
  signal.throwIfAborted()
  const release = reserveEmployee(action.employeeId, owner)
  let id: string | undefined
  let restore: (() => Promise<void>) | undefined
  let outcome: ScheduledTaskOutcome = {}
  let taskFailed = false
  try {
    const card = readStoreReadOnly().sessions.find((c) => c.id === action.employeeId)
    if (card?.engine !== action.engine) {
      throw new Error('Employee engine changed; update this schedule before running it')
    }
    signal.throwIfAborted()
    await warmChannelStorageForScheduledAction(action, signal)
    signal.throwIfAborted()
    // A named channel publisher must keep its model, including during rate-limit retries.
    const pinnedPublisher =
      action.model &&
      action.groupId &&
      catalogReadOnly().groups.some((group) => group.id === action.groupId && group.kind === 'channel')
    await dispatchPool.runWithResilience({
      engine: action.engine,
      owner,
      signal,
      initialModel: action.model,
      availableModels: pinnedPublisher ? undefined : () => (id ? sessionInfo(id)?.models : undefined),
      execute: async ({ modelOverride }) => {
        let unsubscribe = () => {}
        let abort = () => {}
        try {
          signal.throwIfAborted()
          if (!id || !getLive(id)) {
            const startPromise = startSession({ cardId: action.employeeId, delegation }, owner)
            void startPromise.catch(() => {})
            const startAbort = createAbortRace(signal)
            let started: Awaited<ReturnType<typeof startSession>>
            try {
              started = await Promise.race([
                startPromise,
                startAbort.promise.catch((reason) => {
                  // Detached cleanup closes any late-resolving session if SSH finishes after abort.
                  void startPromise.then(
                    (late) => {
                      if (late?.sessionId) void closeSession(late.sessionId).catch(() => {})
                    },
                    () => {},
                  )
                  throw reason
                }),
              ])
            } finally {
              startAbort.cleanup()
            }
            id = started.sessionId
            if (signal.aborted) {
              await closeSessionBounded(id)
              signal.throwIfAborted()
            }
            validateDelegation(delegation, action.employeeId)
            opened(id)
            if (signal.aborted) {
              await closeSessionBounded(id)
              signal.throwIfAborted()
            }
            const state = getLive(id)!
            const original = {
              model: state.model,
              effort: state.effort,
              thinking: state.thinkingEnabled,
              fastMode: state.fastMode ?? false,
              planMode: state.planMode ?? false,
            }
            restore = async () => {
              if (!getLive(id!)) return
              if (getLive(id!)!.model !== original.model) await setModel(id!, original.model, owner)
              if (getLive(id!)!.effort !== original.effort) await setEffort(id!, original.effort, owner)
              if (getLive(id!)!.thinkingEnabled !== original.thinking) await setThinking(id!, original.thinking, owner)
              if ((getLive(id!)!.planMode ?? false) !== original.planMode) await setPlanMode(id!, original.planMode, owner)
              if ((getLive(id!)!.fastMode ?? false) !== original.fastMode) await setFastMode(id!, original.fastMode, owner)
            }
          }
          signal.throwIfAborted()
          if (modelOverride !== undefined && getLive(id!)?.model !== modelOverride) {
            await raceWithAbort(signal, setModel(id, modelOverride, owner))
          }
          if (action.effort !== undefined) {
            await raceWithAbort(signal, setEffort(id, action.effort, owner))
          }
          if (action.thinking !== undefined && !(await raceWithAbort(signal, setThinking(id, action.thinking, owner)))) {
            throw new Error('Codex uses effort; thinking is a Claude-only setting')
          }
          signal.throwIfAborted()
          let previousAssistantId: string | undefined
          try {
            const items = transcriptItemsReadOnly(action.employeeId)
            for (let i = items.length - 1; i >= 0; i--) {
              if (items[i].role === 'assistant') {
                previousAssistantId = items[i].id
                break
              }
            }
          } catch {}
          await new Promise<void>((resolve, reject) => {
            let failure: string | undefined
            unsubscribe = onSessionEvent((channel, raw) => {
              const p = raw as any
              if (p?.sessionId !== id) return
              if (channel === 'session:result' && !p.success) failure = p.error || 'Engine task failed'
              if (channel === 'session:turn-end') failure ? reject(new Error(failure)) : resolve()
              if (['session:error', 'session:end', 'session:closed', 'session:interrupted'].includes(channel)) {
                reject(new Error(p.message || 'Employee conversation was stopped'))
              }
            })
            abort = () => {
              void closeSessionBounded(id!).then(
                () => reject(signal.reason ?? new Error('Aborted')),
                () => reject(signal.reason ?? new Error('Aborted')),
              )
            }
            signal.addEventListener('abort', abort, { once: true })
            try {
              signal.throwIfAborted()
              void sendMessage(
                id!,
                action.prompt,
                owner,
                [],
                delegation,
                undefined,
                undefined,
                undefined,
                undefined,
                [],
                undefined,
                undefined,
              ).catch(reject)
            } catch (error) {
              reject(error)
            }
          })
          outcome = { sessionId: id, ...extractTurnDigest(action.employeeId, previousAssistantId) }
        } catch (error) {
          if (id && getLive(id)?.running) await closeSessionBounded(id)
          throw error
        } finally {
          unsubscribe()
          signal.removeEventListener('abort', abort)
        }
      },
    })
    return outcome
  } catch (error) {
    taskFailed = true
    if (id && getLive(id)?.running) await closeSessionBounded(id)
    throw error
  } finally {
    try {
      if (signal.aborted) {
        if (id && getLive(id)) await closeSessionBounded(id)
      } else {
        // Wait for a Codex turn to release the native writer before restoring options.
        if (id) await getLive(id)?.driver.whenIdle()
        await restore?.()
      }
    } catch (restoreError) {
      if (id) await closeSessionBounded(id)
      if (!taskFailed) throw restoreError
    } finally {
      release()
    }
  }
}
