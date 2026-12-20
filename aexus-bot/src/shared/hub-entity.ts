/**
 * Zero-dependency cross-view entity reference & `aexus://` deep-link protocol.
 * Unifies Bots (`messages` / `chat`), News (`news` / `channel:*`), and Library (`library`)
 * with 0 runtime imports so `test/architecture-boundaries-test.mjs` stays strictly cycle-free.
 */

export type HubEntityRef =
  | {
      kind: 'chat'
      conversation: string
      messageId?: string
      channelId?: string
      sourceId?: string
      quote?: string
      quoteOffset?: number
      title?: string
    }
  | {
      kind: 'library'
      section?: 'overview' | 'files' | 'search' | 'hosts' | 'saved-clips'
      folderId?: string
      hostId?: string
      filePath?: string
      assetPath?: string
      query?: string
      title?: string
    }

export type HubViewDomain = 'bots' | 'news' | 'library'

export type HubNavigationIntent = {
  intentId: number
  domain: HubViewDomain
  entityRef: HubEntityRef
  highlightQuote?: string
  openSplit?: boolean
  timestamp: number
}

export type HubSplitState = {
  open: boolean
  pinned: boolean
  widthRatio: number
  ref: HubEntityRef | null
  sourceDomain?: HubViewDomain
}

/** Truncates UTF-16 strings without splitting surrogate pairs and replaces lone surrogates so encodeURIComponent never throws URIError. */
function sliceWellFormed(raw: string, maxUnits: number): string {
  let out = raw
  if (out.length > maxUnits) {
    let end = maxUnits
    if (end > 0) {
      const prev = out.charCodeAt(end - 1)
      if (prev >= 0xd800 && prev <= 0xdbff) end -= 1
    }
    out = out.slice(0, end)
  }
  if (typeof (out as string & { toWellFormed?: () => string }).toWellFormed === 'function') {
    return (out as string & { toWellFormed: () => string }).toWellFormed()
  }
  return out.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

function cleanStr(value: unknown, maxLen = 400): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim()
  if (!trimmed) return undefined
  return sliceWellFormed(trimmed, maxLen)
}

function cleanPositiveInt(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.floor(n)
}

export function isHubEntityUri(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  return /^aexus:\/\//i.test(raw.trim())
}

function escapeMarkdownUriParens(uri: string): string {
  return uri.replace(/\(/g, '%28').replace(/\)/g, '%29')
}

export function formatNewsPostUri(channelId: string, postId: string): string {
  return escapeMarkdownUriParens(`aexus://news/${encodeURIComponent(channelId)}/${encodeURIComponent(postId)}`)
}

export function formatHubEntityUri(ref: HubEntityRef): string {
  const params = new URLSearchParams()
  const cleanTitle = cleanStr(ref.title, 180)
  if (cleanTitle) params.set('title', cleanTitle)

  if (ref.kind === 'chat') {
    const cleanChannel = cleanStr(ref.channelId, 160)
    const conv = cleanStr(ref.conversation, 200) || (cleanChannel ? `channel:${cleanChannel}` : '')
    const pathPart = encodeURIComponent(conv || 'inbox')
    const cleanMsg = cleanStr(ref.messageId, 160)
    const cleanSrc = cleanStr(ref.sourceId, 160)
    const cleanQuote = cleanStr(ref.quote, 240)
    if (cleanMsg) params.set('msg', cleanMsg)
    if (cleanChannel) params.set('channel', cleanChannel)
    if (cleanSrc) params.set('source', cleanSrc)
    if (cleanQuote) params.set('quote', cleanQuote)
    if (typeof ref.quoteOffset === 'number' && Number.isFinite(ref.quoteOffset) && ref.quoteOffset >= 0) {
      params.set('offset', String(Math.floor(ref.quoteOffset)))
    }
    const qs = params.toString()
    return escapeMarkdownUriParens(`aexus://chat/${pathPart}${qs ? `?${qs}` : ''}`)
  }

  const sec = ref.section || 'files'
  const cleanFolder = cleanStr(ref.folderId, 240)
  const cleanHost = cleanStr(ref.hostId, 160)
  const cleanFilePath = cleanStr(ref.filePath ?? ref.assetPath, 400)
  const cleanQuery = cleanStr(ref.query, 160)
  if (cleanFolder) params.set('folder', cleanFolder)
  if (cleanHost) params.set('host', cleanHost)
  if (cleanFilePath) params.set('path', cleanFilePath)
  if (cleanQuery) params.set('q', cleanQuery)
  const qs = params.toString()
  return escapeMarkdownUriParens(`aexus://library/${encodeURIComponent(sec)}${qs ? `?${qs}` : ''}`)
}

