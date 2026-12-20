import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SQLInputValue } from 'node:sqlite'
import { CHANNEL_FETCH_APIS } from '../shared/channel-fetch'
import { CHANNEL_FILTER_FIELDS, normalizeChannelFilter } from '../shared/channel-filter'
import {
  CHANNEL_PLATFORM_NAMES, CHANNEL_PLUGINS,
  type ChannelEngineInput, type ChannelFileRef, type ChannelMediaInput,
  type ChannelPost, type ChannelPostPage, type ChannelPublishInput, type ChannelReadEntry,
  type ChannelReadState, type ChannelSettings, type ChannelSourceInput,
} from '../shared/channels'
import type { HubAgentPresetId } from '../shared/hub-agent'
import { safeJsonParse } from '../shared/text'
import { authorize, isAppAdministrator, requestContext, requireAppAdministrator } from './authorization'
import {
  canReadChannel, channelAccess, channelReaderIds, channelSourceLevel,
  readableChannelSources, requireChannelReader, requireChannelSourceReader,
} from './channel-access'
import { putSourceAvatar, putSourceAvatarAsync, readSourceAvatar, readSourceAvatarAsync, sourceAvatar, validatedChannelImage } from './channel-avatars'
import {
  beforeChannelRequest, channelArchivePage, channelArchiveTimeline, channelContentStatus,
  ensureChannelContent, flushChannelContent, invalidateChannelSummaries, loadChannelAsset, refreshChannelSummaries,
} from './channel-content'
import { clearEphemeralChannelEntryAccess, ephemeralChannelPostSnapshot, hasEphemeralChannelEntryAccess } from './channel-content-policy'
import {
  acknowledgeChannel, addSource, channelReadState, channelView, createChannel,
  getChannel, listChannels, listChannelSources, readEntryIds, readSummary, sourceInfo, updateSource,
} from './channel-directory'
import { discoveryPosts } from './channel-discovery'
import { channelHistory, getChannelMessage, postChannelMessage, sendChannelMessage, updateChannelAdmins } from './channel-discussion'
import {
  channelConnection, channelEngine, createProcessSource,
  putChannelAvatar, putChannelAvatarAsync, readChannelAvatar, readChannelAvatarAsync,
  recordCollectorActivity, storeChannelEngine, syncEmployeeSources, validateChannelEngine,
} from './channel-engines'
import { fetchChannelMessages } from './channel-fetch'
import { channelFileStatus, cloudDocumentSource, downloadChannelFile } from './channel-files'
import { appendChannelFilters, validateChannelSources } from './channel-filters'
import { channelMemberIds } from './channel-members'
import { cancelChannelMigrationAndWait, getChannelMigrationStatus, migrateChannelStorage } from './channel-migration'
import { expireChannelPost, pruneChannelNews, pruneChannelNewsAsync, startChannelPruneLoop, stopChannelPruneLoop } from './channel-prune'
import {
  activeSource, addCollector, authenticateCollector, channelFail as fail, channelFields as fields,
  channelOptionalText as optionalText, channelRow, channelText as text,
  collectorConfig, collectorRecord, mediaPut, mediaPutAsync, mediaRegister, publicationTarget,
  publish, publishBatch, sha256Hex as hash, sourceRow,
} from './channel-publishing'
import { channelSourceOrder } from './channel-source-order'
import {
  channelRemoteTarget, closeChannelStoragePool, getAssetLocation,
  getChannelStorage, getChannelStorageInfo, normalizeChannelStorageInput,
  prepareChannelStorage, prepareChannelStorageLocalSync, setChannelStorage,
} from './channel-storage'
import { channelStorageRpc, channelStorageSettings, completeChannelStorage, configureChannelStorage, exchangeChannelStorage } from './channel-storage-transport'
import {
  all, archiveSources, canonicalChannelId, changeChannelConfig, changed, closeChannelStore,
  db, listPostSyntheses, liveChannelPost as livePost, mediaDirectory,
  onChannelStatsSaveToggle, one, postSelect, projectChannelPost as projected,
  projectChannelPosts as projectedMany, recomputeChannelStats, run, transaction, upsertPostSynthesis, type Row,
} from './channel-store'
import { acknowledgeSubscriptions, subscriptionStatus } from './channel-subscription-sync'
import { channelTimeline, channelTimelineScope } from './channel-timeline'
import { cloudHostTarget } from './cloud-hosts'
import { controlChanged } from './conversation-policy'
import { reconcileSchedules } from './scheduler/service'

export { getChannel, listChannels, listChannelSources, pruneChannelNews, pruneChannelNewsAsync }
export { setChannelStoreEmitter as setChannelsEmitter } from './channel-store'

let summariesWarmed = false
let archiveSummariesDirty = true

export function getChannelSettings(): ChannelSettings {
  return JSON.parse(one("SELECT value FROM metadata WHERE key='settings'")!.value)
}

function settings(patch?: Record<string, unknown>) {
  const current = getChannelSettings()
  if (patch === undefined) return current
  fields(patch, ['enabled', 'port'])
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw fail('enabled must be boolean')
  if (patch.port !== undefined && (!Number.isInteger(patch.port) || Number(patch.port) < 1024 || Number(patch.port) > 65535)) {
    throw fail('Choose a listener port from 1024 to 65535')
  }
  const next = { ...current, ...patch, host: '127.0.0.1' as const }
  changeChannelConfig('settings', () => { run("UPDATE metadata SET value=? WHERE key='settings'", JSON.stringify(next)) })
  return next
}

function configurePublishingEngine(id: string, input: ChannelEngineInput) {
  const previous = channelEngine(id)
  storeChannelEngine(id, input)
  if (input.kind === 'employees') return undefined
  const sources = all('SELECT id FROM sources WHERE channel_id=?', id).map((row) => String(row.id))
  if (!sources.length) sources.push(createProcessSource(id, input.name))
  const collectorId = input.collectorId ?? (previous.kind === 'external' ? previous.collectorId : undefined)
  const issued = collectorId ? undefined : addCollector({ name: input.name, sourceIds: sources })
  storeChannelEngine(id, { ...input, collectorId: collectorId ?? issued!.collector.id })
  return issued ? { collectorId: issued.collector.id, token: issued.token } : undefined
}

