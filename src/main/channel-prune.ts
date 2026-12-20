import fs from 'node:fs'
import path from 'node:path'
import { NEWS_RETENTION_MS } from '../shared/channels'
import { safeJsonParse } from '../shared/text'
import { checkpointChannelWal } from './channel-persistence'
import {
  deleteAssetLocation,
  deleteChannelAssetRelPaths,
  getAssetLocation,
  getChannelStorage,
} from './channel-storage'
import { channelStorageSettings } from './channel-storage-transport'
import {
  all,
  changed,
  db,
  directory,
  getMaxUnsavedPostsPerChannel,
  mediaDirectory,
  onChannelStatsPostRemoved,
  one,
  recomputeChannelStats,
  run,
  transaction,
  type Row,
} from './channel-store'

const WAL_CHECKPOINT_INTERVAL_CYCLES = 10
const WAL_TRUNCATE_THRESHOLD_BYTES = 4 * 1024 * 1024

let timer: ReturnType<typeof setInterval> | undefined
let channelLifecycleGen = 0
let pruningNews = false
let pruneCycleCount = 0

export type PruneChannelNewsPlan = {
  expiredCount: number
  filesToDelete: string[]
  channelRelsToDelete: Map<string, string[]>
  knownMediaFiles: Set<string>
}

export function expireChannelPost(row: Row, state: 'deleted' | 'expired', now = Date.now()): void {
  const wasSaved = row.saved_at !== null
  const wasUnread = !one('SELECT 1 FROM channel_user_reads WHERE entry_id=?', row.id)
  const channelId = row.channel_id ?? one('SELECT channel_id FROM sources WHERE id=?', row.source_id)?.channel_id
  const remoteCleanup: string[] = []
  const chStorage = channelId ? getChannelStorage(String(channelId)) : undefined
  transaction(() => {
    run(
      "UPDATE posts SET state=?,title=NULL,body=NULL,url=NULL,author_name=NULL,author_url=NULL,avatar_media_id=NULL,saved_at=NULL,media_ids='[]',forget_at=?,updated_at=? WHERE id=?",
      state,
      now + NEWS_RETENTION_MS,
      now,
      row.id,
    )
    for (const asset of all('SELECT * FROM media WHERE post_id=?', row.id)) {
      fs.rmSync(path.join(mediaDirectory, asset.file), { force: true })
      const loc = getAssetLocation('media', String(asset.id))
      if (loc) {
        remoteCleanup.push(loc.storageRel)
        deleteAssetLocation('media', String(asset.id))
      }
      run('DELETE FROM media WHERE id=?', asset.id)
    }
    run('DELETE FROM channel_user_reads WHERE entry_id=?', row.id)
    if (channelId) onChannelStatsPostRemoved(String(channelId), String(row.id), wasSaved, wasUnread, now)
  })
  if (chStorage && remoteCleanup.length) {
    void deleteChannelAssetRelPaths(chStorage, remoteCleanup).catch(() => {})
  }
}

function shouldRunPeriodicWalTruncate(): boolean {
  if (pruneCycleCount % WAL_CHECKPOINT_INTERVAL_CYCLES === 0) return true
  try {
    const walPath = path.join(directory, 'channels.sqlite-wal')
    const st = fs.statSync(walPath, { throwIfNoEntry: false })
    return Boolean(st && st.size >= WAL_TRUNCATE_THRESHOLD_BYTES)
  } catch {
    return false
  }
}

