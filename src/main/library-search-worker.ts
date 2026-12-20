import fs from 'node:fs'
import path from 'node:path'
import { type DatabaseSync, type StatementSync } from 'node:sqlite'
import { parentPort } from 'node:worker_threads'
import { assetFileKind } from '../shared/asset-presentation'
import {
  BATCH_COMMIT_SIZE,
  executeLibrarySearchSql,
  LARGE_ROOT_STALE_MS,
  LIBRARY_SKIP_DIRS,
  LIBRARY_TEXT_EXTENSIONS,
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
  type PendingLibraryUpsert,
} from './library/search-schema'
import { tokenizeHybridSearchText } from './message-index'

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

let db: DatabaseSync | null = null
let workerLifecycleGen = 0
let workerClosing = false
let latestQueryGeneration = 0
const cancelledTokens = new Set<number>()
const statements = new Map<string, StatementSync>()
const rootState = new Map<
  string,
  {
    lastSyncAt: number
    fileCount: number
    rootPath: string
    rootMtimeMs: number
    inFlight?: Promise<{ synced: boolean; fileCount: number }>
  }
>()
const inFlightTasks = new Set<Promise<unknown>>()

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

function openDb(): DatabaseSync {
  if (db) return db
  const conn = openLibrarySearchDb()
  db = conn
  return conn
}

function closeDb(): void {
  rootState.clear()
  statements.clear()
  cancelledTokens.clear()
  const conn = db
  db = null
  if (!conn) return
  try {
    conn.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    /* best effort */
  }
  try {
    conn.close()
  } catch {
    /* ignore */
  }
}

function isAborted(runGen: number, cancelToken?: number, expectedConn?: DatabaseSync): boolean {
  if (workerClosing || runGen !== workerLifecycleGen) return true
  if (cancelToken !== undefined && cancelledTokens.has(cancelToken)) return true
  if (expectedConn !== undefined && db !== expectedConn) return true
  return false
}