function createConfiguredChannel(args: Record<string, any>) {
  fields(args, ['name', 'engine', 'avatar', 'storage', 'hostId', 'storageDir', 'folderName'])
  const name = text(args.name, 'channel name')
  const engine = validateChannelEngine(args.engine)
  const storageInput = normalizeChannelStorageInput({ storage: args.storage, hostId: args.hostId, storageDir: args.storageDir, folderName: args.folderName })
  if (storageInput?.hostId) throw fail('Remote channel storage requires the asynchronous channel dispatcher')
  const id = 'nc_' + randomUUID()
  const preparedStorage = storageInput ? prepareChannelStorageLocalSync(id, name, storageInput) : undefined
  const result = transaction(() => {
    const row = createChannel(name, 'custom', id)
    if (preparedStorage) setChannelStorage(row.id, preparedStorage)
    const setup = configurePublishingEngine(row.id, engine)
    if (engine.kind === 'employees') { run('UPDATE channels SET admin_ids=? WHERE id=?', JSON.stringify(engine.employeeIds), row.id); syncEmployeeSources(row.id) }
    if (args.avatar !== undefined) putChannelAvatar(row.id, args.avatar)
    return { ...channelView(channelRow(row.id)), ...(setup ? { setup } : {}) }
  })
  changed('channels', { channelIds: [result.id] })
  return result
}

async function createConfiguredChannelAsync(args: Record<string, any>) {
  fields(args, ['name', 'engine', 'avatar', 'storage', 'hostId', 'storageDir', 'folderName'])
  const name = text(args.name, 'channel name')
  const engine = validateChannelEngine(args.engine)
  const storageInput = normalizeChannelStorageInput({ storage: args.storage, hostId: args.hostId, storageDir: args.storageDir, folderName: args.folderName })
  if (!storageInput?.hostId) return createConfiguredChannel(args)
  if (args.avatar !== undefined) validatedChannelImage(args.avatar)
  const id = 'nc_' + randomUUID()
  const preparedStorage = await prepareChannelStorage(id, name, storageInput)
  const setup = transaction(() => {
    const row = createChannel(name, 'custom', id)
    setChannelStorage(row.id, preparedStorage)
    const issued = configurePublishingEngine(row.id, engine)
    if (engine.kind === 'employees') { run('UPDATE channels SET admin_ids=? WHERE id=?', JSON.stringify(engine.employeeIds), row.id); syncEmployeeSources(row.id) }
    return issued
  })
  if (args.avatar !== undefined) await putChannelAvatarAsync(id, args.avatar)
  const result = { ...channelView(channelRow(id)), ...(setup ? { setup } : {}) }
  changed('channels', { channelIds: [result.id] })
  return result
}

function updateConfiguredChannel(args: Record<string, any>) {
  if (args.storage !== undefined || args.hostId !== undefined || args.storageDir !== undefined) {
    throw fail('Use channel.migrate to change a channel storage host or folder', 'STORAGE_MIGRATE_REQUIRED', 400)
  }
  fields(args, ['id', 'name', 'adminIds', 'engine', 'avatar', 'expectedRevision'])
  const row = channelRow(args.id)
  if (args.expectedRevision !== undefined && args.expectedRevision !== row.revision) throw Error('Channel changed; reload before saving')
  if (['name', 'adminIds', 'engine', 'avatar'].every((key) => args[key] === undefined)) throw fail('Provide a channel name, avatar, engine or administrators')
  const name = args.name === undefined ? row.name : text(args.name, 'channel name')
  const engine = args.engine === undefined ? undefined : validateChannelEngine(args.engine)
  if (engine?.kind === 'employees' && args.adminIds !== undefined) throw fail('Choose engine employeeIds or adminIds, not both')
  if (args.adminIds !== undefined) throw fail('Channels do not have employee members', 'CHANNEL_READ_ONLY', 403)
  const adminIds = engine?.kind === 'employees' ? engine.employeeIds : args.adminIds
  const result = transaction(() => {
    const setup = engine ? configurePublishingEngine(row.id, engine) : undefined
    if (adminIds !== undefined) updateChannelAdmins(row.id, adminIds, args.expectedRevision)
    run('UPDATE channels SET name=?,updated_at=?,revision=revision+? WHERE id=?', name, Date.now(), adminIds === undefined ? 1 : 0, row.id)
    syncEmployeeSources(row.id)
    if (args.avatar !== undefined) putChannelAvatar(row.id, args.avatar)
    return { ...channelView(channelRow(row.id)), ...(setup ? { setup } : {}) }
  })
  changed('channels', { channelIds: [row.id] })
  controlChanged('channel:' + row.id)
  return result
}

async function updateConfiguredChannelAsync(args: Record<string, any>) {
  if (args.storage !== undefined || args.hostId !== undefined || args.storageDir !== undefined) {
    throw fail('Use channel.migrate to change a channel storage host or folder', 'STORAGE_MIGRATE_REQUIRED', 400)
  }
  fields(args, ['id', 'name', 'adminIds', 'engine', 'avatar', 'expectedRevision'])
  const row = channelRow(args.id)
  const storage = getChannelStorage(row.id)
  if (args.avatar === undefined || storage?.kind !== 'remote') return updateConfiguredChannel(args)
  if (args.expectedRevision !== undefined && args.expectedRevision !== row.revision) throw Error('Channel changed; reload before saving')
  const name = args.name === undefined ? row.name : text(args.name, 'channel name')
  const engine = args.engine === undefined ? undefined : validateChannelEngine(args.engine)
  if (engine?.kind === 'employees' && args.adminIds !== undefined) throw fail('Choose engine employeeIds or adminIds, not both')
  if (args.adminIds !== undefined) throw fail('Channels do not have employee members', 'CHANNEL_READ_ONLY', 403)
  if (args.avatar !== null) validatedChannelImage(args.avatar)
  await putChannelAvatarAsync(row.id, args.avatar)
  const result = transaction(() => {
    const setup = engine ? configurePublishingEngine(row.id, engine) : undefined
    run('UPDATE channels SET name=?,updated_at=?,revision=revision+1 WHERE id=?', name, Date.now(), row.id)
    syncEmployeeSources(row.id)
    return { ...channelView(channelRow(row.id)), ...(setup ? { setup } : {}) }
  })
  changed('channels', { channelIds: [row.id] })
  controlChanged('channel:' + row.id)
  return result
}