export function collectAndExpireChannelNews(now = Date.now()): PruneChannelNewsPlan | null {
  const hasGlobalCollectorArchive = Boolean(channelStorageSettings())
  if (hasGlobalCollectorArchive && !one("SELECT value FROM metadata WHERE key='content_memory_migrated'")) return null
  const filesToDelete: string[] = []
  const channelRelsToDelete = new Map<string, string[]>()
  const queueChannelAssetDelete = (mediaId: string) => {
    const loc = getAssetLocation('media', mediaId)
    if (!loc) return
    let list = channelRelsToDelete.get(loc.channelId)
    if (!list) {
      list = []
      channelRelsToDelete.set(loc.channelId, list)
    }
    list.push(loc.storageRel)
    deleteAssetLocation('media', mediaId)
  }
  const expiredChannels = new Set<string>()
  const unsavedCap = !hasGlobalCollectorArchive ? getMaxUnsavedPostsPerChannel() : null

  const expiredCount = transaction(() => {
    const toExpireById = new Map<string, Row>()
    for (const row of all(
      "SELECT p.*,s.channel_id FROM posts p JOIN sources s ON s.id=p.source_id WHERE p.state='active' AND p.saved_at IS NULL AND p.expires_at<=?",
      now,
    )) {
      toExpireById.set(String(row.id), row)
    }
    if (unsavedCap !== null && unsavedCap >= 1) {
      const overCapChannels = all(
        "SELECT s.channel_id AS channel_id FROM posts p JOIN sources s ON s.id=p.source_id WHERE p.state='active' AND p.saved_at IS NULL AND p.expires_at>? GROUP BY s.channel_id HAVING COUNT(*)>?",
        now,
        unsavedCap,
      )
      for (const ch of overCapChannels) {
        const overflowRows = all(
          "SELECT p.*,s.channel_id FROM posts p JOIN sources s ON s.id=p.source_id WHERE s.channel_id=? AND p.state='active' AND p.saved_at IS NULL AND p.expires_at>? ORDER BY p.published_at DESC,p.received_at DESC,p.id DESC LIMIT -1 OFFSET ?",
          String(ch.channel_id),
          now,
          unsavedCap,
        )
        for (const row of overflowRows) {
          toExpireById.set(String(row.id), row)
        }
      }
    }

    for (const row of toExpireById.values()) {
      expiredChannels.add(String(row.channel_id))
      run(
        "UPDATE posts SET state='expired',title=NULL,body=NULL,url=NULL,author_name=NULL,author_url=NULL,avatar_media_id=NULL,saved_at=NULL,media_ids='[]',forget_at=?,updated_at=? WHERE id=?",
        now + NEWS_RETENTION_MS,
        now,
        row.id,
      )
      for (const asset of all('SELECT * FROM media WHERE post_id=?', row.id)) {
        filesToDelete.push(path.join(mediaDirectory, String(asset.file)))
        queueChannelAssetDelete(String(asset.id))
        run('DELETE FROM media WHERE id=?', asset.id)
      }
      run('DELETE FROM channel_user_reads WHERE entry_id=?', row.id)
    }
    for (const cid of expiredChannels) recomputeChannelStats(cid, now)
    for (const asset of all(
      'SELECT m.*,p.state,p.saved_at,p.expires_at AS post_expiry,p.media_ids,p.avatar_media_id FROM media m LEFT JOIN posts p ON p.id=m.post_id',
    )) {
      const referenced =
        asset.state === 'active' &&
        (asset.saved_at !== null || asset.post_expiry > now) &&
        (safeJsonParse<string[]>(asset.media_ids, []).includes(asset.id) || asset.avatar_media_id === asset.id)
      if (!referenced && asset.expires_at <= now) {
        filesToDelete.push(path.join(mediaDirectory, String(asset.file)))
        queueChannelAssetDelete(String(asset.id))
        run('DELETE FROM media WHERE id=?', asset.id)
      }
    }
    run("DELETE FROM posts WHERE state IN ('deleted','expired') AND forget_at<=?", now)
    run(
      "DELETE FROM channel_deliveries WHERE kind='news' AND NOT EXISTS(SELECT 1 FROM posts WHERE posts.id=channel_deliveries.entry_id)",
    )
    run(
      "DELETE FROM channel_user_reads WHERE NOT EXISTS(SELECT 1 FROM posts p WHERE p.id=channel_user_reads.entry_id AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?)) AND NOT EXISTS(SELECT 1 FROM channel_messages m WHERE m.id=channel_user_reads.entry_id)",
      now,
    )
    return toExpireById.size
  })

  pruneCycleCount += 1
  const knownMediaFiles = new Set(all('SELECT file FROM media').map((row) => String(row.file)))
  if (expiredCount > 0 || shouldRunPeriodicWalTruncate()) {
    try {
      db().exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {}
    checkpointChannelWal('TRUNCATE')
  }
  if (expiredCount > 0) {
    changed('posts', { channelIds: [...expiredChannels] })
  }
  return { expiredCount, filesToDelete, channelRelsToDelete, knownMediaFiles }
}

/** Only local channel storage is reclaimed; collector/remote retention is never changed. */
export function pruneChannelNews(now = Date.now()) {
  const plan = collectAndExpireChannelNews(now)
  if (!plan) return { expired: 0 }
  for (const target of plan.filesToDelete) fs.rmSync(target, { force: true })
  for (const name of fs.readdirSync(mediaDirectory)) {
    if (!plan.knownMediaFiles.has(name)) fs.rmSync(path.join(mediaDirectory, name), { force: true })
  }
  for (const [cid, rels] of plan.channelRelsToDelete) {
    const st = getChannelStorage(cid)
    if (st) void deleteChannelAssetRelPaths(st, rels).catch(() => {})
  }
  return { expired: plan.expiredCount }
}

export async function pruneChannelNewsAsync(now = Date.now(), gen = channelLifecycleGen) {
  if (pruningNews || gen !== channelLifecycleGen) return { expired: 0 }
  pruningNews = true
  try {
    const plan = collectAndExpireChannelNews(now)
    if (!plan) return { expired: 0 }
    const filesToDelete = [...plan.filesToDelete]
    const dir = mediaDirectory
    const entries = await fs.promises.readdir(dir).catch(() => [] as string[])
    for (const name of entries) {
      if (gen !== channelLifecycleGen) return { expired: plan.expiredCount }
      if (!plan.knownMediaFiles.has(name) && !one('SELECT 1 FROM media WHERE file=?', name)) {
        filesToDelete.push(path.join(dir, name))
      }
    }
    for (let i = 0; i < filesToDelete.length; i += 32) {
      await Promise.all(filesToDelete.slice(i, i + 32).map((target) => fs.promises.rm(target, { force: true }).catch(() => {})))
    }
    for (const [cid, rels] of plan.channelRelsToDelete) {
      const st = getChannelStorage(cid)
      if (st) await deleteChannelAssetRelPaths(st, rels).catch(() => {})
    }
    return { expired: plan.expiredCount }
  } finally {
    pruningNews = false
  }
}

export function startChannelPruneLoop(): void {
  const gen = ++channelLifecycleGen
  setImmediate(() => {
    if (channelLifecycleGen !== gen) return
    void pruneChannelNewsAsync(Date.now(), gen).catch((error) =>
      console.error('[Channels cleanup]', (error as Error).message),
    )
  })
  if (!timer) {
    timer = setInterval(() => {
      if (channelLifecycleGen !== gen) return
      void pruneChannelNewsAsync(Date.now(), gen).catch((error) =>
        console.error('[Channels cleanup]', (error as Error).message),
      )
    }, 60_000)
    timer.unref()
  }
}

export function stopChannelPruneLoop(): void {
  channelLifecycleGen++
  if (timer) clearInterval(timer)
  timer = undefined
}
