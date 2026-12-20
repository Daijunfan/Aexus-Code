import { randomUUID } from 'node:crypto'
import type { SQLInputValue } from 'node:sqlite'
import { normalizeChannelFilter } from '../shared/channel-filter'
import {
  CHANNEL_PLATFORM_NAMES, CHANNEL_PLUGINS, CHANNEL_POLL_SECONDS,
  type ChannelAcknowledgment, type ChannelReadEntry, type ChannelReadState,
  type ChannelReadSummary, type ChannelRecord, type ChannelSource,
  type ChannelSourceInput, type ChannelSourcePatch, type ChannelView,
} from '../shared/channels'
import { knowledgeSource } from '../shared/knowledge-sources'
import { safeJsonParse } from '../shared/text'
import { isAppAdministrator, requestContext, requireAppAdministrator } from './authorization'
import {
  canDiscoverChannel, channelReaderIds, filterReadableNewsSources,
  requireChannelSourceReader, requireDiscoverableChannel,
} from './channel-access'
import { sourceAvatar } from './channel-avatars'
import { channelAdminIds } from './channel-discussion'
import { assertExternalChannel, channelEngine, customChannelAvatar } from './channel-engines'
import { validateChannelSources } from './channel-filters'
import { channelOffices } from './channel-members'
import {
  channelFail as fail, channelFields as fields, channelOptionalText as optionalText,
  channelPositive as positive, channelRow, channelText as text, sourceRow,
} from './channel-publishing'
import { orderedChannelSources } from './channel-source-order'
import { effectiveChannelStorage, listAllChannelStorage, parseChannelStorage } from './channel-storage'
import {
  all, archiveAvatars, archiveSources, canonicalChannelId, changeChannelConfig, changed,
  onChannelStatsAcknowledge, onChannelStatsSourceChange, one, recomputeChannelStats,
  run, transaction, type Row,
} from './channel-store'
import { listCloudHosts } from './cloud-hosts'
import { activeEmployeeIds } from './employee-index'

const record = (row: Row): ChannelRecord => ({
  ...channelOffices(row.id), readerIds: channelReaderIds(row.id), id: row.id, name: row.name, kind: row.kind,
  createdAt: row.created_at, updatedAt: row.updated_at, adminIds: channelAdminIds(row.id), revision: row.revision, engine: channelEngine(row.id),
})

const cmpBin = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const unreadEntries =
  "SELECT p.id,'news' AS kind,p.published_at AS time FROM posts p JOIN sources s ON s.id=p.source_id LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE s.channel_id=? AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND r.entry_id IS NULL UNION ALL SELECT m.id,'message' AS kind,m.created_at AS time FROM channel_messages m LEFT JOIN channel_user_reads r ON r.entry_id=m.id WHERE m.channel_id=? AND json_extract(m.author,'$.kind')='agent' AND r.entry_id IS NULL"

export function readSummary(id: string, now = Date.now()): ChannelReadSummary {
  if (archiveSources.size) {
    const archIds = all('SELECT id FROM sources WHERE channel_id=?', id).map((r) => String(r.id)).filter((sid) => archiveSources.has(sid))
    if (archIds.length) {
      const archJson = JSON.stringify(archIds)
      const localFirst = one(
        "SELECT id,kind,time,COUNT(*) OVER() AS count FROM (SELECT p.id,'news' AS kind,p.published_at AS time FROM posts p JOIN sources s ON s.id=p.source_id LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE s.channel_id=? AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND p.source_id NOT IN (SELECT value FROM json_each(?)) AND r.entry_id IS NULL UNION ALL SELECT m.id,'message' AS kind,m.created_at AS time FROM channel_messages m LEFT JOIN channel_user_reads r ON r.entry_id=m.id WHERE m.channel_id=? AND json_extract(m.author,'$.kind')='agent' AND r.entry_id IS NULL) ORDER BY time ASC,id COLLATE BINARY ASC LIMIT 1",
        id, now, archJson, id,
      )
      const summaries = archIds.map((sid) => archiveSources.get(sid)!)
      const firstArch = summaries.flatMap((r) => (r.firstUnread ? [r.firstUnread] : [])).sort((a, b) => a.published_at - b.published_at || cmpBin(String(a.id), String(b.id)))[0]
      const cands = [
        ...(localFirst ? [{ id: String(localFirst.id), kind: localFirst.kind as 'news' | 'message', time: Number(localFirst.time) }] : []),
        ...(firstArch ? [{ id: String(firstArch.id), kind: 'news' as const, time: Number(firstArch.published_at) }] : []),
      ].sort((a, b) => a.time - b.time || cmpBin(a.id, b.id))
      return {
        unreadCount: Number(localFirst?.count ?? 0) + summaries.reduce((n, r) => n + r.unread, 0),
        ...(cands[0] ? { firstUnread: { id: cands[0].id, kind: cands[0].kind } } : {}),
      }
    }
  }
  const first = one('SELECT id,kind,COUNT(*) OVER() AS count FROM (' + unreadEntries + ') ORDER BY time,id COLLATE BINARY LIMIT 1', id, now, id)
  return { unreadCount: Number(first?.count ?? 0), ...(first ? { firstUnread: { id: first.id, kind: first.kind } } : {}) }
}

export function readEntryIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 200 || input.some((id) => typeof id !== 'string' || !id || id !== id.trim())) {
    throw fail('Choose up to 200 channel entry IDs')
  }
  return [...new Set(input)] as string[]
}