async function aggregateChannels(args: Record<string, any>) {
  requireAppAdministrator()
  fields(args, ['plugin'])
  if (!CHANNEL_PLUGINS.includes(args.plugin)) throw fail('Choose a social platform')
  const rows = all('SELECT * FROM channels WHERE kind=? AND id NOT IN (SELECT alias FROM channel_aliases) ORDER BY created_at,id', args.plugin)
  if (!rows.length) throw fail('This platform has no channel')
  const target = rows.find((row) => { const eng = channelEngine(row.id); return eng.kind === 'external' && eng.fileStorage }) ?? rows[0]
  const engine = channelEngine(target.id)
  const others = rows.filter((row) => row.id !== target.id)
  const readers = [...new Set<string>(rows.flatMap((row) => channelReaderIds(row.id)))]
  for (const row of others) {
    const previous = channelEngine(row.id)
    if (one('SELECT 1 FROM channel_access_rules WHERE channel_id=? LIMIT 1', row.id)) throw fail('Review scoped permissions before consolidating this channel')
    if (channelMemberIds(row.id).length || one('SELECT 1 FROM channel_messages WHERE channel_id=? LIMIT 1', row.id) || one('SELECT 1 FROM channel_post_rules WHERE channel_id=? LIMIT 1', row.id) || one('SELECT 1 FROM sources WHERE channel_id=? AND plugin<>? LIMIT 1', row.id, args.plugin)) {
      throw fail('Channel has independent members, discussion or publishing rules; preserve it until those are moved explicitly')
    }
    if (previous.kind !== 'external' || engine.kind !== 'external' || previous.collectorId !== engine.collectorId) {
      throw fail('Platform channels have different publishing credentials')
    }
  }
  if (channelStorageSettings()) {
    for (const row of others) {
      const history = await channelStorageRpc<any>('history-page', { id: row.id, limit: 1 })
      if (history.rows.length) throw fail('Channel has retained discussions; move them before consolidating')
    }
  }
  transaction(() => {
    run('INSERT INTO channel_read_access VALUES(?,?) ON CONFLICT(channel_id) DO UPDATE SET employee_ids=excluded.employee_ids', target.id, JSON.stringify(readers))
    for (const row of others) {
      run('UPDATE sources SET channel_id=?,updated_at=? WHERE channel_id=?', target.id, Date.now(), row.id)
      run('INSERT INTO channel_aliases VALUES(?,?)', row.id, target.id)
      run('UPDATE channel_aliases SET channel_id=? WHERE channel_id=?', target.id, row.id)
    }
    run('UPDATE channels SET name=?,revision=revision+1,updated_at=? WHERE id=?', CHANNEL_PLATFORM_NAMES[args.plugin as ChannelSourceInput['plugin']], Date.now(), target.id)
    recomputeChannelStats(target.id)
    for (const row of others) recomputeChannelStats(row.id)
  })
  invalidateChannelSummaries()
  if (channelStorageSettings()) await refreshChannelSummaries(true)
  changed('sources', { channelIds: [target.id, ...others.map((row) => row.id)] })
  return { channel: channelView(channelRow(target.id)), aliases: others.map((row) => row.id) }
}

export function getChannelPost(id: unknown): ChannelPost {
  try {
    const row = livePost(id)
    if (!hasEphemeralChannelEntryAccess(row.channel_id, row.id)) requireChannelSourceReader(row.channel_id, row.source_id)
    return projected(row)
  } catch (error) {
    if (typeof id === 'string') {
      const snapshot = ephemeralChannelPostSnapshot(id)
      if (snapshot && sourceRow(snapshot.sourceId).channel_id === snapshot.channelId && (hasEphemeralChannelEntryAccess(snapshot.channelId, snapshot.id) || channelSourceLevel(snapshot.channelId, snapshot.sourceId) !== 'none')) {
        return snapshot
      }
    }
    throw error
  }
}

function channelReadingContext(args: Record<string, any>) {
  fields(args, ['id', 'entryId'])
  const channel = getChannel(args.id)
  const sources = listChannelSources({ channelId: channel.id }).map((row) => ({ id: row.id, name: row.name, platform: row.plugin, locator: row.locator, authorUrl: row.authorUrl }))
  const selected = args.entryId ? getChannelPost(args.entryId) : undefined
  if (selected && selected.channelId !== channel.id) throw Error('News item belongs to another channel')
  return {
    channel, sources, ...(selected ? { entry: { kind: 'news', post: selected } } : {}),
    reading: { text: 'channel.fetch-text', images: 'channel.fetch-images', search: 'channel.search', sources: 'channel.sources', sourceInfo: 'channel.source-info', args: { id: channel.id, limit: 20 }, optional: [...CHANNEL_FILTER_FIELDS, 'cursor'], maxLimit: 100 },
    guidance: 'Use channel.sources with query to find authors, then select sourceIds (OR). since/until and timeRanges filter publication time; use ISO timestamps with explicit UTC offsets and [since,until) bounds. timeRanges combines separate days/windows with OR. keywordsAll requires every literal term; keywordsAny requires at least one; excludeKeywords removes matches. Combine groups with AND. Use system.info clock as the Core time/timeZone reference, honor an explicit user timezone, and resolve relative dates and “around 3 PM” using the user’s timezone and state the chosen window. Follow nextCursor with the same filters; do not summarize only the first page. Every returned item includes appLink (aexus://news/<channelId>/<postId>) for direct in-app Channels navigation plus mediaCount/mediaIds when images exist (read via channel.image). When citing an item, use ONE single classic Markdown link whose text is the source/title itself pointing directly to appLink — e.g. [Source Name](aexus://news/<channelId>/<postId>) — with NO extra pill, NO "站内原文" suffix, and NO external URL (the UI visually distinguishes in-app vs external links by color; use in-app links only unless the user explicitly asks for external links). When a single message contains multiple news items, attach AT MOST ONE in-app citation per news item, placed directly below the end of that news item’s body (on the line immediately following that item) before continuing to the next news item — do NOT scatter multiple links mid-body, and NEVER collect or lump sources together in a separate trailing "核心来源" / "参考来源" / "References" section at the end of the message. Reading does not save news, mark user reads or start tasks. Secretary can manage all channels without a grant.',
  }
}

