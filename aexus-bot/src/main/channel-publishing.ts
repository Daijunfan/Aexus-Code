import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type {
  ChannelCollector, ChannelEngineInput, ChannelMediaInput, ChannelPublishInput,
  ChannelPublishResult, CollectorConfig, TelegramPostInfo,
} from '../shared/channels'
import { safeJsonParse } from '../shared/text'
import { isAppAdministrator, requestContext } from './authorization'
import { channelSourceLevel, writableSourceCandidates } from './channel-access'
import { validatedChannelImage } from './channel-avatars'
import { cacheChannelAsset, channelAsset, clearAbsentChannelPost } from './channel-content'
import { deliverChannelNews, freezeChannelNews } from './channel-discussion'
import {
  assertExternalChannel, authorizeSourcePublisher, channelEngine, collectorAllowsSource,
  createProcessSource, employeePublishingSource, sourceEmployee, storeChannelEngine,
} from './channel-engines'
import { channelDocuments } from './channel-files'
import { expireChannelPost } from './channel-prune'
import {
  channelMediaRelPath, getAssetLocation, getChannelStorage, putChannelAssetBytes,
  putChannelAssetBytesLocalSync, recordMigrationDelta, setAssetLocation, withChannelWriteGuard,
} from './channel-storage'
import { channelStorageRpc, channelStorageSettings } from './channel-storage-transport'
import {
  all, canonicalChannelId, changed, channelMedia as media, onChannelStatsPostUpsert,
  one, revision, run, transaction, type Row,
} from './channel-store'
import { collectorDelivery, collectorReceived } from './channel-subscription-sync'
import { employeeIndex } from './employee-index'
import { notifyNewsArrived } from './scheduler/service'

export const channelFail = (message: string, code = 'INVALID_CHANNEL_REQUEST', status = 400) =>
  Object.assign(Error(message), { code, status })
export const sha256Hex = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

export const channelFields = (value: Record<string, unknown>, allowed: string[]) => {
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined && !allowed.includes(key)) throw channelFail('Unknown channel field: ' + key)
  }
}

export const channelText = (value: unknown, label: string, max = 500) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw channelFail('Provide a valid ' + label)
  return value.trim()
}

export const channelOptionalText = (value: unknown, label: string, max = 500) =>
  value === undefined ? undefined : channelText(value, label, max)

export const channelWebUrl = (value: unknown) => {
  if (value === undefined || value === '') return undefined
  const url = new URL(channelText(value, 'HTTP URL', 4096))
  if (!['http:', 'https:'].includes(url.protocol)) throw channelFail('Use an HTTP or HTTPS URL')
  return url.href
}

export const channelTimestamp = (value: unknown, now = Date.now()) => {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > now + 300_000) {
    throw channelFail('publishedAt must be Unix milliseconds, not a future date')
  }
  return Number(value)
}

export const channelPositive = (value: unknown, label: string) => {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw channelFail('Provide a positive ' + label)
  return Number(value)
}

export function channelRow(id: unknown): Row {
  const row = one('SELECT * FROM channels WHERE id=?', canonicalChannelId(channelText(id, 'channel ID')))
  if (!row) throw channelFail('Unknown news channel', 'CHANNEL_NOT_FOUND', 404)
  return row
}

export function sourceRow(id: unknown): Row {
  const row = one('SELECT * FROM sources WHERE id=?', channelText(id, 'source ID'))
  if (!row) throw channelFail('Unknown news source', 'SOURCE_NOT_FOUND', 404)
  return row
}

const makePostId = (sourceId: string, externalId: string) => 'np_' + sha256Hex(JSON.stringify([sourceId, externalId]))

export function activeSource(id: unknown, collector?: ChannelCollector): Row {
  const row = sourceRow(channelText(id, 'source ID'))
  if (collector) {
    if (!collectorAllowsSource(row, collector)) throw channelFail('Collector cannot publish this source', 'SOURCE_FORBIDDEN', 403)
  } else if (row.plugin === 'employee' || isAppAdministrator()) {
    authorizeSourcePublisher(row)
  } else if (channelSourceLevel(row.channel_id, row.id) !== 'write') {
    throw channelFail('Write access is required for this news source', 'CHANNEL_PUBLISH_FORBIDDEN', 403)
  }
  if (!row.enabled) throw channelFail('Source is disabled; refresh collector configuration', 'SOURCE_DISABLED', 409)
  return row
}

