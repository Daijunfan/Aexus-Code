import type { ChatsStreamEvent } from '../../shared/chats'
import type { RelayEngineContext, RunBuffer } from './relay-context'
import type { ChatsFollowSnapshot } from './types'

export function recordStreamEvent(ctx: RelayEngineContext, runId: string, event: ChatsStreamEvent): void {
  const buf = ctx.runBuffers.get(runId)
  if (buf) {
    if (event.event === 'chunk' || event.event === 'done') {
      const previousChunk = buf.events.findIndex((item) => item.event === 'chunk' && item.roundId === event.roundId)
      if (previousChunk !== -1) buf.events.splice(previousChunk, 1)
    }
    if (event.event === 'done' || event.event === 'error' || (event.event === 'status' && event.imageGen)) {
      const preview = buf.events.findIndex((e) => e.event === 'status' && e.roundId === event.roundId && e.imageGen)
      if (preview !== -1) buf.events.splice(preview, 1)
    }
    buf.events.push(event.event === 'chunk' ? { ...event, delta: event.fullText } : event)
    if (buf.events.length > 1000) {
      buf.events.splice(0, buf.events.length - 1000)
    }
    if (event.event === 'complete') {
      buf.status = event.aborted ? 'aborted' : 'completed'
    }
  }
  ctx.emitEvent('chats:stream', event)
}

export function pruneRunBuffers(ctx: RelayEngineContext, maxRetained = 100): void {
  if (ctx.runBuffers.size <= maxRetained) return
  const oldest = [...ctx.runBuffers.entries()]
    .filter(([, b]) => b.status !== 'running')
    .sort((a, b) => a[1].createdAt - b[1].createdAt)
  for (const [oldId] of oldest.slice(0, ctx.runBuffers.size - maxRetained)) {
    ctx.runBuffers.delete(oldId)
  }
}

export function finalizeRunBuffer(ctx: RelayEngineContext, runId: string, aborted = false): void {
  const buf = ctx.runBuffers.get(runId)
  if (buf && buf.status === 'running') {
    recordStreamEvent(ctx, runId, {
      runId,
      event: 'complete',
      completedCount: 0,
      failedCount: 1,
      ...(aborted ? { aborted: true } : {}),
    })
  }
  pruneRunBuffers(ctx)
}

export function getFollowSnapshotImpl(
  ctx: RelayEngineContext,
  opts: { runId?: string; characterId?: string },
): ChatsFollowSnapshot {
  let targetBuffer: RunBuffer | undefined
  if (opts.runId) {
    targetBuffer = ctx.runBuffers.get(opts.runId)
  } else if (opts.characterId) {
    const candidates = [...ctx.runBuffers.values()]
      .filter((b) => b.characterIds.includes(opts.characterId!))
      .sort((a, b) => b.createdAt - a.createdAt)
    targetBuffer = candidates.find((b) => b.status === 'running') ?? candidates[0]
  }

  const character = opts.characterId ? ctx.store.getOptional(opts.characterId) ?? undefined : undefined
  if (!targetBuffer) {
    return {
      following: { ...(opts.runId ? { runId: opts.runId } : {}), ...(opts.characterId ? { characterId: opts.characterId } : {}) },
      active: false,
      status: 'idle',
      events: [],
      ...(character ? { character } : {}),
    }
  }

  const singleCharacterFollow = Boolean(opts.characterId && !opts.runId)
  const events = opts.characterId
    ? targetBuffer.events.filter((ev) =>
        singleCharacterFollow
          ? ev.characterId === opts.characterId
          : !ev.characterId || ev.characterId === opts.characterId || ev.event === 'complete',
      )
    : [...targetBuffer.events]

  const charFinished =
    singleCharacterFollow &&
    events.some(
      (ev) => ev.characterId === opts.characterId && (ev.event === 'done' || ev.event === 'error'),
    )

  return {
    following: {
      runId: targetBuffer.runId,
      ...(opts.characterId ? { characterId: opts.characterId } : {}),
    },
    active: targetBuffer.status === 'running' && !charFinished,
    status: charFinished && targetBuffer.status === 'running' ? 'completed' : targetBuffer.status,
    events,
    ...(character ? { character } : {}),
  }
}

export function stopRunImpl(
  ctx: RelayEngineContext,
  opts: { runId?: string; characterId?: string } = {},
): {
  ok: true
  stoppedRunIds: string[]
  stoppedCharacterIds: string[]
} {
  const stoppedRunIds = new Set<string>()
  const stoppedCharacterIds = new Set<string>()

  for (const [runId, charMap] of ctx.activeRuns.entries()) {
    if (opts.runId && runId !== opts.runId) continue
    for (const [charId, ctrl] of charMap.entries()) {
      if (opts.characterId && charId !== opts.characterId) continue
      if (!ctrl.signal.aborted) {
        ctrl.abort()
        stoppedRunIds.add(runId)
        stoppedCharacterIds.add(charId)
        const active = ctx.sending.get(charId)
        if (active?.signal === ctrl.signal) void active.page('stopGenerating', { expectedPageUrl: active.url }).catch(() => {})
        const activeNative = ctx.nativeSending.get(charId)
        if (activeNative?.signal === ctrl.signal) {
          void activeNative.driver.stop(activeNative.host, {
            characterId: charId,
            remoteConversationId: activeNative.remoteConversationId,
            sessionUrl: activeNative.sessionUrl,
          }).catch(() => {})
        }
      }
    }
  }

  return {
    ok: true,
    stoppedRunIds: [...stoppedRunIds],
    stoppedCharacterIds: [...stoppedCharacterIds],
  }
}