function flushUpsertBatch(
  conn: DatabaseSync,
  batch: PendingLibraryUpsert[],
  runGen: number,
  cancelToken?: number,
): void {
  if (!batch.length || isAborted(runGen, cancelToken, conn)) return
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

async function performSyncRoot(args: {
  assetId: string
  root: string
  force?: boolean
  maxFiles?: number
  cancelToken?: number
}): Promise<{ synced: boolean; fileCount: number }> {
  const { assetId, root, force = false, maxFiles = MAX_INDEXED_FILES_PER_ROOT, cancelToken } = args
  const runGen = workerLifecycleGen
  if (!assetId || !root || isAborted(runGen, cancelToken)) return { synced: false, fileCount: 0 }

  const mem = rootState.get(assetId)
  if (mem?.inFlight) {
    return mem.inFlight
  }

  let rootStat: fs.Stats | null = null
  try {
    const st = await fs.promises.stat(root)
    if (st.isDirectory()) rootStat = st
  } catch {
    rootStat = null
  }
  if (isAborted(runGen, cancelToken)) return { synced: false, fileCount: 0 }

  const conn = openDb()
  if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: 0 }

  if (!rootStat) {
    conn.exec('BEGIN IMMEDIATE')
    try {
      statement(conn, 'DELETE FROM files WHERE root_id = ?').run(assetId)
      statement(conn, 'DELETE FROM roots WHERE root_id = ?').run(assetId)
      conn.exec('COMMIT')
    } catch (error) {
      try {
        conn.exec('ROLLBACK')
      } catch {}
      throw error
    }
    rootState.set(assetId, { lastSyncAt: Date.now(), fileCount: 0, rootPath: root, rootMtimeMs: 0 })
    return { synced: true, fileCount: 0 }
  }

  const persisted = statement(conn, 'SELECT synced_at, file_count, root_path FROM roots WHERE root_id = ?').get(
    assetId,
  ) as { synced_at: number; file_count: number; root_path: string } | undefined

  const pathChanged = Boolean(persisted && persisted.root_path !== root)
  const lastSyncAt = pathChanged ? 0 : Math.max(mem?.lastSyncAt ?? 0, persisted?.synced_at ?? 0)
  const knownCount = pathChanged ? 0 : (mem?.fileCount ?? persisted?.file_count ?? 0)
  const staleMs = knownCount > 8000 ? LARGE_ROOT_STALE_MS : SMALL_ROOT_STALE_MS
  const rootMtimeChanged = mem ? rootStat.mtimeMs > mem.rootMtimeMs : false
  if (!force && persisted && !pathChanged && !rootMtimeChanged && Date.now() - lastSyncAt < staleMs) {
    return { synced: false, fileCount: knownCount }
  }

  const job = (async (): Promise<{ synced: boolean; fileCount: number }> => {
    const existingRows = statement(conn, 'SELECT rel_path, mtime_ms, bytes FROM files WHERE root_id = ?').all(
      assetId,
    ) as Array<{ rel_path: string; mtime_ms: number; bytes: number }>
    const existing = new Map<string, { mtimeMs: number; bytes: number }>()
    for (const row of existingRows) {
      existing.set(row.rel_path, { mtimeMs: row.mtime_ms, bytes: row.bytes })
    }

    const seen = new Set<string>()
    const batch: PendingLibraryUpsert[] = []
    const stack: Array<{ dir: string; rel: string; hidden: boolean }> = [{ dir: root, rel: '', hidden: false }]
    let visited = 0
    let processed = 0

    while (stack.length && visited < maxFiles) {
      if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
      const current = stack.pop()!
      let entries: fs.Dirent[]
      try {
        entries = await fs.promises.readdir(current.dir, { withFileTypes: true })
      } catch {
        if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
        continue
      }
      if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }

      for (const entry of entries) {
        if (++processed % 120 === 0) {
          await yieldToEventLoop()
          if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
        }
        if (entry.isSymbolicLink() || entry.name === '.DS_Store' || entry.name.startsWith('.agents-transfer-')) {
          continue
        }
        if (LIBRARY_SKIP_DIRS.has(entry.name)) continue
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
            if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
            continue
          }
          if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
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
          if (LIBRARY_TEXT_EXTENSIONS.has(ext) && stat.size > 0 && stat.size <= MAX_CONTENT_BYTES) {
            try {
              const buf = await fs.promises.readFile(fullPath)
              if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
              if (!buf.includes(0)) {
                contentText = buf.toString('utf8').slice(0, MAX_STORED_CONTENT_CHARS)
                contentIndexed = 1
              }
            } catch {
              if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
            }
          }
          if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
          const searchBlob = `${nameLower}\n${relLower}\n${contentText.toLowerCase()}`
          const tokens = tokenizeHybridSearchText(
            `${entry.name} ${relPath} ${contentText.slice(0, MAX_TOKEN_SOURCE_CHARS)}`,
          )
          batch.push({
            rootId: assetId,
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
            if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
            flushUpsertBatch(conn, batch.splice(0, batch.length), runGen, cancelToken)
            await yieldToEventLoop()
            if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
          }
          if (visited >= maxFiles) break
        }
      }
    }

    if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }
    if (batch.length) flushUpsertBatch(conn, batch.splice(0, batch.length), runGen, cancelToken)
    if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }

    const removed: string[] = []
    for (const relPath of existing.keys()) {
      if (!seen.has(relPath)) removed.push(relPath)
    }
    if (isAborted(runGen, cancelToken, conn)) return { synced: false, fileCount: knownCount }

    const syncedAt = Date.now()
    conn.exec('BEGIN IMMEDIATE')
    try {
      if (removed.length) {
        const del = statement(conn, 'DELETE FROM files WHERE root_id = ? AND rel_path = ?')
        for (const relPath of removed) del.run(assetId, relPath)
      }
      statement(
        conn,
        'INSERT INTO roots(root_id, root_path, synced_at, file_count) VALUES(?, ?, ?, ?) ON CONFLICT(root_id) DO UPDATE SET root_path = excluded.root_path, synced_at = excluded.synced_at, file_count = excluded.file_count',
      ).run(assetId, root, syncedAt, seen.size)
      conn.exec('COMMIT')
    } catch (error) {
      try {
        conn.exec('ROLLBACK')
      } catch {}
      throw error
    }

    if (!isAborted(runGen, cancelToken, conn)) {
      rootState.set(assetId, {
        lastSyncAt: syncedAt,
        fileCount: seen.size,
        rootPath: root,
        rootMtimeMs: rootStat.mtimeMs,
      })
    }
    return { synced: true, fileCount: seen.size }
  })().finally(() => {
    const cur = rootState.get(assetId)
    if (cur?.inFlight === job) delete cur.inFlight
  })

  rootState.set(assetId, {
    lastSyncAt,
    fileCount: knownCount,
    rootPath: root,
    rootMtimeMs: rootStat.mtimeMs,
    inFlight: job,
  })
  return job
}