function publicationSource(args: { sourceId?: string; channelId?: string }, collector?: ChannelCollector): Row {
  if ((args.sourceId === undefined) === (args.channelId === undefined)) throw channelFail('Choose sourceId or channelId, not both')
  if (args.sourceId !== undefined) return activeSource(args.sourceId, collector)
  if (collector) throw channelFail('Collector publication requires its sourceId', 'SOURCE_FORBIDDEN', 403)
  const channel = channelRow(args.channelId)
  if (channelEngine(channel.id).kind === 'employees') return activeSource(employeePublishingSource(channel.id).id)
  const writable = writableSourceCandidates(channel.id)
  if (writable.length === 0) throw channelFail('Write access is required for this news channel', 'CHANNEL_PUBLISH_FORBIDDEN', 403)
  if (writable.length > 1) throw channelFail('Choose a writable source with sourceId')
  return activeSource(writable[0].id)
}

export function publicationTarget(args: Pick<ChannelPublishInput, 'sourceId' | 'channelId' | 'externalId'>, collector?: ChannelCollector) {
  const src = publicationSource(args, collector)
  const externalId = channelText(args.externalId, 'external item ID', 1024)
  const principal = collector ? undefined : requestContext().principal
  const employeeId = !collector && src.plugin !== 'employee' && principal?.kind === 'agent' && !isAppAdministrator(principal)
    ? principal.employeeId
    : undefined
  if (employeeId) return { src, employeeId, externalId: 'aexus-employee:' + sha256Hex(JSON.stringify([employeeId, externalId])) }
  if (externalId.startsWith('aexus-employee:')) throw channelFail('This item ID is reserved for employee publications')
  return { src, employeeId, externalId }
}

function itemState(sourceId: string, externalId: string, publishedAt: number) {
  sourceRow(sourceId)
  const id = makePostId(sourceId, externalId)
  const row = one('SELECT * FROM posts WHERE id=?', id)
  const now = Date.now()
  const expiresAt = Number.MAX_SAFE_INTEGER
  if (row && row.published_at !== publishedAt) throw channelFail('An existing item cannot change its publishedAt', 'POST_ID_CONFLICT', 409)
  return { id, row, now, expiresAt }
}

function telegramInfo(value: unknown, plugin: string): TelegramPostInfo | undefined {
  if (value === undefined) return undefined
  if (plugin !== 'telegram' || !value || typeof value !== 'object' || Array.isArray(value)) {
    throw channelFail('Telegram metadata requires a Telegram source')
  }
  const input = value as Record<string, any>
  channelFields(input, ['groupId', 'views', 'subscriberCount', 'reactions'])
  if (input.groupId !== undefined && (typeof input.groupId !== 'string' || !/^\d{1,30}$/.test(input.groupId))) {
    throw channelFail('Invalid Telegram album ID')
  }
  for (const field of ['views', 'subscriberCount']) {
    if (input[field] !== undefined && (!Number.isSafeInteger(input[field]) || input[field] < 0)) throw channelFail('Invalid Telegram count')
  }
  if (
    input.reactions !== undefined &&
    (!Array.isArray(input.reactions) || input.reactions.length > 32 ||
      input.reactions.some((r: any) => !r || typeof r.emoji !== 'string' || r.emoji.length > 64 || !Number.isSafeInteger(r.count) || r.count < 0))
  ) {
    throw channelFail('Invalid Telegram reactions')
  }
  return input
}

