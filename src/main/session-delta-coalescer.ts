import { conversation } from './transcripts'
import type { SessionDeltaEvent, SessionDeltaOp } from '../shared/session-delta'

const SESSION_DELTA_COALESCE_MS = 16

type SessionDeltaState = {
  revision: number
  pendingText: string
  pendingItemIndex?: number
  pendingUpsert?: { itemIndex: number; item: unknown }
  pendingStatus?: string
  timer?: ReturnType<typeof setTimeout>
}

const deltaStates = new Map<string, SessionDeltaState>()
let dispatchDeltaEvent: (event: SessionDeltaEvent) => void = () => {}

export function setSessionDeltaDispatcher(fn: (event: SessionDeltaEvent) => void): void {
  dispatchDeltaEvent = fn
}

function getDeltaState(sessionId: string): SessionDeltaState {
  let st = deltaStates.get(sessionId)
  if (!st) {
    st = { revision: 0, pendingText: '' }
    deltaStates.set(sessionId, st)
  }
  return st
}

export function getSessionDeltaRevision(sessionId: string): number {
  return deltaStates.get(sessionId)?.revision ?? 0
}

export function flushSessionDelta(sessionId: string): void {
  const st = deltaStates.get(sessionId)
  if (!st) return
  if (st.timer) {
    clearTimeout(st.timer)
    st.timer = undefined
  }
  const now = Date.now()
  if (st.pendingText) {
    const baseRevision = st.revision
    const nextRevision = baseRevision + 1
    st.revision = nextRevision
    const textDelta = st.pendingText
    const itemIndex = st.pendingItemIndex
    st.pendingText = ''
    st.pendingItemIndex = undefined
    dispatchDeltaEvent({
      sessionId,
      baseRevision,
      nextRevision,
      op: 'append-text',
      itemIndex,
      textDelta,
      timestamp: now,
    })
  }
  if (st.pendingUpsert) {
    const baseRevision = st.revision
    const nextRevision = baseRevision + 1
    st.revision = nextRevision
    const { itemIndex, item } = st.pendingUpsert
    st.pendingUpsert = undefined
    dispatchDeltaEvent({
      sessionId,
      baseRevision,
      nextRevision,
      op: 'upsert-item',
      itemIndex,
      item,
      timestamp: now,
    })
  }
  if (st.pendingStatus !== undefined) {
    const baseRevision = st.revision
    const nextRevision = baseRevision + 1
    st.revision = nextRevision
    const status = st.pendingStatus
    st.pendingStatus = undefined
    dispatchDeltaEvent({
      sessionId,
      baseRevision,
      nextRevision,
      op: 'status',
      status,
      timestamp: now,
    })
  }
}

export function queueSessionDelta(
  sessionId: string,
  op: SessionDeltaOp,
  data: { itemIndex?: number; textDelta?: string; item?: unknown; status?: string },
  immediate = false,
): void {
  const st = getDeltaState(sessionId)
  if (op === 'append-text') {
    if (st.pendingUpsert) flushSessionDelta(sessionId)
    if (st.pendingText && st.pendingItemIndex !== data.itemIndex) flushSessionDelta(sessionId)
    st.pendingItemIndex = data.itemIndex
    st.pendingText += data.textDelta ?? ''
  } else if (op === 'upsert-item') {
    if (st.pendingText) flushSessionDelta(sessionId)
    if (st.pendingUpsert && st.pendingUpsert.itemIndex !== data.itemIndex) flushSessionDelta(sessionId)
    st.pendingUpsert = { itemIndex: data.itemIndex ?? 0, item: data.item }
  } else if (op === 'status') {
    st.pendingStatus = data.status
  }
  if (immediate) {
    flushSessionDelta(sessionId)
    return
  }
  if (!st.timer) {
    st.timer = setTimeout(() => {
      flushSessionDelta(sessionId)
    }, SESSION_DELTA_COALESCE_MS)
    st.timer.unref?.()
  }
}

export function clearSessionDelta(sessionId: string): void {
  const st = deltaStates.get(sessionId)
  if (st?.timer) clearTimeout(st.timer)
  deltaStates.delete(sessionId)
}

export function recordSessionDeltaFromEvent(channel: string, data: any): void {
  const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : undefined
  if (!sessionId) return
  if (channel === 'session:closed') {
    clearSessionDelta(sessionId)
    return
  }
  if (channel === 'session:turn-start') {
    queueSessionDelta(sessionId, 'status', { status: 'running' }, true)
    return
  }
  if (channel === 'session:turn-end' || channel === 'session:interrupted') {
    queueSessionDelta(sessionId, 'status', { status: 'idle' }, true)
    return
  }
  if (channel === 'session:error') {
    queueSessionDelta(sessionId, 'status', { status: 'error' }, true)
    return
  }
  if (channel === 'session:user') {
    const items = conversation(sessionId).items
    if (items.length) {
      queueSessionDelta(sessionId, 'upsert-item', { itemIndex: items.length - 1, item: items[items.length - 1] }, true)
    }
    return
  }
  if (channel === 'session:message') {
    const msg = data.message
    if (
      msg?.type === 'stream_event' &&
      msg.event?.type === 'content_block_delta' &&
      msg.event?.delta?.type === 'text_delta' &&
      typeof msg.event.delta.text === 'string'
    ) {
      const items = conversation(sessionId).items
      queueSessionDelta(sessionId, 'append-text', {
        itemIndex: Math.max(0, items.length - 1),
        textDelta: msg.event.delta.text,
      })
      return
    }
    if (msg?.type === 'result') {
      queueSessionDelta(sessionId, 'status', { status: msg.is_error ? 'error' : 'idle' }, true)
      return
    }
    if (
      msg?.type === 'assistant' ||
      msg?.type === 'user' ||
      msg?.type === 'tool_progress' ||
      (msg?.type === 'system' && (msg.subtype === 'local_command_output' || msg.subtype === 'task_notification'))
    ) {
      const items = conversation(sessionId).items
      if (items.length) {
        queueSessionDelta(sessionId, 'upsert-item', { itemIndex: items.length - 1, item: items[items.length - 1] })
      }
    }
    return
  }
  if (channel === 'session:codex' || channel === 'session:agent') {
    const ev = data.event
    if (!ev) return
    const textChunk =
      (ev.kind === 'text-delta' || ev.kind === 'delta' || ev.type === 'text_delta') &&
      typeof (ev.text ?? ev.delta) === 'string'
        ? String(ev.text ?? ev.delta)
        : undefined
    if (textChunk !== undefined) {
      const items = conversation(sessionId).items
      queueSessionDelta(sessionId, 'append-text', {
        itemIndex: Math.max(0, items.length - 1),
        textDelta: textChunk,
      })
      return
    }
    const items = conversation(sessionId).items
    if (items.length) {
      queueSessionDelta(sessionId, 'upsert-item', { itemIndex: items.length - 1, item: items[items.length - 1] })
    }
  }
}