function executeQuery(args: {
  rootIds: string[]
  query: string
  includeFiles: boolean
  includeContent: boolean
  kind?: string
  minBytes?: number
  maxBytes?: number
  updatedAfter?: number
  limit: number
  generation?: number
  cancelToken?: number
  checkRoots?: Array<{ rootId: string; rootPath: string }>
  withMeta?: boolean
}): IndexedLibraryHit[] | { hits: IndexedLibraryHit[]; coldStart: boolean; anyStale: boolean } {
  if (typeof args.generation === 'number' && args.generation > 0) {
    if (args.generation < latestQueryGeneration) {
      return args.withMeta ? { hits: [], coldStart: false, anyStale: false } : []
    }
    latestQueryGeneration = args.generation
  }
  if (workerClosing || (args.cancelToken !== undefined && cancelledTokens.has(args.cancelToken))) {
    return args.withMeta ? { hits: [], coldStart: false, anyStale: false } : []
  }
  if (!args.rootIds?.length) {
    return args.withMeta ? { hits: [], coldStart: false, anyStale: false } : []
  }

  const conn = openDb()
  let coldStart = false
  let anyStale = false
  if (args.checkRoots?.length) {
    const now = Date.now()
    const checkStmt = statement(conn, 'SELECT root_path, synced_at, file_count FROM roots WHERE root_id = ?')
    for (const item of args.checkRoots) {
      const persisted = checkStmt.get(item.rootId) as
        | { root_path: string; synced_at: number; file_count: number }
        | undefined
      if (!persisted || persisted.root_path !== item.rootPath || !persisted.synced_at) {
        coldStart = true
        anyStale = true
        break
      }
      const mem = rootState.get(item.rootId)
      const lastSyncAt = Math.max(mem?.lastSyncAt ?? 0, persisted.synced_at)
      const staleMs = persisted.file_count > 8000 ? LARGE_ROOT_STALE_MS : SMALL_ROOT_STALE_MS
      if (now - lastSyncAt >= staleMs) anyStale = true
    }
    if (coldStart && args.withMeta) {
      return { hits: [], coldStart: true, anyStale: true }
    }
  }

  const hits = executeLibrarySearchSql(conn, statement, args)
  return args.withMeta ? { hits, coldStart, anyStale } : hits
}

function removeRoot(rootId: string): { removed: boolean } {
  if (!rootId || workerClosing) return { removed: false }
  rootState.delete(rootId)
  if (!db && !fs.existsSync(librarySearchIndexPath())) return { removed: false }
  const conn = openDb()
  conn.exec('BEGIN IMMEDIATE')
  try {
    statement(conn, 'DELETE FROM files WHERE root_id = ?').run(rootId)
    statement(conn, 'DELETE FROM roots WHERE root_id = ?').run(rootId)
    conn.exec('COMMIT')
  } catch (error) {
    try {
      conn.exec('ROLLBACK')
    } catch {}
    throw error
  }
  return { removed: true }
}

parentPort!.on(
  'message',
  ({ id, operation, args = {} }: { id: number; operation: string; args?: Record<string, any> }) => {
    if (operation === 'cancel') {
      if (typeof args.cancelToken === 'number') {
        cancelledTokens.add(args.cancelToken)
        if (cancelledTokens.size > 512) {
          const oldest = cancelledTokens.values().next().value
          if (oldest !== undefined) cancelledTokens.delete(oldest)
        }
      }
      if (typeof args.generation === 'number' && args.generation > latestQueryGeneration) {
        latestQueryGeneration = args.generation
      }
      if (id !== undefined) parentPort!.postMessage({ id, result: { cancelled: true } })
      return
    }

    if (operation === 'invalidate') {
      for (const entry of rootState.values()) {
        entry.lastSyncAt = 0
        entry.rootMtimeMs = 0
      }
      if (db) {
        try {
          statement(db, 'UPDATE roots SET synced_at = 1 WHERE synced_at > 1').run()
        } catch {
          /* ignore */
        }
      }
      if (id !== undefined) parentPort!.postMessage({ id, result: { invalidated: true } })
      return
    }

    if (operation === 'close') {
      workerClosing = true
      workerLifecycleGen += 1
      void (async () => {
        try {
          if (inFlightTasks.size > 0) {
            await Promise.allSettled([...inFlightTasks])
          }
          closeDb()
          parentPort!.postMessage({ id, result: { closed: true } })
        } catch (error) {
          parentPort!.postMessage({ id, error: (error as Error).message })
        } finally {
          try {
            parentPort!.close()
          } catch {}
        }
      })()
      return
    }

    if (workerClosing) {
      parentPort!.postMessage({ id, error: 'Library search worker is closing' })
      return
    }

    if (operation === 'syncRoot') {
      const task = performSyncRoot({
        assetId: String(args.assetId ?? args.rootId ?? ''),
        root: String(args.root ?? args.rootPath ?? ''),
        force: args.force === true,
        maxFiles: typeof args.maxFiles === 'number' ? args.maxFiles : MAX_INDEXED_FILES_PER_ROOT,
        cancelToken: typeof args.cancelToken === 'number' ? args.cancelToken : undefined,
      })
      inFlightTasks.add(task)
      void task
        .then((result) => {
          parentPort!.postMessage({ id, result })
        })
        .catch((error) => {
          parentPort!.postMessage({ id, error: (error as Error).message })
        })
        .finally(() => {
          inFlightTasks.delete(task)
        })
      return
    }

    try {
      let result: unknown
      switch (operation) {
        case 'query':
          result = executeQuery(args as Parameters<typeof executeQuery>[0])
          break
        case 'removeRoot':
          result = removeRoot(String(args.rootId ?? args.assetId ?? ''))
          break
        default:
          throw Error(`Unknown library search worker operation: ${operation}`)
      }
      parentPort!.postMessage({ id, result })
    } catch (error) {
      parentPort!.postMessage({ id, error: (error as Error).message })
    }
  },
)