export function publish(
  args: ChannelPublishInput,
  collector?: ChannelCollector,
  batchChanged?: { channelIds: Set<string>; postIds: string[] },
): ChannelPublishResult {
  channelFields(args as any, [
    'sourceId', 'channelId', 'externalId', 'publishedAt', 'title', 'body', 'url', 'authorName',
    'authorUrl', 'avatarMediaId', 'mediaIds', 'files', 'telegram', 'contentHash',
  ])
  const { src, employeeId: scopedAuthor, externalId } = publicationTarget(args, collector)
  const publishedAt = channelTimestamp(args.publishedAt)
  const item = itemState(src.id, externalId, publishedAt)
  if (scopedAuthor && (args.authorUrl !== undefined || args.avatarMediaId !== undefined || args.telegram !== undefined || args.files?.length)) {
    throw channelFail('Employee publications support text, links and uploaded images', 'CHANNEL_PUBLISH_FORBIDDEN', 403)
  }
  if (typeof args.title !== 'string' || args.title.length > 1000 || typeof args.body !== 'string' || Buffer.byteLength(args.body) > 1024 * 1024) {
    throw channelFail('News requires a title up to 1000 characters and a body up to 1 MiB')
  }
  const telegram = telegramInfo(args.telegram, src.plugin)
  const files = channelDocuments(args.files)
  const engine = channelEngine(src.channel_id)
  if (files.length && !channelStorageSettings() && (engine.kind !== 'external' || !engine.fileStorage)) {
    throw channelFail('Configure cloud file storage before publishing document metadata')
  }
  const ids = args.mediaIds ?? []
  if (!Array.isArray(ids) || ids.length > 16 || ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length) {
    throw channelFail('Choose up to 16 unique uploaded images')
  }
  const employeeId = scopedAuthor ?? sourceEmployee(src.id)
  const employeeName = employeeId ? employeeIndex().get(employeeId)?.title : undefined
  if (employeeId && args.authorName !== undefined && args.authorName !== employeeName) {
    throw channelFail('Cannot publish as another author', 'CHANNEL_PUBLISH_FORBIDDEN', 403)
  }
  const title = args.title.trim()
  const body = args.body
  const url = channelWebUrl(args.url)
  const authorName = employeeName ?? channelOptionalText(args.authorName, 'author name')
  const authorUrl = channelWebUrl(args.authorUrl)
  const avatar = channelOptionalText(args.avatarMediaId, 'avatar media ID')
  const payloadHash = sha256Hex(JSON.stringify([
    title, body, url ?? null, authorName ?? null, authorUrl ?? null, avatar ?? null, ids,
    ...(files.length ? [files] : []), ...(telegram ? [telegram] : []),
  ]))
  const contentHash = channelOptionalText(args.contentHash, 'content hash', 128) ?? payloadHash
  if (!title && !body.trim() && !ids.some((id) => id !== avatar) && !files.length && !url) {
    throw channelFail('News requires text, a body image or a source URL')
  }
  const result = (status: ChannelPublishResult['status'], storedHash = contentHash): ChannelPublishResult => ({
    id: item.id, channelId: src.channel_id, status, contentHash: storedHash, expiresAt: item.expiresAt,
  })
  if (item.row && ['deleted', 'expired'].includes(item.row.state)) return result(item.row.state, item.row.content_hash)
  if (item.row?.state === 'active' && item.row.saved_at === null && item.expiresAt <= item.now) {
    expireChannelPost(item.row, 'expired')
    if (batchChanged) { batchChanged.channelIds.add(src.channel_id); batchChanged.postIds.push(item.id) }
    else changed('posts', { channelIds: [src.channel_id], postIds: [item.id] })
    return result('expired', item.row.content_hash)
  }
  if (item.row?.state === 'active' && item.row.payload_hash === payloadHash && item.row.content_hash === contentHash) return result('duplicate')
  if (item.expiresAt <= item.now) return result('expired', item.row?.content_hash ?? contentHash)
  for (const file of files) {
    if (file.thumbnailMediaId && !ids.includes(file.thumbnailMediaId)) throw channelFail('Document thumbnail must be an uploaded image in this item')
  }
  for (const id of [...ids, ...(avatar ? [avatar] : [])]) {
    if (!one('SELECT id FROM media WHERE id=? AND post_id=? AND source_id=?', id, item.id, src.id)) {
      throw channelFail('Media is not an uploaded image for this source item', 'MEDIA_SCOPE_MISMATCH', 403)
    }
  }
  if (item.row?.content_hash === contentHash && item.row.payload_hash !== payloadHash) {
    throw channelFail('Content hash was reused for a different payload', 'CONTENT_HASH_CONFLICT', 409)
  }
  transaction(() => {
    run(
      `INSERT INTO posts(id,source_id,external_id,state,title,body,url,author_name,author_url,avatar_media_id,published_at,received_at,updated_at,expires_at,saved_at,content_hash,payload_hash,media_ids,forget_at) VALUES(?,?,?,'active',?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL)
 ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,url=excluded.url,author_name=excluded.author_name,author_url=excluded.author_url,avatar_media_id=excluded.avatar_media_id,updated_at=excluded.updated_at,content_hash=excluded.content_hash,payload_hash=excluded.payload_hash,media_ids=excluded.media_ids`,
      item.id, src.id, externalId, title, body, url ?? null, authorName ?? null, authorUrl ?? null, avatar ?? null,
      publishedAt, item.now, item.now, item.expiresAt, contentHash, payloadHash, JSON.stringify(ids),
    )
    run('UPDATE posts SET remote_files=?,telegram=? WHERE id=?', JSON.stringify(files), telegram ? JSON.stringify(telegram) : null, item.id)
    onChannelStatsPostUpsert({ channelId: src.channel_id, postId: item.id, title, publishedAt, sourceName: src.name, isNew: !item.row, now: item.now })
    if (!item.row) freezeChannelNews(src.channel_id, item.id, sourceEmployee(src.id))
  })
  clearAbsentChannelPost(item.id)
  if (batchChanged) { batchChanged.channelIds.add(src.channel_id); batchChanged.postIds.push(item.id) }
  else changed('posts', { channelIds: [src.channel_id], postIds: [item.id] })
  if (!item.row) {
    const channelName = one('SELECT name FROM channels WHERE id=?', src.channel_id)?.name
    notifyNewsArrived({
      id: item.id, channelId: src.channel_id, channelName: typeof channelName === 'string' ? channelName : undefined,
      sourceId: src.id, sourceName: src.name, sourceLocator: src.locator, sourceTargetId: src.target_id,
      plugin: src.plugin, authorName, authorUrl, title, body, url,
      hasMedia: ids.some((id) => id !== avatar), hasLinks: Boolean(url || /https?:\/\//i.test(body)),
      publishedAt, receivedAt: item.now,
    }, employeeId)
    deliverChannelNews(src.channel_id, item.id)
  }
  return result(item.row ? 'updated' : 'created')
}

const SERVER_IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
}

