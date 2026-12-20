import type { ChatGroupView, ChatHistory, ChatMessage } from '../../../../shared/chat-groups'
import type { GroupTopic } from '../../../../shared/group-collaboration'
import { api } from '../../api'

export function computeInitialGroupUnreadAfter(
  msgs: ChatMessage[],
  myTopic: string,
  ackFloor: number,
  reading: ChatGroupView | null,
  freshMeta: { hasMeta: boolean; scopeUnread: boolean; scopeReadSequence: number; scopeIncomingSequence: number },
): number | null {
  if (reading) {
    const serverReadSeq = Math.max(reading.readSequence, myTopic === 'all' ? 0 : (reading.topicRead?.[myTopic] ?? 0), ackFloor)
    const serverIncomingSeq =
      myTopic === 'all'
        ? reading.lastIncomingSequence
        : (reading.topicIncoming?.[myTopic] ?? (myTopic === 'general' ? reading.lastIncomingSequence : 0))
    const isUnread =
      myTopic === 'all' ? reading.unread && reading.lastIncomingSequence > serverReadSeq : serverIncomingSeq > serverReadSeq
    return isUnread ? serverReadSeq : null
  }
  if (freshMeta.scopeUnread) return Math.max(freshMeta.scopeReadSequence, ackFloor)
  const maxAgentSeq = msgs.reduce((acc, m) => (m.author.kind === 'agent' && m.sequence > acc ? m.sequence : acc), -1)
  const baseRead = Math.max(freshMeta.scopeReadSequence, ackFloor)
  if (freshMeta.hasMeta && maxAgentSeq > baseRead && freshMeta.scopeIncomingSequence > baseRead) return baseRead
  return null
}

const MAX_GROUP_CACHE = 24
export const MAX_TAIL_BRIDGE_PAGES = 10

export type CachedGroupScope = {
  messages: ChatMessage[]
  nextBefore: number | null
  unreadAfter: number | null
  hasLatestTail: boolean
}

export type LiveBotStreamState = {
  thinking?: boolean
  text: string
  status?: string
  liveState?: 'thinking' | 'searching' | 'working' | 'streaming'
  messageId?: string
  activeAgentId?: string
  authorName?: string
  activity?: string
}

const recentGroups = new Map<string, CachedGroupScope>()
const recentGroupTopics = new Map<string, (GroupTopic & { unread?: boolean })[]>()

export function readGroupCache(key: string): CachedGroupScope | undefined {
  const hit = recentGroups.get(key)
  if (!hit) return undefined
  recentGroups.delete(key)
  recentGroups.set(key, hit)
  return hit
}

export function writeGroupCache(key: string, entry: CachedGroupScope): void {
  recentGroups.delete(key)
  recentGroups.set(key, entry)
  while (recentGroups.size > MAX_GROUP_CACHE) {
    const oldest = recentGroups.keys().next().value
    if (oldest === undefined) break
    recentGroups.delete(oldest)
  }
}

export function readTopicCache(groupId: string): (GroupTopic & { unread?: boolean })[] | undefined {
  const hit = recentGroupTopics.get(groupId)
  if (!hit) return undefined
  recentGroupTopics.delete(groupId)
  recentGroupTopics.set(groupId, hit)
  return hit
}

export function writeTopicCache(groupId: string, topics: (GroupTopic & { unread?: boolean })[]): void {
  recentGroupTopics.delete(groupId)
  recentGroupTopics.set(groupId, topics)
  while (recentGroupTopics.size > MAX_GROUP_CACHE) {
    const oldest = recentGroupTopics.keys().next().value
    if (oldest === undefined) break
    recentGroupTopics.delete(oldest)
  }
}

export function readStoredTopic(groupId: string): string {
  try {
    return sessionStorage.getItem('aexus-group-topic-' + groupId) ?? 'all'
  } catch {
    return 'all'
  }
}

export async function bridgeBackwardToSequence(
  groupId: string,
  topicQuery: { topicId?: string },
  startBefore: number | null,
  targetSequence: number,
  isCurrent: () => boolean,
): Promise<{ messages: ChatMessage[]; nextBefore: number | null; contiguous: boolean } | null> {
  const batches: ChatMessage[][] = []
  let cursor = startBefore
  let minSeq = Infinity
  let pages = 0
  while (cursor !== null && minSeq > targetSequence && pages < MAX_TAIL_BRIDGE_PAGES) {
    const bridge = await api.call<ChatHistory>('chat.history', {
      id: groupId,
      ...topicQuery,
      before: cursor,
      limit: 100,
    })
    if (!isCurrent()) return null
    pages++
    if (!bridge.messages.length) {
      cursor = null
      break
    }
    batches.push(bridge.messages)
    minSeq = Math.min(minSeq, bridge.messages[0].sequence)
    cursor = bridge.nextBefore
  }
  const merged = batches.reverse().flat()
  return {
    messages: merged,
    nextBefore: cursor,
    contiguous: minSeq <= targetSequence || cursor === null,
  }
}

export function parseBotStreamEvent(
  payload: {
    botId?: string
    kind?: string
    text?: string
    messageId?: string
    status?: string
    error?: string
    activeAgentId?: string
    authorName?: string
    activity?: string
  },
  onStreamChange: (updater: LiveBotStreamState | null | ((prev: LiveBotStreamState | null) => LiveBotStreamState | null)) => void,
  onSettled: () => void,
) {
  const isActiveStatus =
    payload.kind === 'thinking' ||
    (payload.kind === 'status' &&
      (payload.status === 'thinking' ||
        payload.status === 'searching' ||
        payload.status === 'working' ||
        payload.status === 'streaming'))
  if (isActiveStatus) {
    const nextLiveState =
      payload.status === 'searching' ||
      payload.status === 'working' ||
      payload.status === 'streaming' ||
      payload.status === 'thinking'
        ? payload.status
        : undefined
    onStreamChange((prev) => ({
      thinking: payload.status !== 'streaming',
      text: prev?.text ?? '',
      status: payload.activity || payload.status,
      liveState: nextLiveState ?? prev?.liveState,
      messageId: prev?.messageId,
      activeAgentId: payload.activeAgentId ?? prev?.activeAgentId,
      authorName: payload.authorName ?? prev?.authorName,
      activity: payload.activity !== undefined ? payload.activity : prev?.thinking ? prev.activity : undefined,
    }))
  } else if (payload.kind === 'delta') {
    onStreamChange((prev) => ({
      thinking: false,
      text: (prev?.text ?? '') + (payload.text ?? ''),
      status: payload.status,
      liveState: 'streaming',
      messageId: payload.messageId ?? prev?.messageId,
      activeAgentId: payload.activeAgentId ?? prev?.activeAgentId,
      authorName: payload.authorName ?? prev?.authorName,
      activity: payload.activity ?? prev?.activity,
    }))
  } else if (payload.kind === 'message') {
    onStreamChange({
      thinking: false,
      text: payload.text ?? '',
      status: payload.status,
      liveState: 'streaming',
      messageId: payload.messageId,
      activeAgentId: payload.activeAgentId,
      authorName: payload.authorName,
    })
  } else if (payload.kind === 'done' || payload.kind === 'error') {
    onStreamChange(null)
    onSettled()
  }
}