export function queryChannelPosts(args: Record<string, any> = {}): ChannelPostPage {
  if (!isAppAdministrator()) args = { ...args, saved: true }
  requireAppAdministrator()
  fields(args, ['channelId', ...CHANNEL_FILTER_FIELDS, 'saved', 'query', 'media', 'links', 'messageOrder', 'cursor', 'offset', 'limit', 'order', 'seed', 'snapshot', 'avoidFirst'])
  const limit = args.limit ?? 50
  const offset = args.offset ?? 0
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) throw fail('Invalid news limit or offset')
  const where = ["p.state='active'", '(p.saved_at IS NOT NULL OR p.expires_at>?)']
  const values: SQLInputValue[] = [Date.now()]
  const principal = requestContext().principal
  if (!isAppAdministrator(principal)) {
    where.push('s.channel_id IN (SELECT value FROM json_each(?))')
    values.push(JSON.stringify(all('SELECT id FROM channels').map((row) => String(row.id)).filter((id) => canReadChannel(id, principal))))
  }
  if (args.channelId !== undefined) { channelRow(args.channelId); where.push('s.channel_id=?'); values.push(args.channelId) }
  const filter = normalizeChannelFilter(args)
  validateChannelSources(filter, args.channelId)
  appendChannelFilters(where, values, filter)
  if (args.saved !== undefined) { if (typeof args.saved !== 'boolean') throw fail('saved must be boolean'); where.push('p.saved_at IS ' + (args.saved ? 'NOT ' : '') + 'NULL') }
  if (args.media) where.push('json_array_length(p.media_ids)>0')
  if (args.links) where.push("(p.url LIKE 'http%' OR p.body LIKE '%http://%' OR p.body LIKE '%https://%')")
  if (args.messageOrder && args.cursor) throw fail('Message ordering cannot use a news cursor')
  if (args.query !== undefined) {
    const query = text(args.query, 'search text', 500)
    where.push("(p.title LIKE ? ESCAPE '\\' OR p.body LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\')")
    const term = '%' + query.replace(/[\\%_]/g, '\\$&') + '%'
    values.push(term, term, term)
  }
  if (args.order !== undefined && !['newest', 'discovery'].includes(args.order)) throw fail('Unknown feed ordering')
  if (args.order === 'discovery') {
    if (typeof args.seed !== 'string' || !Number.isSafeInteger(args.snapshot)) throw fail('Discovery requires a refresh seed and snapshot')
    if (args.messageOrder || offset) throw fail('Discovery uses its own refresh cursor')
    where.push('p.received_at<=?')
    values.push(args.snapshot)
    const page = discoveryPosts(all(postSelect + ' WHERE ' + where.join(' AND '), ...values), args, limit)
    return { posts: projectedMany(page.rows), nextCursor: page.nextCursor, total: page.total }
  }
  const total = Number(one('SELECT COUNT(*) AS count FROM posts p JOIN sources s ON s.id=p.source_id WHERE ' + where.join(' AND '), ...values)!.count)
  if (args.cursor) {
    if (offset) throw fail('Choose a cursor or offset, not both')
    let cursor: any
    try { cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString()) } catch { throw fail('Invalid news cursor') }
    if (!Array.isArray(cursor) || cursor.length !== 2 || !Number.isSafeInteger(cursor[0]) || typeof cursor[1] !== 'string') throw fail('Invalid news cursor')
    where.push('(p.published_at<? OR (p.published_at=? AND p.id<?))')
    values.push(cursor[0], cursor[0], cursor[1])
  }
  const order = args.messageOrder ? 'p.published_at DESC,s.channel_id ASC,p.id ASC' : 'p.published_at DESC,p.id DESC'
  const rows = all(postSelect + ' WHERE ' + where.join(' AND ') + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?', ...values, limit + 1, offset)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return { posts: projectedMany(page), nextCursor: !args.messageOrder && rows.length > limit && last ? Buffer.from(JSON.stringify([last.published_at, last.id])).toString('base64url') : null, total }
}

function savePost(id: unknown, saved: unknown) {
  if (typeof saved !== 'boolean') throw fail('saved must be boolean')
  const row = livePost(id)
  const wasSaved = row.saved_at !== null
  const now = Date.now()
  if (saved) {
    transaction(() => { run('UPDATE posts SET saved_at=COALESCE(saved_at,?) WHERE id=?', now, row.id); if (!wasSaved) onChannelStatsSaveToggle(row.channel_id, 1, now) })
  } else {
    let expiredNow = false
    transaction(() => {
      run('UPDATE posts SET saved_at=NULL WHERE id=?', row.id)
      if (row.expires_at <= now) expiredNow = true
      else if (wasSaved) onChannelStatsSaveToggle(row.channel_id, -1, now)
    })
    if (expiredNow) { expireChannelPost(row, 'expired', now); changed('posts', { channelIds: [row.channel_id], postIds: [row.id] }); return { id: row.id, saved: false, expired: true } }
  }
  changed('posts', { channelIds: [row.channel_id], postIds: [row.id] })
  return projected(livePost(row.id))
}

function deletePost(id: unknown) {
  const row = one(postSelect + ' WHERE p.id=?', text(id, 'post ID'))
  if (row && row.state === 'active') { expireChannelPost(row, 'deleted'); changed('posts', { channelIds: [row.channel_id], postIds: [row.id] }) }
  return { id, deleted: true }
}