export async function publishBatch(args: Record<string, any>, collector: ChannelCollector) {
  if (collector.id !== channelStorageSettings()?.collectorId || collector.sourceIds !== 'all') {
    throw channelFail('Only the configured archive collector can batch-publish server items', 'SOURCE_FORBIDDEN', 403)
  }
  channelFields(args, ['items'])
  if (!Array.isArray(args.items) || !args.items.length || args.items.length > 100) throw channelFail('Choose 1 to 100 batch items')
  type PreparedMedia = {
    id: string; postId: string; sourceId: string; key: string; name: string
    mimeType: string; bytes: number; sha256: string; extension: string; isAvatar: boolean; isThumbnail: boolean
  }
  const results: Array<{ ok: true; data: ChannelPublishResult } | { ok: false; error: string; code: string }> = new Array(args.items.length)
  const prepared = new Map<number, { post: Record<string, any>; media: PreparedMedia[] }>()
  const toImport = new Map<string, { id: string; sha256: string; bytes: number; mimeType: string }>()
  for (let index = 0; index < args.items.length; index++) {
    const entry = args.items[index]
    try {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw channelFail('Invalid batch item')
      channelFields(entry, ['media', 'post'])
      if (!entry.post || typeof entry.post !== 'object' || Array.isArray(entry.post)) throw channelFail('Invalid batch post')
      const mediaList = entry.media ?? []
      if (!Array.isArray(mediaList) || mediaList.length > 17) throw channelFail('Choose up to 17 batch media descriptors per item')
      const mediaPrepared: PreparedMedia[] = []
      for (const raw of mediaList) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw channelFail('Invalid server image metadata')
        channelFields(raw, ['sourceId', 'externalId', 'publishedAt', 'mediaKey', 'name', 'mimeType', 'sha256', 'bytes', 'avatar', 'thumbnail'])
        const src = activeSource(raw.sourceId, collector)
        const item = itemState(src.id, channelText(raw.externalId, 'external item ID', 1024), channelTimestamp(raw.publishedAt))
        const key = channelText(raw.mediaKey, 'media key', 1024)
        const name = channelText(raw.name, 'image filename', 255)
        const extension = SERVER_IMAGE_EXTENSIONS[raw.mimeType]
        if (!extension || !Number.isSafeInteger(raw.bytes) || raw.bytes < 1 || raw.bytes > 8 * 1024 * 1024 || typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.sha256) || /[\\/\x00-\x1f]/.test(name)) {
          throw channelFail('Invalid server image metadata')
        }
        if (item.row?.state === 'deleted') throw channelFail('News was deleted; do not replay it', 'POST_DELETED', 410)
        const id = 'nm_' + sha256Hex(JSON.stringify([item.id, key, raw.sha256]))
        if (!one('SELECT 1 FROM media WHERE id=?', id) && !toImport.has(id)) {
          toImport.set(id, { id, sha256: raw.sha256, bytes: raw.bytes, mimeType: raw.mimeType })
        }
        mediaPrepared.push({ id, postId: item.id, sourceId: src.id, key, name, mimeType: raw.mimeType, bytes: raw.bytes, sha256: raw.sha256, extension, isAvatar: !!raw.avatar, isThumbnail: !!raw.thumbnail })
      }
      prepared.set(index, { post: { ...entry.post }, media: mediaPrepared })
    } catch (cause) {
      const error = cause as Error & { code?: string }
      results[index] = { ok: false, error: error.message, code: error.code ?? 'INVALID_CHANNEL_REQUEST' }
    }
  }
  const missing = new Set<string>()
  const assets = [...toImport.values()]
  for (let offset = 0; offset < assets.length; offset += 200) {
    const linked = await channelStorageRpc<{ missing: string[] }>('assets-import', { verifyImage: true, assets: assets.slice(offset, offset + 200) })
    for (const id of linked.missing) missing.add(id)
  }
  transaction(() => {
    for (const { media: list } of prepared.values()) {
      for (const m of list) {
        if (missing.has(m.id) || one('SELECT 1 FROM media WHERE id=?', m.id)) continue
        run(
          'INSERT OR REPLACE INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
          m.id, m.postId, m.sourceId, m.key, m.name, m.mimeType, m.bytes, m.sha256, m.id + '.' + m.extension, Number.MAX_SAFE_INTEGER,
        )
      }
    }
  })
  const batchChanged = { channelIds: new Set<string>(), postIds: [] as string[] }
  for (const [index, { post, media: list }] of prepared) {
    if (list.some((m) => missing.has(m.id))) {
      results[index] = { ok: false, error: 'The original server image was not found or failed verification', code: 'SOURCE_ASSET_MISSING' }
      continue
    }
    try {
      const mediaIds: string[] = []
      let avatarMediaId: string | undefined = post.avatarMediaId
      let thumbnailMediaId: string | undefined
      for (const m of list) {
        if (m.isThumbnail) thumbnailMediaId = m.id
        if (m.isAvatar) avatarMediaId = m.id
        else mediaIds.push(m.id)
      }
      const nextPost: Record<string, any> = { ...post }
      if (list.length) {
        nextPost.mediaIds = [...(Array.isArray(post.mediaIds) ? post.mediaIds : []), ...mediaIds]
        if (avatarMediaId) nextPost.avatarMediaId = avatarMediaId
        if (thumbnailMediaId && Array.isArray(nextPost.files) && nextPost.files.length) {
          nextPost.files = [{ ...nextPost.files[0], thumbnailMediaId }, ...nextPost.files.slice(1)]
        }
      }
      results[index] = { ok: true, data: publish(nextPost as ChannelPublishInput, collector, batchChanged) }
    } catch (cause) {
      const error = cause as Error & { code?: string }
      results[index] = { ok: false, error: error.message, code: error.code ?? 'INVALID_CHANNEL_REQUEST' }
    }
  }
  if (batchChanged.postIds.length) changed('posts', { channelIds: [...batchChanged.channelIds], postIds: batchChanged.postIds })
  return { results }
}