function safeDecode(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

export function parseHubEntityUri(raw: unknown): HubEntityRef | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || !/^aexus:\/\//i.test(trimmed)) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  const host = parsed.hostname.toLowerCase()
  const rawPath = parsed.pathname.replace(/^\/+|\/+$/g, '')
  const firstSeg = rawPath ? safeDecode(rawPath.split('/')[0]) : ''
  const sp = parsed.searchParams
  const hashFrag = parsed.hash ? safeDecode(parsed.hash.slice(1)) : ''
  const title = cleanStr(sp.get('title'), 180)

  if (host === 'chat' || host === 'messages' || host === 'news') {
    const segs = rawPath ? rawPath.split('/').map(safeDecode).filter(Boolean) : []
    const channelParam = cleanStr(sp.get('channel') ?? sp.get('channelId'), 160)
    const empParam = cleanStr(sp.get('employee') ?? sp.get('employeeId'), 160)
    const groupParam = cleanStr(sp.get('chat') ?? sp.get('chatId') ?? sp.get('groupId'), 160)
    let pathConv = cleanStr(firstSeg, 200) || ''
    let pathMessageId: string | undefined
    if (host === 'news') {
      if (segs.length >= 2) {
        const seg0 = cleanStr(segs[0], 160) || ''
        const seg1 = cleanStr(segs[1], 160) || ''
        if (seg0 === 'post' || seg0 === 'posts' || seg0 === 'item') {
          pathConv = 'channel:__resolve__'
          pathMessageId = seg1 || undefined
        } else if (seg0 === 'channel' && segs.length >= 3) {
          pathConv = seg1 ? `channel:${seg1}` : ''
          pathMessageId = cleanStr(segs[2], 160)
        } else if (seg0 === 'channel') {
          pathConv = seg1 ? `channel:${seg1}` : ''
        } else {
          pathConv = seg0.startsWith('channel:') ? seg0 : `channel:${seg0}`
          pathMessageId = seg1 || undefined
        }
      } else if (segs.length === 1) {
        const only = cleanStr(segs[0], 160) || ''
        if (/^np_/i.test(only)) {
          pathConv = 'channel:__resolve__'
          pathMessageId = only
        } else if (only && only !== 'inbox') {
          pathConv = only.startsWith('channel:') ? only : `channel:${only}`
        } else {
          pathConv = ''
        }
      }
    } else if (pathConv === 'inbox') pathConv = ''
    else if ((pathConv === 'channel' || pathConv === 'employee' || pathConv === 'group') && rawPath.includes('/')) {
      const rest = cleanStr(safeDecode(rawPath.split('/').slice(1).join('/')), 180)
      pathConv = rest ? `${pathConv}:${rest}` : ''
    } else if (pathConv === 'channel' || pathConv === 'employee' || pathConv === 'group') {
      pathConv = ''
    }
    const conversation =
      cleanStr(sp.get('conversation'), 200) ||
      pathConv ||
      (channelParam ? `channel:${channelParam}` : '') ||
      (groupParam ? `group:${groupParam}` : '') ||
      (empParam ? `employee:${empParam}` : '') ||
      (firstSeg === 'inbox' ? 'inbox' : '')

    const messageId =
      cleanStr(sp.get('msg') ?? sp.get('messageId') ?? sp.get('post') ?? sp.get('postId'), 160) ||
      pathMessageId ||
      cleanStr(hashFrag, 160)
    const sourceId = cleanStr(sp.get('source') ?? sp.get('sourceId'), 160)
    const quote = cleanStr(sp.get('quote'), 300)
    const quoteOffset = cleanPositiveInt(sp.get('offset') ?? sp.get('quoteOffset'))
    const channelId =
      channelParam || (conversation.startsWith('channel:') ? conversation.slice('channel:'.length) : undefined)

    if (!conversation) return null
    return {
      kind: 'chat',
      conversation,
      ...(messageId ? { messageId } : {}),
      ...(channelId ? { channelId } : {}),
      ...(sourceId ? { sourceId } : {}),
      ...(quote ? { quote } : {}),
      ...(quoteOffset !== undefined ? { quoteOffset } : {}),
      ...(title ? { title } : {}),
    }
  }

  if (host === 'library') {
    const allowedSections = new Set(['overview', 'files', 'search', 'hosts', 'saved-clips'])
    const secCandidate = cleanStr(sp.get('section') ?? firstSeg, 40)
    const section = secCandidate && allowedSections.has(secCandidate)
      ? (secCandidate as Extract<HubEntityRef, { kind: 'library' }>['section'])
      : undefined
    const folderId = cleanStr(sp.get('folder') ?? sp.get('folderId'), 240)
    const hostId = cleanStr(sp.get('host') ?? sp.get('hostId'), 160)
    const filePath = cleanStr(sp.get('path') ?? sp.get('filePath') ?? sp.get('assetPath'), 400)
    const query = cleanStr(sp.get('q') ?? sp.get('query'), 200)
    return {
      kind: 'library',
      ...(section ? { section } : {}),
      ...(folderId ? { folderId } : {}),
      ...(hostId ? { hostId } : {}),
      ...(filePath ? { filePath, assetPath: filePath } : {}),
      ...(query ? { query } : {}),
      ...(title ? { title } : {}),
    }
  }

  return null
}

