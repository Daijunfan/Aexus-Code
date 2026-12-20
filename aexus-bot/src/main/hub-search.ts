import { performance } from 'node:perf_hooks'
import { isBotChannel, type ChatGroupView } from '../shared/chat-groups'
import type {
  HubSearchItem,
  HubSearchQuery,
  HubSearchResult,
  HubSearchScope,
} from '../shared/hub-agent'
import type { MessengerMessage, MessengerResults } from '../shared/messenger'
import { plainMessagePreview } from '../shared/messenger'
import { requireAppAdministrator } from './authorization'
import { channelRequest } from './channels'
import { listChatGroups } from './chat-groups'
import { queryLibrarySearchIndexForHub, type FastLibraryIndexHit } from './library/search'
import { messengerRequest } from './messenger'

export type HubSearchChannelEntry = {
  id: string
  name: string
  kind?: string
  postCount?: number
  unreadCount?: number
  updatedAt?: number
}

export type HubSearchDeps = {
  authorize?: () => void
  searchMessages?: (query: string, limit: number, signal?: AbortSignal) => Promise<MessengerMessage[]>
  listChannels?: (signal?: AbortSignal) => Promise<HubSearchChannelEntry[]> | HubSearchChannelEntry[]
  listBotChannels?: (signal?: AbortSignal) => Promise<ChatGroupView[]> | ChatGroupView[]
  searchLibraryIndex?: (
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<FastLibraryIndexHit[]> | FastLibraryIndexHit[]
  signal?: AbortSignal
  subqueryTimeoutMs?: number
  libraryTimeoutMs?: number
}

const DEFAULT_LIMIT = 36
const MAX_LIMIT = 80
export const SUBQUERY_TIMEOUT_MS = 180
export const LIBRARY_COLD_START_TIMEOUT_MS = 1200

export function withSoftTimeout<T>(
  taskFactory: (signal: AbortSignal) => Promise<T> | T,
  fallback: T,
  timeoutMs = SUBQUERY_TIMEOUT_MS,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason)
    return Promise.resolve(fallback)
  }
  let onParentAbort: (() => void) | undefined
  if (parentSignal) {
    onParentAbort = () => controller.abort(parentSignal.reason)
    parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const taskPromise = Promise.resolve()
    .then(() => taskFactory(controller.signal))
    .catch(() => fallback)

  return Promise.race([
    taskPromise,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => {
        if (!settled) {
          controller.abort(new Error(`Hub search subquery timed out after ${timeoutMs}ms`))
        }
        resolve(fallback)
      }, timeoutMs)
    }),
  ]).finally(() => {
    settled = true
    if (timer) clearTimeout(timer)
    if (parentSignal && onParentAbort) {
      parentSignal.removeEventListener('abort', onParentAbort)
    }
  })
}

function scoreTextMatch(title: string, needle: string, baseScore: number): number {
  if (!needle) return baseScore
  const lower = title.toLowerCase()
  if (lower === needle) return baseScore + 35
  if (lower.startsWith(needle)) return baseScore + 22
  if (lower.includes(needle)) return baseScore + 12
  return baseScore
}