export function mediaPut(args: ChannelMediaInput, collector?: ChannelCollector) {
  channelFields(args as any, ['sourceId', 'channelId', 'externalId', 'publishedAt', 'mediaKey', 'name', 'mimeType', 'data'])
  const { src, externalId } = publicationTarget(args, collector)
  const publishedAt = channelTimestamp(args.publishedAt)
  const item = itemState(src.id, externalId, publishedAt)
  const key = channelText(args.mediaKey, 'media key', 1024)
  const name = channelText(args.name, 'image filename', 255)
  if (item.row?.state === 'deleted') throw channelFail('News was deleted; do not replay it', 'POST_DELETED', 410)
  if (item.row?.state === 'expired' || item.expiresAt <= item.now) throw channelFail('News is outside the 7-day receive window', 'POST_EXPIRED', 410)
  const { data, sha256, extension } = validatedChannelImage(args)
  const id = 'nm_' + sha256Hex(JSON.stringify([item.id, key, sha256]))
  const old = one('SELECT * FROM media WHERE id=?', id)
  const chStorage = getChannelStorage(String(src.channel_id))
  if (old && (channelAsset(id) || getAssetLocation('media', id))) return { media: media(old), duplicate: true }
  const file = id + '.' + extension
  const chId = String(src.channel_id)
  const rel = channelMediaRelPath(id, sha256, extension)
  if (chStorage?.kind === 'local') {
    putChannelAssetBytesLocalSync(chStorage, rel, data, sha256)
    setAssetLocation({ kind: 'media', assetId: id, channelId: chId, storageRel: rel, sha256, bytes: data.length, mimeType: args.mimeType, name })
    recordMigrationDelta(chId, { kind: 'media', assetId: id, relPath: rel, data, mimeType: args.mimeType, name, sha256 })
    cacheChannelAsset(id, data, args.mimeType, Boolean(channelStorageSettings()))
  } else {
    cacheChannelAsset(id, data, args.mimeType, true)
    recordMigrationDelta(chId, { kind: 'media', assetId: id, relPath: rel, data, mimeType: args.mimeType, name, sha256 })
    if (chStorage?.kind === 'remote') {
      const mime = args.mimeType
      void withChannelWriteGuard(chId, async () => {
        await putChannelAssetBytes(chStorage, rel, data, sha256)
        setAssetLocation({ kind: 'media', assetId: id, channelId: chId, storageRel: rel, sha256, bytes: data.length, mimeType: mime, name })
      }).catch(() => {})
    }
  }
  run(
    'INSERT OR REPLACE INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    id, item.id, src.id, key, name, args.mimeType, data.length, sha256, file, item.expiresAt,
  )
  return { media: media(one('SELECT * FROM media WHERE id=?', id)!), duplicate: false }
}

