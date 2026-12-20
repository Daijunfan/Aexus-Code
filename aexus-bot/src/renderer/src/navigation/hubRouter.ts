import type { ChannelPost } from '../../../shared/channels'
import type { MessageQuote } from '../../../shared/message-quotes'
import { plainMessagePreview, type MessengerMessage, type MessengerResults } from '../../../shared/messenger'
import {
  formatHubEntityUri,
  hubEntityDomain,
  hubEntityKey,
  hubEntitySummaryLabel,
  isHubEntityUri,
  parseHubEntityUri,
  type HubEntityRef,
  type HubNavigationIntent,
  type HubSplitState,
  type HubViewDomain,
} from '../../../shared/hub-entity'
import { api } from '../api'
import { emitAmbientFeedback } from '../chat/ambientFeedback'
import { interfaceLanguage } from '../i18n'
import {
  closeHubQuickPeek,
  closeHubSplit,
  consumeHubRouteTarget,
  dispatchHubRouteIntent,
  getHubQuickPeek,
  getHubRouteTarget,
  getHubSplitOrigin,
  getHubSplitState,
  HubNavigationStore,
  openHubQuickPeek,
  openHubSplit,
  pinHubSplit,
  recordHubHistoryLocation,
  setHubSplitWidth,
  subscribeHubRouteTargets,
  subscribeHubSplitState,
  useHubQuickPeek,
  useHubRouteTarget,
  useHubSplitState,
  type HubNavigationOrigin,
  type HubQuickPeekRequest,
  type OpenHubSplitOptions,
} from './hubActivityStore'

type MessengerReferencePreview = {
  id?: string
  role?: string
  text?: string
  conversation?: string
  conversationTitle?: string
  authorName?: string
  quote?: MessageQuote
}

export {
  formatHubEntityUri,
  hubEntityDomain,
  hubEntityKey,
  hubEntitySummaryLabel,
  isHubEntityUri,
  parseHubEntityUri,
  type HubEntityRef,
  type HubNavigationIntent,
  type HubSplitState,
  type HubViewDomain,
  // Deterministic reactive navigation store & hooks
  HubNavigationStore,
  useHubRouteTarget,
  consumeHubRouteTarget,
  getHubRouteTarget,
  dispatchHubRouteIntent,
  subscribeHubRouteTargets,
  useHubSplitState,
  getHubSplitState,
  getHubSplitOrigin,
  openHubSplit,
  pinHubSplit,
  closeHubSplit,
  setHubSplitWidth,
  subscribeHubSplitState,
  // Backward-compatible Quick Peek wrappers
  openHubQuickPeek,
  closeHubQuickPeek,
  getHubQuickPeek,
  useHubQuickPeek,
  type HubNavigationOrigin,
  type HubQuickPeekRequest,
  type OpenHubSplitOptions,
}

export const HUB_OPEN_ENTITY_EVENT = 'aexus:open-hub-entity'

export type HubEntityPreview = {
  title: string
  subtitle?: string
  excerpt?: string
  body?: string
  url?: string
  meta?: string
  authorName?: string
  publishedAt?: number | string
  saved?: boolean
  tags?: string[]
  channelPost?: ChannelPost
  domain?: HubViewDomain
  fetchedAt: number
}

export type OpenHubEntityOptions = {
  mode?: 'jump' | 'peek'
  openSplit?: boolean
  pinned?: boolean
  widthRatio?: number
  sourceDomain?: HubViewDomain
  highlightQuote?: string
  recordHistory?: boolean
  origin?: HubNavigationOrigin
}

export type HubOpenEntityEventDetail = {
  ref?: HubEntityRef
  uri?: string
  mode?: 'jump' | 'peek'
  openSplit?: boolean
  origin?: OpenHubEntityOptions['origin']
}

const PREVIEW_CACHE_LIMIT = 48
const PREVIEW_TTL_MS = 25_000
const previewCache = new Map<string, HubEntityPreview>()
const inflightPreviews = new Map<string, Promise<HubEntityPreview>>()
let globalEntityListenerBound = false
let hubEntityListenerRefCount = 0

function onHubOpenEntity(event: Event): void {
  const detail = (event as CustomEvent<HubOpenEntityEventDetail | undefined>).detail
  if (!detail) return
  const targetRef = detail.ref ?? (detail.uri ? parseHubEntityUri(detail.uri) : null)
  if (!targetRef) return
  void openHubEntity(targetRef, {
    mode: detail.mode,
    openSplit: detail.openSplit,
    origin: detail.origin,
  })
}

