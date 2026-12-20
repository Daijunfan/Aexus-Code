import fs from 'node:fs'
import path from 'node:path'
import { type DatabaseSync, type StatementSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { assetFileKind } from '../../shared/asset-presentation'
import { tokenizeHybridSearchText } from '../message-index'
import { applicationRoot } from '../resources'
import {
  LOCAL_SCAN_CONCURRENCY,
  mapWithConcurrency,
  SKIP_DIRS,
  TEXT_EXTENSIONS,
  yieldToEventLoop,
  type DomainRootDescriptor,
} from './scan'
import {
  BATCH_COMMIT_SIZE,
  executeLibrarySearchSql,
  LARGE_ROOT_STALE_MS,
  librarySearchIndexPath,
  MAX_CACHED_STATEMENTS,
  MAX_CONTENT_BYTES,
  MAX_INDEXED_FILES_PER_ROOT,
  MAX_STORED_CONTENT_CHARS,
  MAX_TOKEN_SOURCE_CHARS,
  openLibrarySearchDb,
  SMALL_ROOT_STALE_MS,
  UPSERT_LIBRARY_FILE_SQL,
  type IndexedLibraryHit,
  type IndexedLibraryQueryArgs,
  type PendingLibraryUpsert,
} from './search-schema'

export {
  LARGE_ROOT_STALE_MS,
  librarySearchIndexPath,
  SMALL_ROOT_STALE_MS,
  type IndexedLibraryHit,
  type IndexedLibraryQueryArgs,
}

const WORKER_DRAIN_TIMEOUT_MS = 5_000
const WORKER_CLOSE_ACK_TIMEOUT_MS = 3_000

let db: DatabaseSync | null = null
const statements = new Map<string, StatementSync>()
let lifecycleGen = 0
let closing = false
let closePromise: Promise<void> | null = null
const rootSyncState = new Map<string, { lastSyncAt: number; fileCount: number; inFlight?: Promise<void> }>()

// Worker client state
let worker: Worker | null = null
let terminatingWorker: Worker | null = null
let workerSeq = 0
let cancelSeq = 0
const workerPending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
const workerActive = new Set<Promise<unknown>>()

function statement(conn: DatabaseSync, sql: string): StatementSync {
  let stmt = statements.get(sql)
  if (!stmt) {
    stmt = conn.prepare(sql)
    if (statements.size >= MAX_CACHED_STATEMENTS) {
      const oldest = statements.keys().next().value
      if (oldest !== undefined) statements.delete(oldest)
    }
    statements.set(sql, stmt)
  }
  return stmt
}

export function getLibrarySearchStatementCacheSize(): number {
  return statements.size
}

function isSyncAborted(runGen: number, expectedConn?: DatabaseSync): boolean {
  if (closing || runGen !== lifecycleGen) return true
  if (expectedConn !== undefined && db !== expectedConn) return true
  return false
}

function finalizeCloseDb(checkpoint = true): void {
  rootSyncState.clear()
  statements.clear()
  const conn = db
  db = null
  if (!conn) return
  if (checkpoint) {
    try {
      conn.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      /* best effort on shutdown */
    }
  }
  try {
    conn.close()
  } catch {
    /* ignore */
  }
}

function openDb(): DatabaseSync {
  if (db) return db
  const conn = openLibrarySearchDb()
  db = conn
  return conn
}

function resolveWorkerEntryPath(): string {
  const sibling = path.join(__dirname, 'library-search-worker.js')
  if (fs.existsSync(sibling)) return sibling
  return path.join(applicationRoot(), 'out/main/library-search-worker.js')
}

function ensureWorker(): Worker {
  if (worker) return worker
  const next = new Worker(resolveWorkerEntryPath())
  worker = next
  const failAll = (error: Error) => {
    if (worker !== next) return
    worker = null
    for (const req of workerPending.values()) req.reject(error)
    workerPending.clear()
  }
  next.on('error', failAll)
  next.on('exit', (code) => {
    if (worker !== next) return
    worker = null
    if (!workerPending.size) return
    const err =
      terminatingWorker === next
        ? Error('Library search worker closed')
        : Error(`Library search worker stopped (${code})`)
    for (const req of workerPending.values()) req.reject(err)
    workerPending.clear()
  })
  next.on('message', ({ id, result, error }) => {
    const req = workerPending.get(id)
    if (!req) return
    workerPending.delete(id)
    if (!workerPending.size) next.unref()
    if (error) req.reject(Error(error))
    else req.resolve(result)
  })
  next.unref()
  return next
}

function trackWorkerPromise<T>(promise: Promise<T>): Promise<T> {
  workerActive.add(promise)
  void promise.finally(() => workerActive.delete(promise)).catch(() => {})
  return promise
}

function workerCall<T = unknown>(
  operation: string,
  args: Record<string, unknown> = {},
  expectedGen = lifecycleGen,
  options?: { signal?: AbortSignal; cancelToken?: number; generation?: number },
): Promise<T> {
  if (operation !== 'close' && (closing || expectedGen !== lifecycleGen)) {
    return Promise.reject(Error('Library search index is closing'))
  }
  if (options?.signal?.aborted) {
    return Promise.reject(options.signal.reason ?? Error('Aborted'))
  }
  const target = ensureWorker()
  const id = ++workerSeq
  target.ref()
  const rawPromise = new Promise<T>((resolve, reject) => {
    workerPending.set(id, { resolve, reject })
    try {
      target.postMessage({ id, operation, args })
    } catch (error) {
      workerPending.delete(id)
      if (!workerPending.size) target.unref()
      reject(error as Error)
    }
  })
  if (operation !== 'close') trackWorkerPromise(rawPromise)

  const signal = options?.signal
  if (!signal) return rawPromise

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (worker === target) {
        try {
          target.postMessage({
            id: ++workerSeq,
            operation: 'cancel',
            args: {
              ...(options?.cancelToken !== undefined ? { cancelToken: options.cancelToken } : {}),
              ...(options?.generation !== undefined ? { generation: options.generation } : {}),
            },
          })
        } catch {
          /* ignore post errors on teardown */
        }
      }
      reject(signal.reason ?? Error('Aborted'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    rawPromise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export function invalidateLibrarySearchIndex(): void {
  for (const entry of rootSyncState.values()) {
    entry.lastSyncAt = 0
  }
  if (db) {
    try {
      statement(db, 'UPDATE roots SET synced_at = 1 WHERE synced_at > 1').run()
    } catch {
      /* ignore */
    }
  }
  if (worker && !closing) {
    void workerCall('invalidate').catch(() => {})
  }
}

async function closeWorkerCleanly(): Promise<void> {
  const deadline = Date.now() + WORKER_DRAIN_TIMEOUT_MS
  while (workerActive.size > 0) {
    const waitMs = deadline - Date.now()
    if (waitMs <= 0) break
    const batch = [...workerActive]
    let drainTimer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled(batch),
      new Promise<void>((resolve) => {
        drainTimer = setTimeout(resolve, waitMs)
        drainTimer.unref?.()
      }),
    ]).finally(() => {
      if (drainTimer) clearTimeout(drainTimer)
    })
    if (Date.now() >= deadline) break
  }
  if (!worker) return
  const target = worker
  let ackTimer: NodeJS.Timeout | undefined
  await Promise.race([
    workerCall('close').catch(() => {}),
    new Promise<void>((resolve) => {
      ackTimer = setTimeout(resolve, WORKER_CLOSE_ACK_TIMEOUT_MS)
      ackTimer.unref?.()
    }),
  ]).finally(() => {
    if (ackTimer) clearTimeout(ackTimer)
  })
  terminatingWorker = target
  try {
    await target.terminate()
  } finally {
    if (terminatingWorker === target) terminatingWorker = null
  }
  if (worker === target) {
    worker = null
    for (const req of workerPending.values()) req.reject(Error('Library search worker closed'))
    workerPending.clear()
  }
}

export async function closeLibrarySearchIndex(): Promise<void> {
  lifecycleGen += 1
  closing = true
  if (closePromise) {
    await closePromise
    return
  }
  const initialPending: Promise<void>[] = []
  for (const state of rootSyncState.values()) {
    if (state.inFlight) initialPending.push(state.inFlight)
  }
  if (initialPending.length === 0 && !worker && workerActive.size === 0) {
    try {
      finalizeCloseDb(true)
    } finally {
      closing = false
    }
    return
  }
  const drain = (async () => {
    try {
      while (true) {
        const pending: Promise<void>[] = []
        for (const state of rootSyncState.values()) {
          if (state.inFlight) pending.push(state.inFlight)
        }
        if (pending.length === 0) break
        await Promise.allSettled(pending)
      }
      if (worker || workerActive.size > 0) {
        // Close main-thread reader connection first so the worker owns the final WAL checkpoint & SHM unlink.
        finalizeCloseDb(false)
        await closeWorkerCleanly()
      } else {
        finalizeCloseDb(true)
      }
    } finally {
      closePromise = null
      closing = false
    }
  })()
  closePromise = drain
  await drain
}

function flushUpsertBatch(conn: DatabaseSync, batch: PendingLibraryUpsert[], runGen: number): void {
  if (!batch.length || isSyncAborted(runGen, conn)) return
  const stmt = statement(conn, UPSERT_LIBRARY_FILE_SQL)
  conn.exec('BEGIN IMMEDIATE')
  try {
    for (const row of batch) {
      stmt.run(
        row.rootId,
        row.relPath,
        row.name,
        row.nameLower,
        row.relLower,
        row.kind,
        row.bytes,
        row.mtimeMs,
        row.contentIndexed,
        row.contentText,
        row.searchBlob,
        row.tokens,
      )
    }
    conn.exec('COMMIT')
  } catch (error) {
    try {
      conn.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

async function performRootSync(
  desc: DomainRootDescriptor,
  maxFiles = MAX_INDEXED_FILES_PER_ROOT,
  runGen = lifecycleGen,
): Promise<void> {
  if (!desc.root || desc.remote || isSyncAborted(runGen)) return
  let rootExists = false
  try {
    rootExists = (await fs.promises.stat(desc.root)).isDirectory()
  } catch {
    rootExists = false
  }
  if (isSyncAborted(runGen)) return
  const conn = openDb()
  if (isSyncAborted(runGen, conn)) return
  if (!rootExists) {
    conn.exec('BEGIN IMMEDIATE')
    try {
      statement(conn, 'DELETE FROM files WHERE root_id = ?').run(desc.assetId)
      statement(conn, 'DELETE FROM roots WHERE root_id = ?').run(desc.assetId)
      conn.exec('COMMIT')
    } catch (error) {
      try {
        conn.exec('ROLLBACK')
      } catch {}
      throw error
    }
    if (!isSyncAborted(runGen, conn)) {
      rootSyncState.set(desc.assetId, { lastSyncAt: Date.now(), fileCount: 0 })
    }
    return
  }

  const existingRows = statement(conn, 'SELECT rel_path, mtime_ms, bytes FROM files WHERE root_id = ?').all(
    desc.assetId,
  ) as Array<{ rel_path: string; mtime_ms: number; bytes: number }>
  const existing = new Map<string, { mtimeMs: number; bytes: number }>()
  for (const row of existingRows) existing.set(row.rel_path, { mtimeMs: row.mtime_ms, bytes: row.bytes })

  const seen = new Set<string>()
  const batch: PendingLibraryUpsert[] = []
  const stack: Array<{ dir: string; rel: string; hidden: boolean }> = [{ dir: desc.root, rel: '', hidden: false }]
  let visited = 0
  let processed = 0

  while (stack.length && visited < maxFiles) {
    if (isSyncAborted(runGen, conn)) return
    const current = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true })
    } catch {
      if (isSyncAborted(runGen, conn)) return
      continue
    }
    if (isSyncAborted(runGen, conn)) return
    for (const entry of entries) {
      if (++processed % 120 === 0) {
        await yieldToEventLoop()
        if (isSyncAborted(runGen, conn)) return
      }
      if (entry.isSymbolicLink() || entry.name === '.DS_Store' || entry.name.startsWith('.agents-transfer-')) continue
      if (SKIP_DIRS.has(entry.name)) continue
      const hidden = current.hidden || entry.name.startsWith('.')
      if (hidden) continue
      const fullPath = path.join(current.dir, entry.name)
      const relPath = current.rel ? `${current.rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        stack.push({ dir: fullPath, rel: relPath, hidden })
      } else if (entry.isFile()) {
        visited++
        let stat: fs.Stats
        try {
          stat = await fs.promises.lstat(fullPath)
        } catch {
          if (isSyncAborted(runGen, conn)) return
          continue
        }
        if (isSyncAborted(runGen, conn)) return
        seen.add(relPath)
        const prior = existing.get(relPath)
        if (prior && prior.mtimeMs === stat.mtimeMs && prior.bytes === stat.size) {
          if (visited >= maxFiles) break
          continue
        }
        const nameLower = entry.name.toLowerCase()
        const relLower = relPath.toLowerCase()
        const ext = entry.name.split('.').at(-1)?.toLowerCase() ?? ''
        let contentText = ''
        let contentIndexed = 0
        if (TEXT_EXTENSIONS.has(ext) && stat.size > 0 && stat.size <= MAX_CONTENT_BYTES) {
          try {
            const buf = await fs.promises.readFile(fullPath)
            if (isSyncAborted(runGen, conn)) return
            if (!buf.includes(0)) {
              contentText = buf.toString('utf8').slice(0, MAX_STORED_CONTENT_CHARS)
              contentIndexed = 1
            }
          } catch {
            if (isSyncAborted(runGen, conn)) return
            /* skip unreadable file */
          }
        }
        if (isSyncAborted(runGen, conn)) return
        const searchBlob = `${nameLower}\n${relLower}\n${contentText.toLowerCase()}`
        const tokens = tokenizeHybridSearchText(
          `${entry.name} ${relPath} ${contentText.slice(0, MAX_TOKEN_SOURCE_CHARS)}`,
        )
        batch.push({
          rootId: desc.assetId,
          relPath,
          name: entry.name,
          nameLower,
          relLower,
          kind: assetFileKind(entry.name),
          bytes: stat.size,
          mtimeMs: stat.mtimeMs,
          contentIndexed,
          contentText,
          searchBlob,
          tokens,
        })
        if (batch.length >= BATCH_COMMIT_SIZE) {
          if (isSyncAborted(runGen, conn)) return
          flushUpsertBatch(conn, batch.splice(0, batch.length), runGen)
          await yieldToEventLoop()
          if (isSyncAborted(runGen, conn)) return
        }
        if (visited >= maxFiles) break
      }
    }
  }

  if (isSyncAborted(runGen, conn)) return
  if (batch.length) flushUpsertBatch(conn, batch.splice(0, batch.length), runGen)
  if (isSyncAborted(runGen, conn)) return

  const removed: string[] = []
  for (const relPath of existing.keys()) {
    if (!seen.has(relPath)) removed.push(relPath)
  }
  if (isSyncAborted(runGen, conn)) return
  conn.exec('BEGIN IMMEDIATE')
  try {
    if (removed.length) {
      const del = statement(conn, 'DELETE FROM files WHERE root_id = ? AND rel_path = ?')
      for (const relPath of removed) del.run(desc.assetId, relPath)
    }
    statement(
      conn,
      'INSERT INTO roots(root_id, root_path, synced_at, file_count) VALUES(?, ?, ?, ?) ON CONFLICT(root_id) DO UPDATE SET root_path = excluded.root_path, synced_at = excluded.synced_at, file_count = excluded.file_count',
    ).run(desc.assetId, desc.root, Date.now(), seen.size)
    conn.exec('COMMIT')
  } catch (error) {
    try {
      conn.exec('ROLLBACK')
    } catch {}
    throw error
  }
  if (!isSyncAborted(runGen, conn)) {
    rootSyncState.set(desc.assetId, { lastSyncAt: Date.now(), fileCount: seen.size })
  }
}

/** Fast synchronous check whether any local root has never been indexed (or moved) yet. */
export function hasUnsyncedLocalRoots(descriptors: DomainRootDescriptor[]): boolean {
  if (closing) return false
  const localDescriptors = descriptors.filter((d) => !d.remote && Boolean(d.root))
  if (!localDescriptors.length) return false
  const conn = openDb()
  const checkStmt = statement(conn, 'SELECT root_path, synced_at FROM roots WHERE root_id = ?')
  for (const desc of localDescriptors) {
    const mem = rootSyncState.get(desc.assetId)
    if (mem && !mem.inFlight && mem.lastSyncAt > 0) continue
    const persisted = checkStmt.get(desc.assetId) as { root_path: string; synced_at: number } | undefined
    if (!persisted || persisted.root_path !== desc.root || !persisted.synced_at) {
      return true
    }
  }
  return false
}

/** In-process incremental root sync (retains direct fs.promises compatibility for deterministic unit tests). */
export async function syncLocalRoots(descriptors: DomainRootDescriptor[]): Promise<{ indexing: boolean }> {
  if (closing) return { indexing: false }
  const localDescriptors = descriptors.filter((d) => !d.remote && Boolean(d.root))
  if (!localDescriptors.length) return { indexing: false }
  const runGen = lifecycleGen
  const conn = openDb()
  if (isSyncAborted(runGen, conn)) return { indexing: false }
  const now = Date.now()
  let backgroundIndexing = false
  const checkStmt = statement(conn, 'SELECT synced_at, file_count, root_path FROM roots WHERE root_id = ?')
  const foregroundJobs: Promise<void>[] = []

  for (const desc of localDescriptors) {
    if (isSyncAborted(runGen, conn)) return { indexing: false }
    const mem = rootSyncState.get(desc.assetId)
    if (mem?.inFlight) {
      if (mem.fileCount === 0) {
        foregroundJobs.push(mem.inFlight)
      } else {
        backgroundIndexing = true
      }
      continue
    }
    const persisted = checkStmt.get(desc.assetId) as
      | { synced_at: number; file_count: number; root_path: string }
      | undefined
    const pathChanged = persisted && persisted.root_path !== desc.root
    const lastSyncAt = pathChanged ? 0 : Math.max(mem?.lastSyncAt ?? 0, persisted?.synced_at ?? 0)
    const fileCount = pathChanged ? 0 : (mem?.fileCount ?? persisted?.file_count ?? 0)
    const staleMs = fileCount > 8000 ? LARGE_ROOT_STALE_MS : SMALL_ROOT_STALE_MS
    if (persisted && !pathChanged && now - lastSyncAt < staleMs) continue

    if (isSyncAborted(runGen, conn)) return { indexing: false }
    const job = performRootSync(desc, MAX_INDEXED_FILES_PER_ROOT, runGen).finally(() => {
      const cur = rootSyncState.get(desc.assetId)
      if (cur?.inFlight === job) delete cur.inFlight
    })
    rootSyncState.set(desc.assetId, { lastSyncAt, fileCount, inFlight: job })
    if (!persisted || pathChanged || fileCount <= 8000) {
      foregroundJobs.push(job)
    } else {
      backgroundIndexing = true
      void job.catch(() => {})
    }
  }

  if (foregroundJobs.length) {
    await Promise.all(foregroundJobs)
    if (isSyncAborted(runGen, conn)) return { indexing: false }
  }
  return { indexing: backgroundIndexing }
}

/** Worker-backed non-blocking root sync with bounded concurrency and cancellation support. */
export async function syncLocalRootsAsync(
  descriptors: DomainRootDescriptor[],
  options: { signal?: AbortSignal; force?: boolean; isCancelled?: () => boolean } = {},
): Promise<{ indexing: boolean; syncedCount: number }> {
  if (closing || options.signal?.aborted || options.isCancelled?.()) {
    return { indexing: false, syncedCount: 0 }
  }
  const localDescriptors = descriptors.filter((d) => !d.remote && Boolean(d.root))
  if (!localDescriptors.length) return { indexing: false, syncedCount: 0 }

  const runGen = lifecycleGen
  const cancelToken = ++cancelSeq
  let syncedCount = 0

  await mapWithConcurrency(
    localDescriptors,
    LOCAL_SCAN_CONCURRENCY,
    async (desc) => {
      if (closing || runGen !== lifecycleGen || options.signal?.aborted || options.isCancelled?.()) return
      try {
        const res = await workerCall<{ synced: boolean; fileCount: number }>(
          'syncRoot',
          {
            assetId: desc.assetId,
            root: desc.root,
            force: options.force === true,
            cancelToken,
          },
          runGen,
          { signal: options.signal, cancelToken },
        )
        if (res?.synced) syncedCount++
      } catch (error) {
        if (options.signal?.aborted || closing || runGen !== lifecycleGen) return
        throw error
      }
    },
    () => closing || runGen !== lifecycleGen || Boolean(options.signal?.aborted) || Boolean(options.isCancelled?.()),
  )

  return { indexing: false, syncedCount }
}

/** Worker-backed non-blocking FTS5 + instr query with generation cancellation. */
export async function queryIndexedLocalRootsAsync(
  args: IndexedLibraryQueryArgs,
  options: { signal?: AbortSignal; generation?: number } = {},
): Promise<IndexedLibraryHit[]> {
  if (!args.rootIds.length || closing || options.signal?.aborted) return []
  const runGen = lifecycleGen
  const cancelToken = ++cancelSeq
  try {
    return await workerCall<IndexedLibraryHit[]>(
      'query',
      {
        ...args,
        ...(options.generation !== undefined ? { generation: options.generation } : {}),
        cancelToken,
      },
      runGen,
      { signal: options.signal, cancelToken, generation: options.generation },
    )
  } catch (error) {
    if (options.signal?.aborted || closing || runGen !== lifecycleGen) return []
    throw error
  }
}

/** Worker-backed query returning coldStart & staleness metadata in a single worker round-trip. */
export async function queryIndexedLocalRootsWithMetaAsync(
  args: IndexedLibraryQueryArgs,
  checkRoots: Array<{ rootId: string; rootPath: string }>,
  options: { signal?: AbortSignal; generation?: number } = {},
): Promise<{ hits: IndexedLibraryHit[]; coldStart: boolean; anyStale: boolean }> {
  if (!args.rootIds.length || closing || options.signal?.aborted) {
    return { hits: [], coldStart: false, anyStale: false }
  }
  const runGen = lifecycleGen
  const cancelToken = ++cancelSeq
  try {
    return await workerCall<{ hits: IndexedLibraryHit[]; coldStart: boolean; anyStale: boolean }>(
      'query',
      {
        ...args,
        checkRoots,
        withMeta: true,
        ...(options.generation !== undefined ? { generation: options.generation } : {}),
        cancelToken,
      },
      runGen,
      { signal: options.signal, cancelToken, generation: options.generation },
    )
  } catch (error) {
    if (options.signal?.aborted || closing || runGen !== lifecycleGen) {
      return { hits: [], coldStart: false, anyStale: false }
    }
    throw error
  }
}

export async function removeIndexedLibraryRootAsync(rootId: string): Promise<void> {
  if (!rootId || closing) return
  rootSyncState.delete(rootId)
  if (!worker && !fs.existsSync(librarySearchIndexPath())) return
  const runGen = lifecycleGen
  await workerCall('removeRoot', { rootId }, runGen).catch(() => {})
}

/** Fast synchronous read-only WAL query (with cached prepared statements). */
export function queryIndexedLocalRoots(args: IndexedLibraryQueryArgs): IndexedLibraryHit[] {
  if (!args.rootIds.length || closing) return []
  const conn = openDb()
  return executeLibrarySearchSql(conn, statement, args)
}