export async function mediaPutAsync(args: ChannelMediaInput, collector?: ChannelCollector) {
  channelFields(args as any, ['sourceId', 'channelId', 'externalId', 'publishedAt', 'mediaKey', 'name', 'mimeType', 'data'])
  const { src, externalId } = publicationTarget(args, collector)
  const chStorage = getChannelStorage(String(src.channel_id))
  if (!chStorage || chStorage.kind === 'local') return mediaPut(args, collector)
  const chId = String(src.channel_id)
  return withChannelWriteGuard(chId, async () => {
    const publishedAt = channelTimestamp(args.publishedAt)
    const item = itemState(src.id, externalId, publishedAt)
    const key = channelText(args.mediaKey, 'media key', 1024)
    const name = channelText(args.name, 'image filename', 255)
    if (item.row?.state === 'deleted') throw channelFail('News was deleted; do not replay it', 'POST_DELETED', 410)
    if (item.row?.state === 'expired' || item.expiresAt <= item.now) throw channelFail('News is outside the 7-day receive window', 'POST_EXPIRED', 410)
    const { data, sha256, extension } = validatedChannelImage(args)
    const id = 'nm_' + sha256Hex(JSON.stringify([item.id, key, sha256]))
    const old = one('SELECT * FROM media WHERE id=?', id)
    if (old && getAssetLocation('media', id)) return { media: media(old), duplicate: true }
    const file = id + '.' + extension
    const rel = channelMediaRelPath(id, sha256, extension)
    await putChannelAssetBytes(chStorage, rel, data, sha256)
    setAssetLocation({ kind: 'media', assetId: id, channelId: chId, storageRel: rel, sha256, bytes: data.length, mimeType: args.mimeType, name })
    recordMigrationDelta(chId, { kind: 'media', assetId: id, relPath: rel, data, mimeType: args.mimeType, name, sha256 })
    cacheChannelAsset(id, data, args.mimeType, Boolean(channelStorageSettings()))
    run(
      'INSERT OR REPLACE INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id, item.id, src.id, key, name, args.mimeType, data.length, sha256, file, item.expiresAt,
    )
    return { media: media(one('SELECT * FROM media WHERE id=?', id)!), duplicate: false }
  })
}