function userReadEntries(channelId: string, ids: string[], now: number): Row[] {
  if (!ids.length) return []
  const postIds: string[] = []
  const msgIds: string[] = []
  for (const id of ids) (id.startsWith('np_') ? postIds : msgIds).push(id)
  const byId = new Map<string, Row>()
  if (postIds.length) {
    for (const row of all("SELECT p.id,s.channel_id,p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AS visible,1 AS incoming,r.entry_id AS known,r.read_at FROM posts p JOIN sources s ON s.id=p.source_id LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE p.id IN (SELECT value FROM json_each(?))", now, JSON.stringify(postIds))) {
      byId.set(String(row.id), row)
    }
  }
  if (msgIds.length) {
    for (const row of all("SELECT m.id,m.channel_id,1 AS visible,json_extract(m.author,'$.kind')='agent' AS incoming,r.entry_id AS known,r.read_at FROM channel_messages m LEFT JOIN channel_user_reads r ON r.entry_id=m.id WHERE m.id IN (SELECT value FROM json_each(?))", JSON.stringify(msgIds))) {
      byId.set(String(row.id), row)
    }
  }
  const result: Row[] = []
  for (const id of ids) {
    const row = byId.get(id)
    if (!row || !row.visible) continue
    if (row.channel_id !== channelId) throw fail('Entry belongs to another channel', 'CHANNEL_ENTRY_SCOPE_MISMATCH', 403)
    result.push(row)
  }
  return result
}

export function channelReadState(args: Record<string, any>): ChannelReadState {
  fields(args, ['id', 'entryIds'])
  const channel = channelRow(args.id)
  const ids = readEntryIds(args.entryIds)
  const now = Date.now()
  const entries: ChannelReadEntry[] = userReadEntries(channel.id, ids, now).map((row) => ({
    id: row.id,
    state: !row.incoming ? 'read' : !row.known ? 'unread' : row.read_at === null ? 'unknown' : 'read',
    ...(row.incoming && row.read_at !== null ? { readAt: row.read_at } : {}),
  }))
  return { id: channel.id, entries, ...readSummary(channel.id, now) }
}

export function acknowledgeChannel(args: Record<string, any>, notify = true, readAt = Date.now()): ChannelAcknowledgment {
  requireAppAdministrator()
  fields(args, ['id', 'entryIds', 'all', 'sourceId', 'sourceIds'])
  if ((args.sourceId !== undefined || args.sourceIds !== undefined) && args.all !== true) throw fail('Source reading requires explicit all:true')
  if ((args.all !== undefined && args.all !== true) || (args.all === true && args.entryIds !== undefined) || (args.all === undefined && args.entryIds === undefined)) {
    throw fail('Choose entryIds or all:true')
  }
  const channel = channelRow(args.id)
  const ids = args.all ? [] : readEntryIds(args.entryIds)
  const now = readAt
  const selected = normalizeChannelFilter({ sourceId: args.sourceId, sourceIds: args.sourceIds })
  validateChannelSources(selected, channel.id)
  let changedIds: string[] = []
  const result = transaction(() => {
    if (selected.sourceIds) {
      const count = Number(run("INSERT INTO channel_user_reads(entry_id,read_at) SELECT p.id,? FROM posts p LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE p.source_id IN (SELECT value FROM json_each(?)) AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND p.received_at<=? AND r.entry_id IS NULL", now, JSON.stringify(selected.sourceIds), now, now).changes)
      const sum = readSummary(channel.id, now)
      onChannelStatsAcknowledge(channel.id, sum, now)
      return { acknowledged: true as const, id: channel.id, all: true as const, acknowledgedCount: count, ...sum }
    }
    if (args.all) {
      const count = Number(run('INSERT INTO channel_user_reads(entry_id,read_at) SELECT id,? FROM (' + unreadEntries + ") WHERE id NOT IN (SELECT id FROM posts WHERE received_at>?) AND (kind<>'message' OR time<=?)", now, channel.id, now, channel.id, now, now).changes)
      const sum = readSummary(channel.id, now)
      onChannelStatsAcknowledge(channel.id, sum, now)
      return { acknowledged: true as const, id: channel.id, all: true as const, acknowledgedCount: count, ...sum }
    }
    const entries = userReadEntries(channel.id, ids, now)
    changedIds = entries.filter((row) => row.incoming && (!row.known || row.read_at === null)).map((row) => String(row.id))
    if (changedIds.length) {
      run('INSERT INTO channel_user_reads(entry_id,read_at) SELECT value,? FROM json_each(?) WHERE 1 ON CONFLICT(entry_id) DO UPDATE SET read_at=excluded.read_at WHERE channel_user_reads.read_at IS NULL', now, JSON.stringify(changedIds))
    }
    const sum = readSummary(channel.id, now)
    onChannelStatsAcknowledge(channel.id, sum, now)
    return { acknowledged: true as const, id: channel.id, entryIds: entries.map((r) => r.id), acknowledgedCount: changedIds.length, ...sum }
  })
  if (notify && result.acknowledgedCount) changed('reads', { channelIds: [channel.id], ...(args.all ? {} : { entryIds: changedIds }) })
  return result
}

export function createChannel(name: string, kind: ChannelRecord['kind'] = 'custom', explicitId?: string): Row {
  const now = Date.now()
  const id = explicitId ?? 'nc_' + randomUUID()
  run('INSERT INTO channels(id,name,kind,created_at,updated_at) VALUES(?,?,?,?,?)', id, name, kind, now, now)
  return channelRow(id)
}

function defaultChannel(plugin: ChannelSourceInput['plugin']) {
  return one('SELECT * FROM channels WHERE kind=? AND id NOT IN (SELECT alias FROM channel_aliases) ORDER BY created_at LIMIT 1', plugin) ?? createChannel(CHANNEL_PLATFORM_NAMES[plugin], plugin)
}