function trimText(value: unknown, maxLen = 6000): string {
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/\r\n?/g, '\n').trim()
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized
}

function summarizeExcerpt(value: string, maxLen = 420): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

export function primeHubEntityPreview(ref: HubEntityRef, preview: Omit<HubEntityPreview, 'fetchedAt'>): void {
  const key = hubEntityKey(ref)
  if (previewCache.has(key)) previewCache.delete(key)
  else if (previewCache.size >= PREVIEW_CACHE_LIMIT) {
    const oldest = previewCache.keys().next().value
    if (oldest !== undefined) previewCache.delete(oldest)
  }
  previewCache.set(key, {
    ...preview,
    domain: preview.domain ?? hubEntityDomain(ref),
    fetchedAt: Date.now(),
  })
}

export function invalidateHubEntityPreview(ref: HubEntityRef): void {
  previewCache.delete(hubEntityKey(ref))
}

export function peekCachedHubEntityPreview(ref: HubEntityRef): HubEntityPreview | null {
  const key = hubEntityKey(ref)
  const hit = previewCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.fetchedAt > PREVIEW_TTL_MS) {
    previewCache.delete(key)
    return null
  }
  return hit
}

async function loadHubEntityPreviewUncached(ref: HubEntityRef): Promise<HubEntityPreview> {
  const isZh = interfaceLanguage() === 'zh-CN'
  const fallbackTitle = hubEntitySummaryLabel(ref, isZh)
  const domain = hubEntityDomain(ref)

  if (ref.kind === 'chat') {
    const sep = ref.conversation.indexOf(':')
    const prefix = sep > 0 ? ref.conversation.slice(0, sep) : 'employee'
    const rawId = sep > 0 ? ref.conversation.slice(sep + 1) : ref.conversation

    if (prefix === 'channel' && ref.messageId && !ref.messageId.startsWith('cm_')) {
      const post = await api.call<ChannelPost>('channel.post', { id: ref.messageId }).catch(() => null)
      if (post) {
        const body = trimText(post.body, 8000)
        const rawTitle = trimText(post.title, 240)
        const isPlaceholderTitle =
          Boolean(rawTitle && body) &&
          /^(?:new\s+(?:article|post|tweet)|untitled|新新闻)$/i.test(rawTitle)
        const author = trimText(post.authorName || post.sourceName, 120)
        const title = (rawTitle && !isPlaceholderTitle) ? rawTitle : (author || fallbackTitle)
        const platformLabel = post.plugin
          ? post.plugin === 'x'
            ? 'X'
            : post.plugin === 'youtube'
              ? 'YouTube'
              : post.plugin === 'reddit'
                ? 'Reddit'
                : post.plugin === 'linkedin'
                  ? 'LinkedIn'
                  : post.plugin === 'telegram'
                    ? 'Telegram'
                    : post.plugin === 'zhihu'
                      ? (isZh ? '知乎' : 'Zhihu')
                      : post.plugin.toUpperCase()
          : ''
        const sourceDiffersFromAuthor =
          Boolean(post.sourceName?.trim()) &&
          post.sourceName.trim().toLowerCase() !== author.toLowerCase()
        const subtitleParts = [sourceDiffersFromAuthor ? post.sourceName.trim() : '', platformLabel].filter(Boolean)
        return {
          title,
          subtitle: subtitleParts.join(' · ') || (isZh ? '情报频道原帖' : 'Channel Post'),
          excerpt: summarizeExcerpt(body || title, 420),
          body: body || title,
          url: post.url,
          authorName: author || undefined,
          publishedAt: post.publishedAt,
          saved: Boolean(post.saved),
          channelPost: post,
          domain,
          fetchedAt: Date.now(),
        }
      }
    }

    if (ref.messageId) {
      const reply = await api
        .call<MessengerReferencePreview>('messenger.reference', {
          conversation: ref.conversation,
          id: ref.messageId,
          ...(ref.quote ? { quote: { text: ref.quote, offset: ref.quoteOffset ?? 0 } } : {}),
          textOnly: true,
        })
        .catch(() => null)
      if (reply) {
        const body = trimText(reply.text, 6000)
        const convTitle = trimText(reply.conversationTitle, 160)
        const author = trimText(reply.authorName, 120)
        return {
          title: convTitle || ref.title || fallbackTitle,
          subtitle:
            author ||
            (prefix === 'channel'
              ? isZh
                ? '频道消息'
                : 'Channel Message'
              : prefix === 'group'
                ? isZh
                  ? '协作组讨论'
                  : 'Group Thread'
                : isZh
                  ? 'Bot 会话消息'
                  : 'Bot Message'),
          excerpt: summarizeExcerpt(reply.quote?.text || body, 420),
          body: body || trimText(reply.quote?.text, 2000),
          authorName: author || undefined,
          domain,
          fetchedAt: Date.now(),
        }
      }
    }

    if (prefix === 'employee' && rawId) {
      const transcript = await api
        .call<{ items?: Array<{ role?: string; text?: string; content?: string }> }>('session.transcript', {
          id: rawId,
          limit: 6,
          thinking: false,
        })
        .catch(() => null)
      const items = Array.isArray(transcript?.items) ? transcript.items : []
      const latestText = [...items]
        .reverse()
        .map((it) => trimText(it?.text ?? it?.content, 3600))
        .find((t) => t.length > 0)
      if (latestText) {
        return {
          title: ref.title || fallbackTitle,
          subtitle: isZh ? '最近会话输出' : 'Latest Bot Output',
          excerpt: summarizeExcerpt(latestText, 420),
          body: latestText,
          domain,
          fetchedAt: Date.now(),
        }
      }
    }

    const quoteFallback = trimText(ref.quote, 2000)
    return {
      title: fallbackTitle,
      subtitle:
        prefix === 'channel'
          ? isZh
            ? '情报频道'
            : 'Channel'
          : prefix === 'group'
            ? isZh
              ? '协作组会话'
              : 'Group Chat'
            : isZh
              ? 'Bot 会话'
              : 'Bot Session',
      excerpt: quoteFallback || undefined,
      body: quoteFallback || undefined,
      domain,
      fetchedAt: Date.now(),
    }
  }

  if (ref.section === 'saved-clips') {
    const saved = await api
      .call<MessengerResults>('messenger.search', { filter: 'saved', limit: 8 })
      .catch(() => null)
    const messages: MessengerMessage[] = Array.isArray(saved?.messages) ? saved.messages : []
    const clipSummary = messages
      .map((m) => {
        const t = trimText(plainMessagePreview(m.text || '') || m.files?.[0]?.name || '', 110)
        return t ? `• ${t}` : ''
      })
      .filter(Boolean)
      .join('\n')
    return {
      title: fallbackTitle,
      subtitle: isZh ? 'Bots · 已收藏消息' : 'Bots · Saved Messages',
      meta: isZh ? `${messages.length} 条收藏消息` : `${messages.length} saved messages`,
      excerpt: summarizeExcerpt(clipSummary, 420) || undefined,
      body: clipSummary || undefined,
      domain,
      fetchedAt: Date.now(),
    }
  }

  return {
    title: fallbackTitle,
    subtitle: isZh ? 'Library · 知识馆藏' : 'Library · Knowledge Shelf',
    excerpt: ref.query
      ? isZh
        ? `检索词：${ref.query}`
        : `Search query: ${ref.query}`
      : undefined,
    domain,
    fetchedAt: Date.now(),
  }
}