export async function mediaRegister(args: Record<string, any>, collector: ChannelCollector) {
  if (collector.id !== channelStorageSettings()?.collectorId || collector.sourceIds !== 'all') {
    throw channelFail('Only the configured archive collector can register server images', 'SOURCE_FORBIDDEN', 403)
  }
  channelFields(args, ['sourceId', 'externalId', 'publishedAt', 'mediaKey', 'name', 'mimeType', 'sha256', 'bytes'])
  const src = activeSource(args.sourceId, collector)
  const item = itemState(src.id, channelText(args.externalId, 'external item ID', 1024), channelTimestamp(args.publishedAt))
  const key = channelText(args.mediaKey, 'media key', 1024)
  const name = channelText(args.name, 'image filename', 255)
  const extension = SERVER_IMAGE_EXTENSIONS[args.mimeType]
  if (!extension || !Number.isSafeInteger(args.bytes) || args.bytes < 1 || args.bytes > 8 * 1024 * 1024 || typeof args.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(args.sha256) || /[\\/\x00-\x1f]/.test(name)) {
    throw channelFail('Invalid server image metadata')
  }
  if (item.row?.state === 'deleted') throw channelFail('News was deleted; do not replay it', 'POST_DELETED', 410)
  const id = 'nm_' + sha256Hex(JSON.stringify([item.id, key, args.sha256]))
  const old = one('SELECT * FROM media WHERE id=?', id)
  if (old) return { media: media(old), duplicate: true }
  const linked = await channelStorageRpc<{ missing: string[] }>('assets-import', {
    verifyImage: true, assets: [{ id, sha256: args.sha256, bytes: args.bytes, mimeType: args.mimeType }],
  })
  if (linked.missing.length) throw channelFail('The original server image was not found or failed verification', 'SOURCE_ASSET_MISSING', 409)
  run(
    'INSERT OR REPLACE INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    id, item.id, src.id, key, name, args.mimeType, args.bytes, args.sha256, id + '.' + extension, Number.MAX_SAFE_INTEGER,
  )
  return { media: media(one('SELECT * FROM media WHERE id=?', id)!), duplicate: false }
}

export function collectorRecord(row: Row): ChannelCollector {
  return {
    id: row.id, name: row.name, sourceIds: safeJsonParse<string[] | 'all'>(row.source_ids, []),
    createdAt: row.created_at, ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  }
}