export function defaultSearchMessages(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<MessengerMessage[]> {
  if (signal?.aborted) return Promise.resolve([])
  const pending = Promise.resolve(
    messengerRequest('messenger.search', { query, limit }, signal) as
      | Promise<MessengerResults>
      | MessengerResults,
  )
    .then((res) => (signal?.aborted || !Array.isArray(res?.messages) ? [] : res.messages))
    .catch(() => [])
  if (!signal) return pending
  return new Promise<MessengerMessage[]>((resolve) => {
    const onAbort = () => resolve([])
    if (signal.aborted) {
      resolve([])
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void pending.then((rows) => {
      signal.removeEventListener('abort', onAbort)
      resolve(rows)
    })
  })
}

function defaultListChannels(signal?: AbortSignal): HubSearchChannelEntry[] {
  if (signal?.aborted) return []
  try {
    const raw = channelRequest('channel.list', {}) as HubSearchChannelEntry[] | undefined
    return signal?.aborted || !Array.isArray(raw) ? [] : raw
  } catch {
    return []
  }
}

function defaultListBotChannels(signal?: AbortSignal): ChatGroupView[] {
  if (signal?.aborted) return []
  try {
    const raw = listChatGroups({}) as ChatGroupView[] | undefined
    return signal?.aborted || !Array.isArray(raw) ? [] : raw.filter((group) => isBotChannel(group))
  } catch {
    return []
  }
}

function parentFolderFromAssetNodeId(assetNodeId: string): string {
  const pipeIdx = assetNodeId.indexOf('|')
  if (pipeIdx < 0) return assetNodeId
  const assetRoot = assetNodeId.slice(0, pipeIdx)
  const encodedRel = assetNodeId.slice(pipeIdx + 1)
  if (!encodedRel) return assetRoot
  try {
    const rel = decodeURIComponent(encodedRel)
    const slashIdx = rel.lastIndexOf('/')
    if (slashIdx > 0) {
      return `${assetRoot}|${encodeURIComponent(rel.slice(0, slashIdx))}`
    }
  } catch {
    // Fall back to asset root if path cannot be decoded.
  }
  return assetRoot
}

function scopeIncludes(scope: HubSearchScope, target: Exclude<HubSearchScope, 'all'>): boolean {
  return scope === 'all' || scope === target
}

/**
 * Unified cross-domain omni-search for `⌘K` (`hub.search`).
 * Concurrently queries message/channel search and worker-backed SQLite WAL library index,
 * cancelling timed-out subqueries cleanly via `AbortSignal`.
 */
export async function runHubSearch(
  deps: HubSearchDeps | undefined,
  rawQuery: HubSearchQuery,
): Promise<HubSearchResult> {
  const startedAt = performance.now()
  if (deps?.authorize) {
    deps.authorize()
  } else {
    requireAppAdministrator()
  }

  const query = String(rawQuery?.query ?? '').trim()
  const parentSignal = deps?.signal
  if (parentSignal?.aborted) {
    return {
      query,
      items: [],
      tookMs: Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100),
    }
  }

  const needle = query.toLowerCase()
  const scope: HubSearchScope = rawQuery?.scope ?? 'all'
  const limit = Math.max(1, Math.min(MAX_LIMIT, Number(rawQuery?.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT))
  const perDomainLimit = Math.max(8, Math.min(30, Math.ceil(limit * 0.75)))

  const searchMessages = deps?.searchMessages ?? defaultSearchMessages
  const listChannels = deps?.listChannels ?? defaultListChannels
  const listBotChannels = deps?.listBotChannels ?? defaultListBotChannels
  const searchLibraryIndex = deps?.searchLibraryIndex ?? queryLibrarySearchIndexForHub
  const subTimeout = deps?.subqueryTimeoutMs ?? SUBQUERY_TIMEOUT_MS
  const libTimeout = deps?.libraryTimeoutMs ?? LIBRARY_COLD_START_TIMEOUT_MS

  const wantMessages = scopeIncludes(scope, 'messages')
  const wantChannels = scopeIncludes(scope, 'channels')
  const wantLibrary = scopeIncludes(scope, 'library')

  const [messagesRes, channelsRes, botChannelsRes, libraryIdxRes] = await Promise.all([
    wantMessages || wantChannels
      ? query
        ? withSoftTimeout(
            (signal) => searchMessages(query, perDomainLimit, signal),
            [] as MessengerMessage[],
            subTimeout,
            parentSignal,
          )
        : Promise.resolve([] as MessengerMessage[])
      : Promise.resolve([] as MessengerMessage[]),
    wantChannels
      ? withSoftTimeout((signal) => listChannels(signal), [] as HubSearchChannelEntry[], subTimeout, parentSignal)
      : Promise.resolve([] as HubSearchChannelEntry[]),
    wantMessages || wantChannels
      ? withSoftTimeout((signal) => listBotChannels(signal), [] as ChatGroupView[], subTimeout, parentSignal)
      : Promise.resolve([] as ChatGroupView[]),
    wantLibrary
      ? withSoftTimeout(
          (signal) => searchLibraryIndex(query, perDomainLimit, signal),
          [] as FastLibraryIndexHit[],
          libTimeout,
          parentSignal,
        )
      : Promise.resolve([] as FastLibraryIndexHit[]),
  ])

  if (parentSignal?.aborted) {
    return {
      query,
      items: [],
      tookMs: Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100),
    }
  }

  const botChannelIds = new Set(botChannelsRes.filter((g) => isBotChannel(g)).map((g) => g.id))

  const items: HubSearchItem[] = []
  const seenIds = new Set<string>()
  const pushUnique = (item: HubSearchItem) => {
    if (seenIds.has(item.id)) return
    seenIds.add(item.id)
    items.push(item)
  }

  // 1. Messages & Channel posts from messenger.search
  for (const msg of messagesRes) {
    const isLegacyChannel = msg.conversation.startsWith('channel:')
    const groupId = msg.conversation.startsWith('group:') ? msg.conversation.slice('group:'.length) : undefined
    const isBotChan = Boolean(groupId && botChannelIds.has(groupId))
    const isChannel = isLegacyChannel || isBotChan
    const itemScope: Exclude<HubSearchScope, 'all'> = isChannel ? 'channels' : 'messages'
    if (!scopeIncludes(scope, itemScope)) continue
    const preview =
      plainMessagePreview(msg.text || '') || msg.news?.title || msg.files?.[0]?.name || 'Message'
    const title = preview.length > 100 ? `${preview.slice(0, 99)}…` : preview
    const channelId = isLegacyChannel ? msg.conversation.slice('channel:'.length) : undefined
    pushUnique({
      id: `msg:${msg.conversation}:${msg.id}`,
      scope: itemScope,
      title,
      subtitle: [msg.conversationTitle, msg.author].filter(Boolean).join(' · ') || undefined,
      snippet: msg.news?.title && msg.news.title !== title ? msg.news.title : undefined,
      updatedAt: msg.createdAt ?? undefined,
      score: scoreTextMatch(title, needle, isChannel ? 86 : 84),
      entityRef: {
        kind: 'chat',
        conversation: msg.conversation,
        messageId: msg.id,
        ...(channelId ? { channelId } : {}),
        title: msg.conversationTitle || title,
      },
    })
  }

  // 2. Bot Channels & legacy channels directory (instant match by channel name)
  if (wantChannels) {
    for (const group of botChannelsRes) {
      if (!isBotChannel(group) || !group.name) continue
      const hay = `${group.name} channel 频道`.toLowerCase()
      if (needle && !hay.includes(needle)) continue
      pushUnique({
        id: `bchn:${group.id}`,
        scope: 'channels',
        title: group.name,
        subtitle: 'Channel',
        updatedAt: group.lastMessage?.createdAt ?? group.updatedAt,
        score: scoreTextMatch(group.name, needle, 82),
        entityRef: {
          kind: 'chat',
          conversation: `group:${group.id}`,
          title: group.name,
        },
      })
    }
    for (const ch of channelsRes) {
      if (!ch?.id || !ch?.name) continue
      const hay = `${ch.name} ${ch.kind ?? ''}`.toLowerCase()
      if (needle && !hay.includes(needle)) continue
      pushUnique({
        id: `channel:${ch.id}`,
        scope: 'channels',
        title: ch.name,
        subtitle: ch.kind ? `Channel · ${ch.kind}` : 'Channel',
        updatedAt: ch.updatedAt,
        score: scoreTextMatch(ch.name, needle, 78),
        entityRef: {
          kind: 'chat',
          conversation: `channel:${ch.id}`,
          channelId: ch.id,
          title: ch.name,
        },
      })
    }
  }

  // 3. Library SQLite WAL index hits
  for (const hit of libraryIdxRes) {
    const parentFolderId = parentFolderFromAssetNodeId(hit.assetNodeId)
    pushUnique({
      id: `lib:${hit.id}`,
      scope: 'library',
      title: hit.title,
      subtitle: hit.subtitle,
      snippet: hit.snippet,
      updatedAt: hit.modifiedAt,
      score: hit.score,
      entityRef: {
        kind: 'library',
        section: 'files',
        folderId: parentFolderId,
        assetPath: hit.assetNodeId,
        filePath: hit.assetNodeId,
        title: hit.title,
      },
    })
  }

  items.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

  const tookMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100)
  return {
    query,
    items: items.slice(0, limit),
    tookMs,
  }
}