export function hubEntityDomain(ref: HubEntityRef): HubViewDomain {
  if (ref.kind === 'chat') {
    if (ref.channelId || ref.conversation.startsWith('channel:')) return 'news'
    return 'bots'
  }
  return 'library'
}

export function hubEntityKey(ref: HubEntityRef): string {
  if (ref.kind === 'chat') {
    return `chat:${ref.conversation}:${ref.sourceId ?? ''}:${ref.messageId ?? ''}`
  }
  return `library:${ref.section ?? 'files'}:${ref.folderId ?? ''}:${ref.hostId ?? ''}:${ref.filePath ?? ref.assetPath ?? ''}:${ref.query ?? ''}`
}

export function hubEntitySummaryLabel(ref: HubEntityRef, isZh = false): string {
  if (ref.title) return ref.title
  if (ref.kind === 'chat') {
    if (ref.channelId || ref.conversation.startsWith('channel:')) return isZh ? '频道原帖' : 'Channel Post'
    if (ref.conversation.startsWith('group:')) return isZh ? '协作组消息' : 'Group Message'
    return isZh ? 'Bot 对话' : 'Bot Chat'
  }
  const pathVal = ref.filePath ?? ref.assetPath
  if (pathVal) {
    const tail = pathVal.includes('|') ? safeDecode(pathVal.slice(pathVal.indexOf('|') + 1)) : pathVal
    const base = tail.split('/').pop() || tail
    if (base) return base
  }
  if (ref.section === 'saved-clips') return isZh ? '已收藏情报' : 'Saved Clips'
  return isZh ? '知识馆藏' : 'Library'
}