export function addCollector(args: Record<string, any>): { collector: ChannelCollector; token: string } {
  channelFields(args, ['name', 'sourceIds', 'channelId'])
  const name = channelText(args.name, 'collector name')
  if (args.channelId !== undefined) {
    if (args.sourceIds !== undefined) throw channelFail('Choose channelId or sourceIds, not both')
    const channel = channelRow(args.channelId)
    assertExternalChannel(channel.id)
    const result = transaction(() => {
      const sources = all('SELECT id FROM sources WHERE channel_id=?', channel.id).map((row) => String(row.id))
      if (!sources.length) sources.push(createProcessSource(channel.id, name))
      const issued = addCollector({ name, sourceIds: sources })
      const engine = channelEngine(channel.id)
      if (engine.kind !== 'external') throw channelFail('Choose an external channel')
      storeChannelEngine(channel.id, { ...(engine as ChannelEngineInput & { kind: 'external' }), collectorId: issued.collector.id })
      run('UPDATE channels SET revision=revision+1,updated_at=? WHERE id=?', Date.now(), channel.id)
      return issued
    })
    changed('channels', { channelIds: [channel.id] })
    return result
  }
  const sourceIds = args.sourceIds ?? 'all'
  if (sourceIds !== 'all' && (!Array.isArray(sourceIds) || !sourceIds.length || sourceIds.some((id: unknown) => typeof id !== 'string'))) {
    throw channelFail('Choose all or explicit source IDs')
  }
  if (sourceIds !== 'all') {
    for (const id of sourceIds) {
      if (sourceRow(id).plugin === 'employee') throw channelFail('Collector credentials cannot include employee publishing sources')
    }
  }
  const id = 'ncc_' + randomUUID()
  const token = 'news_' + randomBytes(32).toString('hex')
  run('INSERT INTO collectors VALUES(?,?,?,?,?,NULL)', id, name, sha256Hex(token), JSON.stringify(sourceIds === 'all' ? 'all' : [...new Set(sourceIds)]), Date.now())
  return { collector: collectorRecord(one('SELECT * FROM collectors WHERE id=?', id)!), token }
}

export function authenticateCollector(token: unknown): ChannelCollector {
  if (typeof token !== 'string' || token.length > 512) throw channelFail('Invalid collector token', 'COLLECTOR_UNAUTHORIZED', 401)
  const row = one('SELECT * FROM collectors WHERE token_hash=? AND revoked_at IS NULL', sha256Hex(token))
  if (!row) throw channelFail('Invalid or revoked collector token', 'COLLECTOR_UNAUTHORIZED', 401)
  return collectorRecord(row)
}

export function collectorConfig(args: Record<string, any>, collector?: ChannelCollector): CollectorConfig {
  channelFields(args, ['sinceRevision'])
  const current = revision('config_revision')
  if (args.sinceRevision !== undefined && !Number.isSafeInteger(args.sinceRevision)) throw channelFail('Invalid configuration revision')
  if (args.sinceRevision === current && (!collector || (collectorDelivery(collector.id) ?? -1) >= current)) return { revision: current, changed: false }
  if (collector) collectorReceived(collector.id, current)
  const engineCache = new Map<string, ReturnType<typeof channelEngine>>()
  const cachedEngine = (channelId: string) => {
    let hit = engineCache.get(channelId)
    if (!hit) { hit = channelEngine(channelId); engineCache.set(channelId, hit) }
    return hit
  }
  return {
    revision: current,
    changed: true,
    targets: all('SELECT * FROM sources ORDER BY created_at,id')
      .filter((row) => row.plugin !== 'employee' && (!collector || collectorAllowsSource(row, collector)))
      .map((row) => {
        const eng = cachedEngine(String(row.channel_id))
        return {
          ...(eng.kind === 'external' && (eng as ChannelEngineInput & { fileStorage?: unknown }).fileStorage ? { collectFiles: true } : {}),
          sourceId: row.id, targetId: row.target_id, plugin: row.plugin, locator: row.locator,
          name: row.name, enabled: !!row.enabled, pollSeconds: row.poll_seconds,
        }
      }),
  }
}