function sourceIdentity(plugin: ChannelSourceInput['plugin'], locator: string) {
  if (plugin === 'zhihu' || plugin === 'linkedin' || plugin === 'reddit') return knowledgeSource(plugin, locator).identity
  const value = locator.trim().replace(/\/+$/, '')
  if (plugin === 'telegram') {
    const link = value.match(/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\/(?:s\/)?([a-z\d_]+)(?:\/\d+)?(?:[?#].*)?$/i)
    if (link && !['c', 'joinchat', 'addlist'].includes(link[1].toLowerCase())) return link[1].toLowerCase()
    return /^@?[a-z\d_]+$/i.test(value) ? value.replace(/^@/, '').toLowerCase() : value
  }
  const url = value.match(/^https?:\/\/([^/?#]+)(\/[^?#]*)?(?:[?#].*)?$/i)
  const hosts = plugin === 'x' ? ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'] : ['youtube.com', 'www.youtube.com', 'm.youtube.com']
  const invalid = () => fail(plugin === 'x' ? 'Use a valid X author handle or profile URL' : 'Use a YouTube author handle or channel homepage URL', 'INVALID_SOURCE_LOCATOR')
  if (url && !hosts.includes(url[1].toLowerCase())) throw invalid()
  let target = url ? (url[2] ?? '').replace(/^\/|\/+$/g, '') : value
  if (plugin === 'x') {
    target = target.replace(/^@/, '').toLowerCase()
    if (!/^[a-z\d_]{1,15}$/.test(target) || ['home', 'explore', 'search', 'settings', 'notifications', 'messages', 'i', 'intent', 'share', 'login', 'signup', 'compose'].includes(target)) throw invalid()
    return target
  }
  if (!url && !value.startsWith('@')) throw invalid()
  target = target.replace(/\/(videos|shorts|streams|featured|about|playlists|community)$/, '')
  const creator = target.match(/^(?:@([\p{L}\p{N}_.-]+)|channel\/(UC[\p{L}\p{N}_-]+)|(?:c\/|user\/)?([\p{L}\p{N}_.-]+))$/u)
  if (!creator || ['watch', 'playlist', 'shorts', 'live', 'feed'].includes(target.toLowerCase())) throw invalid()
  return creator[1] ? '@' + creator[1].toLowerCase() : (creator[2] ?? target)
}

function sourceProfileUrl(row: Row) {
  if (row.plugin === 'zhihu' || row.plugin === 'linkedin' || row.plugin === 'reddit') return knowledgeSource(row.plugin, row.locator).url
  if (row.plugin === 'x') return 'https://x.com/' + sourceIdentity('x', row.locator)
  if (row.plugin === 'youtube') {
    const target = sourceIdentity('youtube', row.locator)
    return 'https://www.youtube.com/' + (target.startsWith('UC') ? 'channel/' + target : target.startsWith('@') ? target : '@' + target)
  }
  if (row.plugin === 'telegram') {
    if (/^https:\/\/t\.me\//i.test(row.locator)) return row.locator
    if (/^@?[a-zA-Z_][a-zA-Z0-9_]*$/.test(row.locator)) return 'https://t.me/' + row.locator.replace(/^@/, '')
  }
  return undefined
}

function sourceRecord(row: Row, sha256?: string, avatar?: Row): ChannelSource {
  const authorUrl = avatar?.author_url || sourceProfileUrl(row)
  return {
    ...(authorUrl ? { authorUrl } : {}), ...(sha256 ? { sourceAvatar: { sourceId: row.id, sha256 } } : {}),
    id: row.id, plugin: row.plugin, targetId: row.target_id, locator: row.locator, name: row.name, enabled: !!row.enabled,
    pollSeconds: row.poll_seconds, channelId: row.channel_id, createdAt: row.created_at, updatedAt: row.updated_at,
    ...(avatar ? { avatar: { postId: avatar.id, mediaId: avatar.avatar_media_id } } : {}),
  }
}

function source(row: Row): ChannelSource {
  const avatar = one("SELECT id,avatar_media_id,author_url FROM posts WHERE source_id=? AND state='active' AND (saved_at IS NOT NULL OR expires_at>?) AND avatar_media_id IS NOT NULL ORDER BY published_at DESC,id DESC LIMIT 1", row.id, Date.now())
  return sourceRecord(row, sourceAvatar(row.id)?.sha256, avatar)
}

function sourcesBatch(rows: Row[]): ChannelSource[] {
  if (!rows.length) return []
  if (rows.length === 1) return [source(rows[0])]
  const now = Date.now()
  const idsJson = JSON.stringify(rows.map((row) => String(row.id)))
  const postAvatarBySource = new Map<string, Row>()
  for (const item of all("SELECT source_id,id,avatar_media_id,author_url FROM (SELECT source_id,id,avatar_media_id,author_url,ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY published_at DESC,id DESC) AS rn FROM posts WHERE source_id IN (SELECT value FROM json_each(?)) AND state='active' AND (saved_at IS NOT NULL OR expires_at>?) AND avatar_media_id IS NOT NULL) WHERE rn=1", idsJson, now)) {
    postAvatarBySource.set(String(item.source_id), item)
  }
  const nativeShaBySource = new Map<string, string>()
  for (const item of all('SELECT source_id,sha256 FROM source_avatars WHERE source_id IN (SELECT value FROM json_each(?))', idsJson)) {
    nativeShaBySource.set(String(item.source_id), String(item.sha256))
  }
  return rows.map((row) => sourceRecord(row, nativeShaBySource.get(row.id) ?? archiveAvatars.get(row.id)?.sha256, postAvatarBySource.get(row.id)))
}

export function addSource(args: ChannelSourceInput): ChannelSource {
  fields(args as any, ['plugin', 'targetId', 'locator', 'name', 'enabled', 'pollSeconds', 'channelId'])
  if (!CHANNEL_PLUGINS.includes(args.plugin)) throw fail('Choose Telegram, X, YouTube, Zhihu, LinkedIn or Reddit')
  const locator = text(args.locator, 'source locator', 4096)
  const targetId = optionalText(args.targetId, 'target ID', 4096) ?? args.plugin + ':' + locator.replace(/\/$/, '')
  const name = optionalText(args.name, 'source name') ?? locator
  if (args.enabled !== undefined && typeof args.enabled !== 'boolean') throw fail('enabled must be boolean')
  const identity = sourceIdentity(args.plugin, locator)
  const existing = one('SELECT * FROM sources WHERE plugin=? AND target_id=?', args.plugin, targetId) ?? all('SELECT * FROM sources WHERE plugin=?', args.plugin).find((row) => sourceIdentity(args.plugin, row.locator) === identity)
  if (existing) {
    if (sourceIdentity(args.plugin, existing.locator) !== identity) throw fail('An existing source cannot change authors; follow a new source instead', 'SOURCE_ID_CONFLICT', 409)
    return updateSource(existing.id, { ...(args.name !== undefined ? { name } : {}), enabled: args.enabled ?? true, ...(args.pollSeconds !== undefined ? { pollSeconds: args.pollSeconds } : {}), ...(args.channelId ? { channelId: args.channelId } : {}) })
  }
  if (one('SELECT id FROM sources WHERE target_id=?', targetId)) throw fail('Target ID is already used by another source', 'SOURCE_ID_CONFLICT', 409)
  if (args.channelId) assertExternalChannel(args.channelId)
  const id = 'ns_' + randomUUID()
  changeChannelConfig('sources', () => {
    const channel = args.channelId ? channelRow(args.channelId) : defaultChannel(args.plugin)
    const now = Date.now()
    run('INSERT INTO sources VALUES(?,?,?,?,?,?,?,?,?,?)', id, args.plugin, targetId, locator, name, Number(args.enabled ?? true), args.pollSeconds === undefined ? CHANNEL_POLL_SECONDS[args.plugin] : positive(args.pollSeconds, 'poll interval'), channel.id, now, now)
    onChannelStatsSourceChange(channel.id, now)
    return [channel.id]
  })
  return source(sourceRow(id))
}

export function updateSource(id: unknown, patch: ChannelSourcePatch): ChannelSource {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw fail('Provide a source patch')
  fields(patch as any, ['name', 'locator', 'enabled', 'pollSeconds', 'channelId'])
  const row = sourceRow(id)
  if (row.plugin === 'employee') throw fail('Manage publishing employees through channel membership, not source settings')
  if (row.plugin === 'process' && (patch.locator !== undefined || (patch.channelId !== undefined && patch.channelId !== row.channel_id))) {
    throw fail('A process source keeps its configured identity and channel')
  }
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw fail('enabled must be boolean')
  if (patch.locator !== undefined && sourceIdentity(row.plugin, text(patch.locator, 'source locator', 4096)) !== sourceIdentity(row.plugin, row.locator)) {
    throw fail('An existing source cannot change authors; follow a new source instead', 'SOURCE_ID_CONFLICT', 409)
  }
  if (patch.channelId !== undefined) {
    const target = canonicalChannelId(patch.channelId)
    channelRow(target)
    assertExternalChannel(target)
    patch = { ...patch, channelId: target }
  }
  const nextName = patch.name === undefined ? row.name : text(patch.name, 'source name')
  const nextChannelId = patch.channelId ?? row.channel_id
  const now = Date.now()
  changeChannelConfig('sources', () => {
    run('UPDATE sources SET name=?,locator=?,enabled=?,poll_seconds=?,channel_id=?,updated_at=? WHERE id=?', nextName, patch.locator === undefined ? row.locator : text(patch.locator, 'source locator', 4096), patch.enabled === undefined ? row.enabled : Number(patch.enabled), patch.pollSeconds === undefined ? row.poll_seconds : positive(patch.pollSeconds, 'poll interval'), nextChannelId, now, row.id)
    if (nextChannelId !== row.channel_id) {
      run('DELETE FROM channel_access_rules WHERE channel_id=? AND source_id=?', row.channel_id, row.id)
      run('UPDATE channels SET revision=revision+1 WHERE id IN (?,?)', row.channel_id, nextChannelId)
      recomputeChannelStats(row.channel_id, now)
      recomputeChannelStats(nextChannelId, now)
    } else {
      onChannelStatsSourceChange(row.channel_id, now, patch.name !== undefined ? { sourceId: row.id, name: nextName } : undefined)
    }
    return [...new Set([row.channel_id, nextChannelId])]
  })
  return source(sourceRow(row.id))
}

export function listChannelSources(args: { channelId?: string; plugin?: string; includeDisabled?: boolean; query?: string } = {}): ChannelSource[] {
  fields(args as any, ['channelId', 'plugin', 'includeDisabled', 'query'])
  const where: string[] = []
  const values: SQLInputValue[] = []
  if (args.channelId) { requireDiscoverableChannel(args.channelId); where.push('channel_id=?'); values.push(canonicalChannelId(args.channelId)) }
  if (args.plugin) { where.push('plugin=?'); values.push(args.plugin) }
  if (!args.includeDisabled) where.push('enabled=1')
  const rows = filterReadableNewsSources(all('SELECT * FROM sources' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at,id', ...values) as (Row & { id: string; channel_id: string })[])
  const query = args.query?.trim().toLowerCase()
  const byChannel = new Map<string, Map<string, Row>>()
  for (const row of rows) {
    if (query && ![row.name, row.locator, row.target_id, row.plugin].join(' ').toLowerCase().includes(query)) continue
    let group = byChannel.get(row.channel_id)
    if (!group) byChannel.set(row.channel_id, (group = new Map()))
    group.set(row.id, row)
  }
  return sourcesBatch([...byChannel.keys()].sort((a, b) => a.localeCompare(b)).flatMap((id) => {
    const group = byChannel.get(id)!
    if (group.size === 1) return [...group.values()]
    return orderedChannelSources(id, [...group.keys()]).sourceIds.map((srcId) => group.get(srcId)!)
  }))
}

export function sourceInfo(args: Record<string, any>) {
  fields(args, ['id'])
  const row = sourceRow(args.id)
  requireChannelSourceReader(row.channel_id, row.id)
  const summary = archiveSources.get(row.id)
  const local = one("SELECT COUNT(*) total,MAX(published_at) last_at FROM posts WHERE source_id=? AND state='active'", row.id)!
  const latest = summary?.last
  const telegram = safeJsonParse<any>(latest?.telegram, undefined)
  return {
    ...source(row), channelName: channelRow(row.channel_id).name, postCount: Number(summary?.total ?? local.total),
    ...((latest?.published_at ?? local.last_at) !== null ? { lastPublishedAt: latest?.published_at ?? local.last_at } : {}),
    ...(telegram?.subscriberCount !== undefined ? { subscriberCount: telegram.subscriberCount } : {}), canManage: isAppAdministrator(),
  }
}

function compactPostExcerpt(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  return cleaned ? cleaned.slice(0, 160) : undefined
}

export function channelView(row: Row): ChannelView {
  const now = Date.now()
  const chSources = all('SELECT id,name FROM sources WHERE channel_id=?', row.id)
  const remote: Row[] = archiveSources.size ? chSources.flatMap((src) => { const v = archiveSources.get(src.id); return v ? [{ ...v, name: src.name }] : [] }) : []
  const archJson = remote.length ? JSON.stringify(chSources.map((s) => String(s.id)).filter((sid) => archiveSources.has(sid))) : null
  const counts = one("SELECT COUNT(*) AS count,SUM(p.saved_at IS NOT NULL) AS saved FROM posts p JOIN sources s ON s.id=p.source_id WHERE s.channel_id=? AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND (? IS NULL OR p.source_id NOT IN (SELECT value FROM json_each(?)))", row.id, now, archJson, archJson)!
  const last = one("SELECT p.id,p.title,substr(p.body,1,240) AS body,p.published_at,p.telegram,s.name FROM posts p JOIN sources s ON s.id=p.source_id WHERE s.channel_id=? AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND (? IS NULL OR p.source_id NOT IN (SELECT value FROM json_each(?))) ORDER BY p.published_at DESC,p.id DESC LIMIT 1", row.id, now, archJson, archJson)
  const customAvatar = customChannelAvatar(row.id)
  const avatarSource = row.kind === 'telegram' && Number(one('SELECT COUNT(*) n FROM sources WHERE channel_id=?', row.id)!.n) === 1
    ? one("SELECT id FROM sources WHERE channel_id=? AND plugin='telegram' ORDER BY created_at LIMIT 1", row.id)
    : undefined
  const nativeAvatar = avatarSource ? sourceAvatar(avatarSource.id) : undefined
  const avatar = avatarSource && nativeAvatar ? { id: avatarSource.id, sha256: nativeAvatar.sha256 } : undefined
  const lastMessage = one('SELECT id,text,created_at,author_name,author FROM channel_messages WHERE channel_id=? ORDER BY sequence DESC LIMIT 1', row.id)
  const latest = remote.filter((v) => v.last).sort((a, b) => b.last.published_at - a.last.published_at || cmpBin(String(b.last.id), String(a.last.id)))[0]
  const postCount = Number(counts.count ?? 0) + remote.reduce((n, v) => n + v.total, 0)
  const savedCount = Number(counts.saved ?? 0) + remote.reduce((n, v) => n + v.saved, 0)
  const useRemoteLast = Boolean(latest && (!last || latest.last.published_at > last.published_at || (latest.last.published_at === last.published_at && cmpBin(String(latest.last.id), String(last.id)) > 0)))
  const localSub = safeJsonParse<{ subscriberCount?: number }>(last?.telegram, {}).subscriberCount
  const archSub = safeJsonParse<{ subscriberCount?: number }>(latest?.last.telegram, {}).subscriberCount
  const remoteSubscribers = useRemoteLast ? (archSub ?? localSub) : (localSub ?? archSub)
  const storage = effectiveChannelStorage(row.id, row.name).storage
  const lastExcerpt = useRemoteLast ? compactPostExcerpt(latest.last.excerpt ?? latest.last.body) : compactPostExcerpt(last?.body)
  return {
    ...(remoteSubscribers !== undefined ? { subscriberCount: remoteSubscribers } : {}), ...record(row), storage, ...readSummary(row.id, now),
    ...(lastMessage ? { lastMessage: { id: lastMessage.id, text: lastMessage.text, createdAt: lastMessage.created_at, authorName: lastMessage.author_name, author: safeJsonParse(lastMessage.author, { kind: 'operator' as const }) } } : {}),
    ...(customAvatar ? { avatar: customAvatar } : avatar ? { avatar: { sourceId: avatar.id, sha256: avatar.sha256 } } : {}),
    sourceCount: Number(one('SELECT COUNT(*) AS count FROM sources WHERE channel_id=? AND enabled=1', row.id)!.count), postCount, savedCount,
    ...(useRemoteLast
      ? { lastPost: { id: latest.last.id, title: latest.last.title, ...(lastExcerpt ? { excerpt: lastExcerpt } : {}), publishedAt: latest.last.published_at, sourceName: latest.name } }
      : last ? { lastPost: { id: last.id, title: last.title, ...(lastExcerpt ? { excerpt: lastExcerpt } : {}), publishedAt: last.published_at, sourceName: last.name } } : {}),
  }
}

function memberRecord(row: Row): ChannelRecord {
  const value = record(row)
  if (value.engine?.kind === 'external') value.engine = { kind: 'external', location: value.engine.location }
  return value
}

export function getChannel(id: unknown): ChannelRecord {
  const row = channelRow(id)
  requireDiscoverableChannel(row.id)
  return isAppAdministrator() ? channelView(row) : memberRecord(row)
}

const CHANNEL_LIST_BATCH_SQL = `
SELECT
 c.id,c.name,c.kind,c.created_at,c.updated_at,c.admin_ids,c.revision,
 cst.config AS storage_config,cm.owner_id AS mem_owner_id,cm.member_ids AS mem_member_ids,
 cra.employee_ids AS read_employee_ids,ce.config AS engine_config,ca.sha256 AS custom_avatar_sha256,
 cs.channel_id AS stats_channel_id,cs.enabled_source_count,cs.active_post_count,cs.saved_post_count,
 cs.unread_count,cs.first_unread_id,cs.first_unread_kind,cs.last_post_id,cs.last_post_title,
 cs.last_post_at,cs.last_post_source_name,cs.last_msg_id,substr(lp.body,1,240) AS last_post_body,
 lp.telegram AS last_post_telegram,lm.text AS last_msg_text,lm.created_at AS last_msg_created_at,
 lm.author_name AS last_msg_author_name,lm.author AS last_msg_author,
 (CASE WHEN c.kind='telegram' AND ca.sha256 IS NULL AND cs.enabled_source_count<=1 AND (SELECT COUNT(*) FROM sources s2 WHERE s2.channel_id=c.id)=1
  THEN (SELECT s3.id || ':' || COALESCE(sa.sha256,'') FROM sources s3 LEFT JOIN source_avatars sa ON sa.source_id=s3.id WHERE s3.channel_id=c.id AND s3.plugin='telegram' ORDER BY s3.created_at LIMIT 1)
  ELSE NULL END) AS tg_single_source_avatar
FROM channels c
LEFT JOIN channel_aliases al ON al.alias=c.id
LEFT JOIN channel_storage cst ON cst.channel_id=c.id
LEFT JOIN channel_membership cm ON cm.channel_id=c.id
LEFT JOIN channel_read_access cra ON cra.channel_id=c.id
LEFT JOIN channel_engines ce ON ce.channel_id=c.id
LEFT JOIN channel_avatars ca ON ca.channel_id=c.id
LEFT JOIN channel_stats cs ON cs.channel_id=c.id
LEFT JOIN posts lp ON lp.id=cs.last_post_id
LEFT JOIN channel_messages lm ON lm.id=cs.last_msg_id
WHERE al.alias IS NULL
ORDER BY c.created_at,c.id
`

export function listChannels(): ChannelRecord[] {
  const principal = requestContext().principal
  const adminPrincipal = isAppAdministrator(principal)
  const existing = activeEmployeeIds()
  const hostNameMap = adminPrincipal ? new Map<string, string>(listCloudHosts().map((h) => [h.id, h.name])) : undefined
  if (!archiveSources.size) {
    let rows = all(CHANNEL_LIST_BATCH_SQL)
    if (!rows.length) return []
    const missingStats = rows.filter((r) => r.stats_channel_id == null)
    if (missingStats.length) {
      for (const r of missingStats) recomputeChannelStats(String(r.id))
      rows = all(CHANNEL_LIST_BATCH_SQL)
    }
    const results: ChannelRecord[] = []
    for (const row of rows) {
      const chId = String(row.id)
      const rawAdmins = row.admin_ids === '[]' ? [] : safeJsonParse<string[]>(row.admin_ids, []).filter((id) => existing.has(id))
      const memberIds = !row.mem_member_ids || row.mem_member_ids === '[]' ? rawAdmins : [...new Set<string>([...safeJsonParse<string[]>(row.mem_member_ids, []), ...rawAdmins])].filter((id) => existing.has(id))
      const ownerId = row.mem_owner_id && memberIds.includes(row.mem_owner_id) ? String(row.mem_owner_id) : null
      const adminIds = ownerId && !rawAdmins.includes(ownerId) ? [...rawAdmins, ownerId] : rawAdmins
      const readerIds = row.read_employee_ids ? (row.read_employee_ids === '[]' ? [] : safeJsonParse<string[]>(row.read_employee_ids, []).filter((id) => existing.has(id))) : memberIds
      if (!adminPrincipal && !canDiscoverChannel(row.id, principal)) continue
      const parsedEngine = safeJsonParse<any>(row.engine_config, { kind: 'external', location: 'unconfigured' })
      const fullEngine = parsedEngine.kind === 'employees' ? { kind: 'employees' as const, employeeIds: rawAdmins } : parsedEngine
      const base: ChannelRecord = { memberIds, adminIds, ownerId, readerIds, id: chId, name: row.name, kind: row.kind, createdAt: row.created_at, updatedAt: row.updated_at, revision: row.revision, engine: fullEngine }
      if (!adminPrincipal) {
        results.push({ ...base, engine: base.engine?.kind === 'external' ? { kind: 'external', location: base.engine.location } : base.engine })
        continue
      }
      const customAvatar = row.custom_avatar_sha256 ? { channelId: chId, sourceId: chId, sha256: String(row.custom_avatar_sha256) } : undefined
      let tgAvatar: { sourceId: string; sha256: string } | undefined
      if (!customAvatar && typeof row.tg_single_source_avatar === 'string') {
        const sep = row.tg_single_source_avatar.indexOf(':')
        if (sep > 0) {
          const sid = row.tg_single_source_avatar.slice(0, sep)
          const sha = row.tg_single_source_avatar.slice(sep + 1) || archiveAvatars.get(sid)?.sha256
          if (sha) tgAvatar = { sourceId: sid, sha256: sha }
        }
      }
      const localSub = safeJsonParse<{ subscriberCount?: number }>(row.last_post_telegram, {}).subscriberCount
      const storage = parseChannelStorage(row.storage_config, hostNameMap) ?? effectiveChannelStorage(chId, String(row.name)).storage
      const localExcerpt = compactPostExcerpt(row.last_post_body)
      const view: ChannelView = {
        ...(localSub !== undefined ? { subscriberCount: localSub } : {}), ...base, storage,
        unreadCount: Number(row.unread_count ?? 0),
        ...(row.first_unread_id ? { firstUnread: { id: String(row.first_unread_id), kind: (row.first_unread_kind === 'message' ? 'message' : 'news') as 'news' | 'message' } } : {}),
        ...(row.last_msg_id && row.last_msg_author ? { lastMessage: { id: String(row.last_msg_id), text: String(row.last_msg_text ?? ''), createdAt: Number(row.last_msg_created_at ?? 0), authorName: String(row.last_msg_author_name ?? ''), author: safeJsonParse<any>(row.last_msg_author, undefined) } } : {}),
        ...(customAvatar ? { avatar: customAvatar } : tgAvatar ? { avatar: tgAvatar } : {}),
        sourceCount: Number(row.enabled_source_count ?? 0), postCount: Number(row.active_post_count ?? 0), savedCount: Number(row.saved_post_count ?? 0),
        ...(row.last_post_id ? { lastPost: { id: String(row.last_post_id), title: String(row.last_post_title ?? ''), ...(localExcerpt ? { excerpt: localExcerpt } : {}), publishedAt: Number(row.last_post_at ?? 0), sourceName: String(row.last_post_source_name ?? '') } } : {}),
      }
      results.push(view)
    }
    return results
  }

  const rows = all('SELECT * FROM channels WHERE id NOT IN (SELECT alias FROM channel_aliases) ORDER BY created_at,id')
  if (!rows.length) return []
  const membershipByChannel = new Map<string, Row>(all('SELECT channel_id,owner_id,member_ids FROM channel_membership').map((r) => [String(r.channel_id), r]))
  const readAccessByChannel = new Map<string, Row>(all('SELECT channel_id,employee_ids FROM channel_read_access').map((r) => [String(r.channel_id), r]))
  const engineByChannel = new Map<string, string>(all('SELECT channel_id,config FROM channel_engines').map((r) => [String(r.channel_id), String(r.config)]))
  const storageByChannel = adminPrincipal ? listAllChannelStorage() : undefined
  const visible: { row: Row; base: ChannelRecord }[] = []
  for (const row of rows) {
    const rawAdmins = safeJsonParse<string[]>(row.admin_ids, []).filter((id) => existing.has(id))
    const savedMem = membershipByChannel.get(String(row.id))
    const memberIds = [...new Set<string>([...safeJsonParse<string[]>(savedMem?.member_ids, []), ...rawAdmins])].filter((id) => existing.has(id))
    const ownerId = savedMem?.owner_id && memberIds.includes(savedMem.owner_id) ? String(savedMem.owner_id) : null
    const adminIds = [...new Set([...rawAdmins, ...(ownerId ? [ownerId] : [])])]
    const accessRow = readAccessByChannel.get(String(row.id))
    const readerIds = (accessRow ? safeJsonParse<string[]>(accessRow.employee_ids, []) : memberIds).filter((id) => existing.has(id))
    if (!adminPrincipal && !canDiscoverChannel(row.id, principal)) continue
    const parsedEngine = safeJsonParse<any>(engineByChannel.get(String(row.id)), { kind: 'external', location: 'unconfigured' })
    const fullEngine = parsedEngine.kind === 'employees' ? { kind: 'employees' as const, employeeIds: rawAdmins } : parsedEngine
    visible.push({ row, base: { memberIds, adminIds, ownerId, readerIds, id: row.id, name: row.name, kind: row.kind, createdAt: row.created_at, updatedAt: row.updated_at, revision: row.revision, engine: fullEngine } })
  }
  if (!visible.length) return []
  if (!adminPrincipal) return visible.map(({ base }) => ({ ...base, engine: base.engine?.kind === 'external' ? { kind: 'external', location: base.engine.location } : base.engine }))

  const now = Date.now()
  const sourcesByChannel = new Map<string, Row[]>()
  for (const src of all('SELECT id,channel_id,plugin,name,enabled FROM sources ORDER BY created_at,id')) {
    const key = String(src.channel_id)
    let list = sourcesByChannel.get(key)
    if (!list) { list = []; sourcesByChannel.set(key, list) }
    list.push(src)
  }
  const customAvatarByChannel = new Map<string, string>(all('SELECT channel_id,sha256 FROM channel_avatars').map((r) => [String(r.channel_id), String(r.sha256)]))
  const sourceAvatarBySource = new Map<string, string>(all('SELECT source_id,sha256 FROM source_avatars').map((r) => [String(r.source_id), String(r.sha256)]))
  const lastMessageByChannel = new Map<string, Row>(all('SELECT channel_id,id,text,created_at,author_name,author FROM (SELECT channel_id,id,text,created_at,author_name,author,ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY sequence DESC) AS rn FROM channel_messages) WHERE rn=1').map((r) => [String(r.channel_id), r]))
  const archJson = JSON.stringify([...archiveSources.keys()].map(String))
  const postStatsByChannel = new Map<string, Row>(all("SELECT channel_id,count,saved,id,title,body,published_at,telegram,name FROM (SELECT s.channel_id,COUNT(*) OVER (PARTITION BY s.channel_id) AS count,SUM(p.saved_at IS NOT NULL) OVER (PARTITION BY s.channel_id) AS saved,ROW_NUMBER() OVER (PARTITION BY s.channel_id ORDER BY p.published_at DESC,p.id DESC) AS rn,p.id,p.title,substr(p.body,1,240) AS body,p.published_at,p.telegram,s.name FROM posts p JOIN sources s ON s.id=p.source_id WHERE p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND p.source_id NOT IN (SELECT value FROM json_each(?))) WHERE rn=1", now, archJson).map((r) => [String(r.channel_id), r]))
  const unreadByChannel = new Map<string, Row>(all("SELECT channel_id,id,kind,time,count FROM (SELECT channel_id,id,kind,time,COUNT(*) OVER (PARTITION BY channel_id) AS count,ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY time ASC,id COLLATE BINARY ASC) AS rn FROM (SELECT s.channel_id,p.id,'news' AS kind,p.published_at AS time FROM posts p JOIN sources s ON s.id=p.source_id LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND p.source_id NOT IN (SELECT value FROM json_each(?)) AND r.entry_id IS NULL UNION ALL SELECT m.channel_id,m.id,'message' AS kind,m.created_at AS time FROM channel_messages m LEFT JOIN channel_user_reads r ON r.entry_id=m.id WHERE json_extract(m.author,'$.kind')='agent' AND r.entry_id IS NULL)) WHERE rn=1", now, archJson).map((r) => [String(r.channel_id), r]))
  return visible.map(({ row, base }): ChannelView => {
    const chId = String(row.id)
    const chSources = sourcesByChannel.get(chId) ?? []
    const postStat = postStatsByChannel.get(chId)
    const lastMsg = lastMessageByChannel.get(chId)
    const customSha = customAvatarByChannel.get(chId)
    const customAvatar = customSha ? { channelId: chId, sourceId: chId, sha256: customSha } : undefined
    const singleTgSrc = row.kind === 'telegram' && chSources.length === 1 && chSources[0].plugin === 'telegram' ? chSources[0] : undefined
    const nativeSha = singleTgSrc ? (sourceAvatarBySource.get(String(singleTgSrc.id)) ?? archiveAvatars.get(String(singleTgSrc.id))?.sha256) : undefined
    const remote: Row[] = chSources.flatMap((src) => { const v = archiveSources.get(src.id); return v ? [{ ...v, name: src.name }] : [] })
    const latest = remote.filter((v) => v.last).sort((a, b) => b.last.published_at - a.last.published_at || cmpBin(String(b.last.id), String(a.last.id)))[0]
    const postCount = Number(postStat?.count ?? 0) + remote.reduce((n, v) => n + v.total, 0)
    const savedCount = Number(postStat?.saved ?? 0) + remote.reduce((n, v) => n + v.saved, 0)
    const useRemoteLast = Boolean(latest && (!postStat || latest.last.published_at > postStat.published_at || (latest.last.published_at === postStat.published_at && cmpBin(String(latest.last.id), String(postStat.id)) > 0)))
    const localSub = safeJsonParse<{ subscriberCount?: number }>(postStat?.telegram, {}).subscriberCount
    const archSub = safeJsonParse<{ subscriberCount?: number }>(latest?.last.telegram, {}).subscriberCount
    const remoteSubscribers = useRemoteLast ? (archSub ?? localSub) : (localSub ?? archSub)
    const u = unreadByChannel.get(chId)
    const firstArch = remote.flatMap((s) => (s.firstUnread ? [s.firstUnread] : [])).sort((a, b) => a.published_at - b.published_at || cmpBin(String(a.id), String(b.id)))[0]
    const firstCand = [
      ...(u ? [{ id: String(u.id), kind: u.kind as 'news' | 'message', time: Number(u.time) }] : []),
      ...(firstArch ? [{ id: String(firstArch.id), kind: 'news' as const, time: Number(firstArch.published_at) }] : []),
    ].sort((a, b) => a.time - b.time || cmpBin(a.id, b.id))[0]
    const readSum: ChannelReadSummary = { unreadCount: Number(u?.count ?? 0) + remote.reduce((n, s) => n + s.unread, 0), ...(firstCand ? { firstUnread: { id: firstCand.id, kind: firstCand.kind } } : {}) }
    const storage = storageByChannel?.get(chId) ?? effectiveChannelStorage(chId, String(row.name)).storage
    const lastExcerpt = useRemoteLast ? compactPostExcerpt(latest.last.excerpt ?? latest.last.body) : compactPostExcerpt(postStat?.body)
    return {
      ...(remoteSubscribers !== undefined ? { subscriberCount: remoteSubscribers } : {}), ...base, storage, ...readSum,
      ...(lastMsg ? { lastMessage: { id: lastMsg.id, text: lastMsg.text, createdAt: lastMsg.created_at, authorName: lastMsg.author_name, author: safeJsonParse<any>(lastMsg.author, undefined) } } : {}),
      ...(customAvatar ? { avatar: customAvatar } : singleTgSrc && nativeSha ? { avatar: { sourceId: String(singleTgSrc.id), sha256: nativeSha } } : {}),
      sourceCount: chSources.reduce((n, s) => n + (s.enabled ? 1 : 0), 0), postCount, savedCount,
      ...(useRemoteLast
        ? { lastPost: { id: latest.last.id, title: latest.last.title, ...(lastExcerpt ? { excerpt: lastExcerpt } : {}), publishedAt: latest.last.published_at, sourceName: latest.name } }
        : postStat ? { lastPost: { id: postStat.id, title: postStat.title, ...(lastExcerpt ? { excerpt: lastExcerpt } : {}), publishedAt: postStat.published_at, sourceName: postStat.name } } : {}),
    }
  })
}