function loadAndProjectPosts(ids: string[], allowMissing = false): ChannelPost[] {
  if (!ids.length) return []
  const rows = all(postSelect + ' WHERE p.id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))
  const byId = new Map<string, Row>(rows.map((row) => [String(row.id), row]))
  const now = Date.now()
  const checked = new Set<string>()
  const ordered: Row[] = []
  for (const id of ids) {
    const row = byId.get(id)
    if (!row || row.state !== 'active' || (row.saved_at === null && row.expires_at <= now)) {
      if (allowMissing) continue
      livePost(id)
    }
    if (!checked.has(row!.source_id)) { requireChannelSourceReader(row!.channel_id, row!.source_id); checked.add(row!.source_id) }
    ordered.push(row!)
  }
  return projectedMany(ordered)
}

/** This capability never becomes an operator/employee principal or enters the general dispatcher. */
export async function channelCollectorRequest(token: unknown, command: string, args: Record<string, any> = {}) {
  const collector = authenticateCollector(token)
  const execute = async () => {
    if (command === 'channel.collector-config') return collectorConfig(args, collector)
    if (command === 'channel.collector-ack') return acknowledgeSubscriptions(collector, args)
    if (command === 'channel.storage-exchange') return exchangeChannelStorage(collector, args)
    if (command === 'channel.storage-result') return completeChannelStorage(collector, args)
    if (command === 'channel.media-put') return mediaPutAsync(args as ChannelMediaInput, collector)
    if (command === 'channel.media-register') return mediaRegister(args, collector)
    if (command === 'channel.publish-batch') return publishBatch(args, collector)
    if (command === 'channel.publish') return publish(args as ChannelPublishInput, collector)
    if (command === 'channel.source-avatar-put') {
      fields(args, ['sourceId', 'name', 'mimeType', 'data'])
      const src = activeSource(args.sourceId, collector)
      const before = sourceAvatar(src.id)
      const result = await putSourceAvatarAsync(args as any)
      if (before?.sha256 !== result.sha256) changed('avatars', { channelIds: [src.channel_id] })
      return result
    }
    throw fail('Collector tokens only permit source configuration reads and news/image submission', 'COLLECTOR_FORBIDDEN', 403)
  }
  const nonContent = ['channel.storage-exchange', 'channel.storage-result', 'channel.collector-config', 'channel.collector-ack']
  if (!nonContent.includes(command)) await beforeChannelRequest(command, args)
  const result = await execute()
  recordCollectorActivity(collector.id)
  if (!nonContent.includes(command)) { archiveSummariesDirty = true; await flushChannelContent() }
  return result
}

/** Archive IO stays asynchronous; the existing dispatcher retains local/fixture compatibility. */
export async function channelOperation(command: string, args: Record<string, any> = {}) {
  if (CHANNEL_FETCH_APIS.has(command)) return fetchChannelMessages(command, args)
  if (command === 'channel.aggregate') { const res = await aggregateChannels(args); archiveSummariesDirty = false; summariesWarmed = true; return res }
  if (command === 'channel.source-info') await ensureChannelContent()
  args = { ...args, ...(typeof args.id === 'string' ? { id: canonicalChannelId(args.id) } : {}), ...(typeof args.channelId === 'string' ? { channelId: canonicalChannelId(args.channelId) } : {}) }
  if (command === 'channel.storage-info') { authorize(command, args); requireAppAdministrator(); fields(args, ['id']); return getChannelStorageInfo(args.id) }
  if (command === 'channel.migrate') {
    authorize(command, args); requireAppAdministrator()
    fields(args, ['id', 'hostId', 'storageDir', 'directory', 'folderName', 'mode', 'keepSource', 'materializeCollectorAssets', 'expectedRevision', 'dryRun', 'wait', 'clientRequestId'])
    return migrateChannelStorage(args as any)
  }
  if (command === 'channel.migrate-status') {
    authorize(command, args); requireAppAdministrator()
    fields(args, ['jobId', 'id', 'channelId', 'entityId', 'cancel'])
    if (args.cancel !== undefined && typeof args.cancel !== 'boolean') throw fail('cancel must be boolean')
    if (args.cancel === true) {
      if (/\brunMigration\b/.test(new Error().stack ?? '')) return getChannelMigrationStatus(args as any)
      return await cancelChannelMigrationAndWait(args as any)
    }
    return getChannelMigrationStatus(args as any)
  }
  if (command === 'channel.create') { authorize(command, args); requireAppAdministrator(); return createConfiguredChannelAsync(args) }
  if (command === 'channel.update') { authorize(command, args); requireAppAdministrator(); return updateConfiguredChannelAsync(args) }
  if (command === 'channel.source-image') {
    authorize(command, args); fields(args, ['sourceId', 'maxEdge'])
    const row = sourceRow(args.sourceId); requireChannelSourceReader(row.channel_id, row.id)
    if (channelStorageSettings()) await beforeChannelRequest(command, args)
    return readSourceAvatarAsync(row.id, typeof args.maxEdge === 'number' ? args.maxEdge : undefined)
  }
  if (command === 'channel.avatar-image') { authorize(command, args); requireAppAdministrator(); fields(args, ['id']); channelRow(args.id); return readChannelAvatarAsync(args.id) }
  if (command === 'channel.media-put') {
    authorize(command, args)
    if (channelStorageSettings()) { const { src, externalId } = publicationTarget(args as ChannelPublishInput); await beforeChannelRequest(command, { sourceId: src.id, externalId }) }
    return mediaPutAsync(args as ChannelMediaInput)
  }
  if (command === 'channel.source-avatar-put') {
    authorize(command, args); requireAppAdministrator(); fields(args, ['sourceId', 'name', 'mimeType', 'data'])
    const src = activeSource(args.sourceId), before = sourceAvatar(src.id), result = await putSourceAvatarAsync(args as any)
    if (before?.sha256 !== result.sha256) changed('avatars', { channelIds: [src.channel_id] })
    return result
  }
  if (!channelStorageSettings()) return channelRequest(command, args)
  if (['channel.list', 'channel.get', 'channel.sources'].includes(command)) {
    await ensureChannelContent()
    if (!summariesWarmed || archiveSummariesDirty || !archiveSources.size) {
      await refreshChannelSummaries(); summariesWarmed = true; archiveSummariesDirty = false
    } else void refreshChannelSummaries().catch(() => {})
    return channelRequest(command, args)
  }
  if (command === 'channel.read-state') {
    requireAppAdministrator(); fields(args, ['id', 'entryIds']); channelRow(args.id)
    const ids = readEntryIds(args.entryIds); await ensureChannelContent()
    const sources = all('SELECT id FROM sources WHERE channel_id=?', args.id)
    const states = await channelStorageRpc<{ entries: ChannelReadEntry[] }>('read-states', { ids: ids.filter((id) => id.startsWith('np_')), sourceIds: sources.map((r) => r.id) })
    const local = channelReadState({ ...args, entryIds: ids.filter((id) => !id.startsWith('np_')) })
    return { ...local, entries: [...states.entries, ...local.entries] }
  }
  if (command === 'channel.acknowledge') {
    requireAppAdministrator(); fields(args, ['id', 'entryIds', 'all', 'sourceId', 'sourceIds']); channelRow(args.id)
    if (((args.sourceId !== undefined || args.sourceIds !== undefined) && args.all !== true) || (args.all !== undefined && args.all !== true) || (args.all === true && args.entryIds !== undefined) || (args.all === undefined && args.entryIds === undefined)) {
      throw fail('Choose entryIds or all:true')
    }
    const selected = normalizeChannelFilter({ sourceId: args.sourceId, sourceIds: args.sourceIds }); validateChannelSources(selected, args.id)
    const ids = args.all ? [] : readEntryIds(args.entryIds); await ensureChannelContent()
    const previous = readSummary(args.id), stamp = Date.now()
    if (args.all) {
      const sources = all('SELECT id FROM sources WHERE channel_id=?' + (selected.sourceIds ? ' AND id IN (SELECT value FROM json_each(?))' : ''), args.id, ...(selected.sourceIds ? [JSON.stringify(selected.sourceIds)] : []))
      const marked = await channelStorageRpc<{ marked: number }>('read-mark', { all: true, sourceIds: sources.map((r) => r.id), readAt: stamp })
      acknowledgeChannel(args, false, stamp); invalidateChannelSummaries(); await refreshChannelSummaries(true); summariesWarmed = true; archiveSummariesDirty = false
      if (marked.marked || previous.unreadCount !== readSummary(args.id).unreadCount) changed('reads', { channelIds: [args.id] })
      return { acknowledged: true, id: args.id, all: true, acknowledgedCount: marked.marked, ...readSummary(args.id) }
    }
    const states = (await channelOperation('channel.read-state', { id: args.id, entryIds: ids })) as ChannelReadState
    const accepted = states.entries.filter((r) => r.state !== 'read')
    await channelStorageRpc('read-mark', { entries: accepted.map((r) => ({ entry_id: r.id, read_at: stamp })) })
    if (accepted.length) transaction(() => { run('INSERT INTO channel_user_reads(entry_id,read_at) SELECT value,? FROM json_each(?) WHERE 1 ON CONFLICT(entry_id) DO UPDATE SET read_at=excluded.read_at', stamp, JSON.stringify(accepted.map((r) => r.id))) })
    invalidateChannelSummaries(); await refreshChannelSummaries(true); summariesWarmed = true; archiveSummariesDirty = false
    if (accepted.length || previous.unreadCount !== readSummary(args.id).unreadCount) changed('reads', { channelIds: [args.id], entryIds: states.entries.map((r) => r.id) })
    return { acknowledged: true, id: args.id, entryIds: states.entries.map((r) => r.id), acknowledgedCount: accepted.length, ...readSummary(args.id) }
  }
  if (command === 'channel.timeline') {
    fields(args, ['id', 'limit', 'cursor', 'beforeEntry', 'kind']); authorize(command, args)
    const scope = channelTimelineScope(args)
    const page = await channelArchiveTimeline({ ...args, kind: scope.kind, sourceIds: scope.sourceIds })
    authorize(command, args)
    if (scope.kind !== 'news') requireChannelReader(args.id)
    readableChannelSources(args.id, scope.sourceIds)
    const newsIds = page.entries.filter((e: any) => e.kind !== 'message').map((e: any) => String(e.id))
    const postsById = new Map(loadAndProjectPosts(newsIds, true).map((p) => [p.id, p]))
    const entries = page.entries.flatMap((entry: any) => {
      if (entry.kind === 'message') return [{ ...entry, message: getChannelMessage(args.id, entry.id) }]
      const found = postsById.get(String(entry.id))
      if (!found) return []
      const { saved: _, savedAt: __, ...post } = found
      return [{ ...entry, post }]
    })
    return { entries, nextCursor: page.nextCursor, order: page.order }
  }
  if (command === 'channel.posts') {
    requireAppAdministrator(); fields(args, ['channelId', ...CHANNEL_FILTER_FIELDS, 'saved', 'query', 'media', 'links', 'messageOrder', 'cursor', 'offset', 'limit', 'order', 'seed', 'snapshot', 'avoidFirst'])
    const limit = args.limit ?? 50, offset = args.offset ?? 0
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || (args.saved !== undefined && typeof args.saved !== 'boolean') || (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 500)) || (args.order !== undefined && !['newest', 'discovery'].includes(args.order))) {
      throw fail('Invalid archive page')
    }
    if (args.channelId) channelRow(args.channelId); if (args.sourceId) sourceRow(args.sourceId)
    const filter = normalizeChannelFilter(args); validateChannelSources(filter, args.channelId)
    const principal = requestContext().principal
    const sources = all('SELECT id,channel_id FROM sources').filter((r) => (!args.channelId || r.channel_id === args.channelId) && (!filter.sourceIds || filter.sourceIds.includes(r.id)) && canReadChannel(r.channel_id, principal))
    const page = await channelArchivePage({ ...args, ...filter, limit, offset, ...(!isAppAdministrator(principal) ? { saved: true } : {}), sourceIds: sources.map((r) => r.id) })
    const posts = loadAndProjectPosts(page.postIds).map((post) => (post.body?.length ?? 0) > 4096 ? { ...post, body: post.body.slice(0, 4096), bodyTruncated: true } : post)
    return { posts, total: page.total, nextCursor: page.nextCursor }
  }
  if (command === 'channel.publish') {
    authorize(command, args)
    const { src, externalId } = publicationTarget(args as ChannelPublishInput)
    await beforeChannelRequest(command, { sourceId: src.id, externalId })
  } else await beforeChannelRequest(command, args)
  const result = channelRequest(command, args)
  if (command === 'channel.storage') {
    if (!args.patch) {
      try { return { ...result, memory: channelContentStatus(), capacity: await channelStorageRpc('capacity-status'), available: true } }
      catch (error) { return { ...result, memory: channelContentStatus(), capacity: null, available: false, error: (error as Error).message } }
    }
    summariesWarmed = false; archiveSummariesDirty = true
  }
  if (['channel.save', 'channel.delete', 'channel.source-add', 'channel.source-update', 'channel.source-remove'].includes(command)) archiveSummariesDirty = true
  if (['channel.source-add', 'channel.source-update', 'channel.source-remove'].includes(command)) {
    invalidateChannelSummaries()
    void refreshChannelSummaries().then(() => { summariesWarmed = true; archiveSummariesDirty = false }).catch(() => {})
  }
  return result
}