export async function fetchHubEntityPreview(
  ref: HubEntityRef,
  options?: { force?: boolean },
): Promise<HubEntityPreview> {
  if (!options?.force) {
    const cached = peekCachedHubEntityPreview(ref)
    if (cached && (cached.body || cached.excerpt)) {
      return cached
    }
  }
  const key = hubEntityKey(ref)
  const existing = inflightPreviews.get(key)
  if (existing) return existing

  const task = loadHubEntityPreviewUncached(ref)
    .then((resolved) => {
      const cachedSeed = previewCache.get(key)
      const merged: Omit<HubEntityPreview, 'fetchedAt'> = {
        ...cachedSeed,
        ...resolved,
        title: resolved.title || cachedSeed?.title || hubEntitySummaryLabel(ref, interfaceLanguage() === 'zh-CN'),
        excerpt: resolved.excerpt || cachedSeed?.excerpt,
        body: resolved.body || cachedSeed?.body || cachedSeed?.excerpt,
        url: resolved.url || cachedSeed?.url,
      }
      primeHubEntityPreview(ref, merged)
      return previewCache.get(key)!
    })
    .finally(() => {
      inflightPreviews.delete(key)
    })

  inflightPreviews.set(key, task)
  return task
}

export function prefetchHubEntityPreview(ref: HubEntityRef): void {
  const cached = peekCachedHubEntityPreview(ref)
  if (cached && (cached.body || cached.excerpt)) return
  void fetchHubEntityPreview(ref).catch(() => {})
}

