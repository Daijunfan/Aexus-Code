export type QueuedWsItem = {
  channel: string
  payload: any
  seq: number
}

export function coalesceKey(channel: string, payload: any): string | null {
  if (
    channel === 'store:changed' ||
    channel === 'view:changed' ||
    channel === 'management:activity' ||
    channel === 'plugin:windows'
  ) {
    return channel
  }
  if (channel === 'session:patch' && payload?.sessionId) return `session:patch:${payload.sessionId}`
  if ((channel === 'session:message' || channel === 'session:codex' || channel === 'session:agent') && payload?.sessionId) {
    return `${channel}:${payload.sessionId}`
  }
  if (channel === 'terminal:data' && payload?.id) return `terminal:data:${payload.id}`
  if (channel === 'bot:stream' && (payload?.kind === 'delta' || payload?.kind === 'chunk') && payload?.botId) {
    return `bot:stream:${payload.kind}:${payload.botId}:${payload.messageId ?? ''}`
  }
  if (channel === 'chats:stream' && (payload?.event === 'chunk' || payload?.event === 'status') && payload?.roundId) {
    return `chats:stream:${payload.event}:${payload.characterId ?? ''}:${payload.roundId}`
  }
  return null
}

export function isStreamBarrier(channel: string, payload: any): boolean {
  if (channel === 'bot:stream' && payload?.kind && payload.kind !== 'delta' && payload.kind !== 'chunk') return true
  if (channel === 'chats:stream' && payload?.event && payload.event !== 'chunk' && payload.event !== 'status') return true
  return false
}

export function isSheddableChannel(channel: string): boolean {
  return (
    channel === 'session:message' ||
    channel === 'session:codex' ||
    channel === 'session:agent' ||
    channel === 'session:context-event' ||
    channel === 'terminal:data'
  )
}

export function mergeCoalescedPayload(channel: string, prevPayload: any, nextPayload: any): any {
  if (channel === 'terminal:data') {
    if (
      !prevPayload?.resync &&
      !nextPayload?.resync &&
      typeof prevPayload?.chunk === 'string' &&
      typeof nextPayload?.chunk === 'string' &&
      prevPayload.cursor + nextPayload.chunk.length === nextPayload.cursor &&
      prevPayload.chunk.length + nextPayload.chunk.length <= 65536
    ) {
      return { ...nextPayload, chunk: prevPayload.chunk + nextPayload.chunk }
    }
    return { id: nextPayload?.id, resync: true, running: nextPayload?.running, cursor: nextPayload?.cursor }
  }
  if (channel === 'store:changed') {
    const resync = Boolean(prevPayload?.resync || nextPayload?.resync || !prevPayload?.changes || !nextPayload?.changes)
    const prevChanges = prevPayload?.changes
    const nextChanges = nextPayload?.changes
    const mergedChanges =
      prevChanges && nextChanges
        ? {
            baseRevision: prevChanges.baseRevision,
            revision: Math.max(Number(prevChanges.revision ?? 0), Number(nextChanges.revision ?? 0)),
            fields: [...new Set([...(prevChanges.fields ?? []), ...(nextChanges.fields ?? [])])],
            employeeIds: [...new Set([...(prevChanges.employeeIds ?? []), ...(nextChanges.employeeIds ?? [])])],
            authority: Boolean(prevChanges.authority || nextChanges.authority),
            members: Boolean(prevChanges.members || nextChanges.members),
            inbox: Boolean(prevChanges.inbox || nextChanges.inbox),
          }
        : (nextChanges ?? prevChanges)
    const hasRevision = prevPayload?.revision !== undefined || nextPayload?.revision !== undefined
    const mergedRevision = Math.max(Number(prevPayload?.revision ?? 0), Number(nextPayload?.revision ?? 0))
    return {
      ...(hasRevision ? { revision: mergedRevision } : {}),
      ...(mergedChanges !== undefined ? { changes: mergedChanges } : {}),
      ...(resync ? { resync: true } : {}),
    }
  }
  if (channel === 'session:patch' && prevPayload?.closed) return prevPayload
  if (channel === 'bot:stream' && (nextPayload?.kind === 'delta' || nextPayload?.kind === 'chunk')) {
    const mergedText =
      typeof prevPayload?.text === 'string' && typeof nextPayload?.text === 'string'
        ? prevPayload.text + nextPayload.text
        : (nextPayload?.text ?? prevPayload?.text)
    const mergedDelta =
      typeof prevPayload?.delta === 'string' && typeof nextPayload?.delta === 'string'
        ? prevPayload.delta + nextPayload.delta
        : (nextPayload?.delta ?? prevPayload?.delta)
    return {
      ...prevPayload,
      ...nextPayload,
      ...(mergedText !== undefined ? { text: mergedText } : {}),
      ...(mergedDelta !== undefined ? { delta: mergedDelta } : {}),
    }
  }
  return nextPayload
}

export function compactBackpressureItems(items: QueuedWsItem[]): QueuedWsItem[] {
  const shedTerminals = new Set<string>()
  let shedSessions = false
  const compacted: QueuedWsItem[] = []
  for (const item of items) {
    if (item.channel === 'terminal:data' && item.payload?.id) {
      shedTerminals.add(item.payload.id)
      continue
    }
    if (isSheddableChannel(item.channel)) {
      shedSessions = true
      continue
    }
    compacted.push(item)
  }
  const tailSeq = items[items.length - 1].seq
  for (const tid of shedTerminals) {
    compacted.push({ channel: 'terminal:data', payload: { id: tid, resync: true }, seq: tailSeq })
  }
  if (shedSessions) compacted.push({ channel: 'store:changed', payload: { resync: true }, seq: tailSeq })
  return compacted
}