export async function queryChannelPostPrefix(args: Record<string, any>) {
  if (!channelStorageSettings()) return queryChannelPosts(args)
  const wanted = args.limit ?? 50, posts: ChannelPost[] = [], snapshot = Date.now()
  let total = 0
  while (posts.length < wanted) {
    const page = (await channelOperation('channel.posts', { ...args, snapshot, limit: Math.min(100, wanted - posts.length), offset: posts.length })) as ChannelPostPage
    total = page.total; if (!page.posts.length) break
    posts.push(...page.posts); if (posts.length >= total) break
  }
  return { posts, total, nextCursor: null }
}

export function channelFileEndpoint(ref: Partial<ChannelFileRef>): import('./transfers').FileEndpoint & { name: string; mimeType: string; bytes: number } {
  const parts = ref.path?.split('/')
  ref = { ...ref, channelId: canonicalChannelId(String(ref.channelId)) }
  const resolvedChannelId = channelRow(ref.channelId).id
  if (parts?.length === 3 && parts[1] === 'doc') {
    const post = livePost(parts[0]), fileId = parts[2]
    if (post.channel_id !== resolvedChannelId) throw fail('Document is not published in this channel', 'MEDIA_SCOPE_MISMATCH', 403)
    if (!hasEphemeralChannelEntryAccess(resolvedChannelId, post.id)) requireChannelSourceReader(resolvedChannelId, post.source_id)
    const doc = projected(post).files?.find((f) => f.id === fileId)
    if (!doc) throw fail('Channel document is unavailable', 'MEDIA_NOT_FOUND', 404)
    const chStorage = getChannelStorage(resolvedChannelId), docLoc = getAssetLocation('file_import', `${post.id}:${fileId}`)
    if (chStorage && docLoc) {
      const remote = channelRemoteTarget(chStorage)
      return { root: chStorage.directory, path: docLoc.storageRel, ...(remote ? { remote } : {}), allowManagedChannel: true, name: doc.name, mimeType: doc.mimeType, bytes: doc.bytes }
    }
    const imported = one('SELECT path FROM channel_file_imports WHERE post_id=? AND file_id=?', post.id, fileId)
    if (imported?.path && path.isAbsolute(String(imported.path)) && fs.existsSync(String(imported.path))) {
      return { root: path.dirname(String(imported.path)), path: path.basename(String(imported.path)), name: doc.name, mimeType: doc.mimeType, bytes: doc.bytes }
    }
    return { ...cloudDocumentSource(post, doc), name: doc.name, mimeType: doc.mimeType, bytes: doc.bytes }
  }
  const id = ref.postId ?? parts?.[0], mediaId = ref.mediaId ?? parts?.[1], post = livePost(id)
  if (post.channel_id !== resolvedChannelId || !mediaId || !(safeJsonParse<string[]>(post.media_ids, []).includes(mediaId) || post.avatar_media_id === mediaId)) {
    throw fail('Image is not published in this channel item', 'MEDIA_SCOPE_MISMATCH', 403)
  }
  const asset = one('SELECT * FROM media WHERE id=? AND post_id=?', mediaId, post.id)
  if (!asset) throw fail('News image is unavailable', 'MEDIA_NOT_FOUND', 404)
  if (!hasEphemeralChannelEntryAccess(resolvedChannelId, post.id)) requireChannelSourceReader(resolvedChannelId, post.source_id)
  const chStorage = getChannelStorage(resolvedChannelId), mediaLoc = getAssetLocation('media', String(asset.id))
  if (chStorage && mediaLoc) {
    const remote = channelRemoteTarget(chStorage)
    return { root: chStorage.directory, path: mediaLoc.storageRel, ...(remote ? { remote } : {}), allowManagedChannel: true, name: asset.name, mimeType: asset.mime_type, bytes: asset.bytes }
  }
  const storage = channelStorageSettings()
  if (post.saved_at === null && storage) {
    const remote = cloudHostTarget(storage.hostId, storage.directory)
    return { root: remote.directory, path: 'assets/' + hash(asset.id), remote, name: asset.name, mimeType: asset.mime_type, bytes: asset.bytes }
  }
  const read = post.saved_at === null ? async (operation: string, args: Record<string, any>) => {
    const current = livePost(id)
    if (!hasEphemeralChannelEntryAccess(current.channel_id, current.id)) requireChannelSourceReader(current.channel_id, current.source_id)
    if (args.path !== asset.file) throw Error('Choose the published channel image')
    if (operation === 'copy-info') return { exists: true, directory: false, regular: true, symlink: false, bytes: asset.bytes, modifiedAt: asset.expires_at, mode: 0o600 }
    if (!Number.isSafeInteger(args.offset) || args.offset < 0 || !Number.isInteger(args.length) || args.length < 1 || args.length > 262144) throw Error('Invalid image download range')
    const data = (await loadChannelAsset(asset.id)).data.subarray(args.offset, args.offset + args.length)
    return { data: data.toString('base64'), bytes: data.length }
  } : undefined
  return { root: mediaDirectory, path: asset.file, name: asset.name, mimeType: asset.mime_type, bytes: asset.bytes, ...(read ? { read } : {}) }
}