export async function openHubEntity(ref: HubEntityRef, options?: OpenHubEntityOptions): Promise<void> {
  if (options?.mode === 'peek' || options?.openSplit) {
    prefetchHubEntityPreview(ref)
    openHubSplit(ref, {
      pinned: options.pinned,
      widthRatio: options.widthRatio,
      sourceDomain: options.sourceDomain,
      origin: options.origin,
    })
    return
  }

  // Only dismiss unpinned overlay split when jumping to a full view; preserve pinned co-reading split.
  if (!getHubSplitState().pinned) {
    closeHubSplit()
  }

  let resolvedRef = ref
  if (
    resolvedRef.kind === 'chat' &&
    resolvedRef.messageId &&
    (resolvedRef.channelId === '__resolve__' || resolvedRef.conversation === 'channel:__resolve__')
  ) {
    try {
      const post = await api.call<{ id: string; channelId?: string }>('channel.post', { id: resolvedRef.messageId })
      if (post?.channelId) {
        resolvedRef = {
          ...resolvedRef,
          channelId: post.channelId,
          conversation: `channel:${post.channelId}`,
        }
      }
    } catch {
      return
    }
  }

  const isZh = interfaceLanguage() === 'zh-CN'
  const domain = hubEntityDomain(resolvedRef)

  // Publish deterministic reactive route intent before switching views so target views consume it
  // either immediately (if already mounted) or on mount without sessionStorage or window event races.
  dispatchHubRouteIntent(resolvedRef, {
    domain,
    highlightQuote: options?.highlightQuote,
    openSplit: false,
  })

  if (resolvedRef.kind === 'chat') {
    const isInbox = resolvedRef.conversation === 'inbox'
    const sep = resolvedRef.conversation.indexOf(':')
    const prefix = sep > 0 ? resolvedRef.conversation.slice(0, sep) : 'employee'
    const rawId = sep > 0 ? resolvedRef.conversation.slice(sep + 1) : resolvedRef.conversation
    await api
      .call('view.open', {
        kind: 'messages',
        ...(isInbox || prefix === 'channel'
          ? {}
          : prefix === 'group'
            ? { chatId: rawId }
            : { employee: rawId }),
      })
      .catch(() => {})
  } else if (resolvedRef.kind === 'library') {
    const viewSection =
      resolvedRef.section === 'hosts'
        ? 'hosts'
        : resolvedRef.section === 'search' || resolvedRef.query
          ? 'search'
          : resolvedRef.section === 'overview'
            ? 'overview'
            : 'files'
    await api
      .call('view.open', {
        kind: 'settings',
        settings: 'library',
        librarySection: viewSection,
        ...(resolvedRef.hostId ? { libraryHostId: resolvedRef.hostId } : {}),
        ...(resolvedRef.query ? { libraryQuery: resolvedRef.query } : {}),
      })
      .catch(() => {})
  }

  if (options?.recordHistory !== false) {
    recordHubHistoryLocation(resolvedRef, { crossJump: true })
  }

  if (options?.origin?.onReturn) {
    const returnFn = options.origin.onReturn
    emitAmbientFeedback({
      icon: 'arrow-left',
      tone: 'info',
      dedupeKey: 'hub-origin-return',
      label: hubEntitySummaryLabel(resolvedRef, isZh),
      durationMs: 6500,
      action: {
        label: isZh ? `← 返回 ${options.origin.label}` : `← Back to ${options.origin.label}`,
        onClick: returnFn,
      },
    })
  }
}

/** Alias kept for ergonomics and cross-track compatibility. */
export const navigateHubEntity = openHubEntity

export async function openHubEntityUri(uri: string, options?: OpenHubEntityOptions): Promise<boolean> {
  const parsed = parseHubEntityUri(uri)
  if (!parsed) return false
  await openHubEntity(parsed, options)
  return true
}

export function installGlobalHubEntityEventListener(): () => void {
  if (typeof window === 'undefined') return () => {}
  hubEntityListenerRefCount++
  if (!globalEntityListenerBound) {
    globalEntityListenerBound = true
    window.addEventListener(HUB_OPEN_ENTITY_EVENT, onHubOpenEntity)
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    hubEntityListenerRefCount = Math.max(0, hubEntityListenerRefCount - 1)
    if (hubEntityListenerRefCount === 0 && globalEntityListenerBound) {
      globalEntityListenerBound = false
      window.removeEventListener(HUB_OPEN_ENTITY_EVENT, onHubOpenEntity)
    }
  }
}