export function channelRequest(command: string, args: Record<string, any> = {}) {
  authorize(command, args)
  if (['channel.message-send', 'channel.message-post'].includes(command)) throw fail('Channels are read-only feeds; use group chat for discussion', 'CHANNEL_READ_ONLY', 403)
  if (command === 'channel.history') requireChannelReader(args.id)
  if (command === 'channel.timeline') return channelTimeline(args)
  if (command === 'channel.listSyntheses') { fields(args, ['postId']); return listPostSyntheses(text(args.postId, 'post ID')) }
  if (command === 'channel.saveSynthesis') {
    fields(args, ['id', 'postId', 'channelId', 'employeeId', 'employeeName', 'sessionId', 'preset', 'summaryMd', 'status'])
    const postIdVal = text(args.postId, 'post ID'), channelIdVal = canonicalChannelId(text(args.channelId, 'channel ID')), employeeIdVal = text(args.employeeId, 'employee ID')
    if (typeof args.summaryMd !== 'string') throw fail('summaryMd must be a string')
    if (!['streaming', 'done', 'error'].includes(String(args.status))) throw fail('status must be streaming, done or error')
    const saved = upsertPostSynthesis({
      id: typeof args.id === 'string' ? args.id : undefined, postId: postIdVal, channelId: channelIdVal, employeeId: employeeIdVal,
      employeeName: optionalText(args.employeeName, 'employee name'), sessionId: optionalText(args.sessionId, 'session ID'),
      preset: args.preset as HubAgentPresetId | undefined, summaryMd: args.summaryMd, status: args.status,
    })
    changed('syntheses', { channelIds: [saved.channelId], postIds: [saved.postId] })
    return saved
  }
  if (command === 'channel.sources') return listChannelSources(args)
  if (command === 'channel.source-info') return sourceInfo(args)
  if (command === 'channel.source-image') { fields(args, ['sourceId', 'maxEdge']); const row = sourceRow(args.sourceId); requireChannelSourceReader(row.channel_id, row.id); return readSourceAvatar(row.id) }
  if (command === 'channel.source-order') { fields(args, ['id', 'sourceIds', 'expectedRevision']); return channelSourceOrder(args as any) }
  switch (command) {
    case 'channel.list': fields(args, []); return listChannels()
    case 'channel.get': fields(args, ['id']); return getChannel(args.id)
    case 'channel.history': return channelHistory(args)
    case 'channel.context': return channelReadingContext(args)
    case 'channel.message-send': return sendChannelMessage(args)
    case 'channel.message-post': return postChannelMessage(args)
  }
  if (command === 'channel.publish') return publish(args as ChannelPublishInput)
  if (command === 'channel.media-put') return mediaPut(args as ChannelMediaInput)
  if (command === 'channel.post') { fields(args, ['id']); return getChannelPost(args.id) }
  requireAppAdministrator()
  switch (command) {
    case 'channel.access': { fields(args, ['id', 'employeeIds', 'grants', 'expectedRevision']); const res = channelAccess(args as any); if (args.employeeIds !== undefined || args.grants !== undefined) reconcileSchedules(); return res }
    case 'channel.file-download': fields(args, ['postId', 'fileId']); return downloadChannelFile(text(args.postId, 'post ID'), text(args.fileId, 'file ID'))
    case 'channel.file-status': fields(args, ['postId', 'fileId']); return channelFileStatus(text(args.postId, 'post ID'), text(args.fileId, 'file ID'))
    case 'channel.connection': fields(args, ['id']); channelRow(args.id); return channelConnection(args.id, getChannelSettings())
    case 'channel.avatar-image': fields(args, ['id']); channelRow(args.id); return readChannelAvatar(args.id)
    case 'channel.read-state': return channelReadState(args)
    case 'channel.acknowledge': return acknowledgeChannel(args)
    case 'channel.settings': fields(args, ['patch']); return settings(args.patch)
    case 'channel.aggregate': case 'channel.download': case 'channel.migrate': throw fail('Use the asynchronous channel dispatcher')
    case 'channel.storage-info': fields(args, ['id']); return getChannelStorageInfo(args.id)
    case 'channel.migrate-status': fields(args, ['jobId', 'id', 'channelId', 'entityId', 'cancel']); if (args.cancel === true) throw fail('Use the asynchronous channel dispatcher'); return getChannelMigrationStatus(args as any)
    case 'channel.create': return createConfiguredChannel(args)
    case 'channel.update': return updateConfiguredChannel(args)
    case 'channel.source-add': return addSource(args as ChannelSourceInput)
    case 'channel.source-update': fields(args, ['id', 'patch']); return updateSource(args.id, args.patch)
    case 'channel.source-remove': fields(args, ['id']); return updateSource(args.id, { enabled: false })
    case 'channel.posts': fields(args, ['channelId', ...CHANNEL_FILTER_FIELDS, 'saved', 'query', 'cursor', 'limit', 'order', 'seed', 'snapshot', 'avoidFirst']); if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) throw fail('News page limit must be 1–100'); return queryChannelPosts(args)
    case 'channel.save': fields(args, ['id', 'saved']); archiveSummariesDirty = true; return savePost(args.id, args.saved)
    case 'channel.delete': fields(args, ['id']); archiveSummariesDirty = true; return deletePost(args.id)
    case 'channel.collector-add': return addCollector(args)
    case 'channel.collectors': fields(args, []); return all('SELECT * FROM collectors ORDER BY created_at,id').map(collectorRecord)
    case 'channel.collector-revoke': { fields(args, ['id']); const id = text(args.id, 'collector ID'); run('UPDATE collectors SET revoked_at=COALESCE(revoked_at,?) WHERE id=?', Date.now(), id); changed('sources'); return { id, revoked: true } }
    case 'channel.collector-config': return collectorConfig(args)
    case 'channel.collector-ack': throw fail('Only a collector capability can acknowledge applied subscriptions', 'COLLECTOR_REQUIRED', 403)
    case 'channel.subscription-status': return subscriptionStatus(args)
    case 'channel.storage': fields(args, ['patch']); return configureChannelStorage(args.patch)
    case 'channel.storage-exchange': case 'channel.storage-result': throw fail('Storage transport requires its dedicated collector capability', 'COLLECTOR_REQUIRED', 403)
    case 'channel.media-register': throw fail('Server image registration requires its archive collector capability', 'COLLECTOR_REQUIRED', 403)
    case 'channel.source-avatar-put': { fields(args, ['sourceId', 'name', 'mimeType', 'data']); const src = activeSource(args.sourceId), before = sourceAvatar(src.id), result = putSourceAvatar(args as any); if (before?.sha256 !== result.sha256) changed('avatars', { channelIds: [src.channel_id] }); return result }
    default: throw fail('Unknown channel operation')
  }
}

export function startChannels() { db(); startChannelPruneLoop() }
export function closeChannels() {
  stopChannelPruneLoop(); summariesWarmed = false; archiveSummariesDirty = true
  clearEphemeralChannelEntryAccess(); closeChannelStoragePool(); closeChannelStore()
}
