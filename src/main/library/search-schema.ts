import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { APP_HOME } from '../../shared/core-paths'
import { buildHybridQueryTerms } from '../message-index'

export const LIBRARY_SEARCH_SCHEMA_VERSION = 1
export const MAX_INDEXED_FILES_PER_ROOT = 50_000
export const MAX_CONTENT_BYTES = 512 * 1024
export const MAX_STORED_CONTENT_CHARS = 131_072
export const MAX_TOKEN_SOURCE_CHARS = 65_536
export const BATCH_COMMIT_SIZE = 120
export const MAX_CACHED_STATEMENTS = 128
export const SMALL_ROOT_STALE_MS = 10_000
export const LARGE_ROOT_STALE_MS = 15_000

export const LIBRARY_TEXT_EXTENSIONS = new Set([
  'md',
  'markdown',
  'txt',
  'json',
  'yaml',
  'yml',
  'toml',
  'csv',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rs',
  'go',
  'java',
  'c',
  'cpp',
  'h',
  'css',
  'html',
  'htm',
  'sql',
  'sh',
  'log',
  'tex',
  'xml',
])

export const LIBRARY_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.aexus-bot',
  '.aexus-channel',
  '.margin-reader',
  '.mininotion',
  'dist',
  'build',
  'out',
  'release',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.next',
  '.cache',
  'Pods',
  'backups',
])

export type IndexedLibraryHit = {
  rootId: string
  relPath: string
  name: string
  kind: string
  bytes: number
  modifiedAt: number
  snippet?: string
  line?: number
  matchedName: boolean
  matchedContent: boolean
  score: number
}

export type IndexedLibraryQueryArgs = {
  rootIds: string[]
  query: string
  includeFiles: boolean
  includeContent: boolean
  kind?: string
  minBytes?: number
  maxBytes?: number
  updatedAfter?: number
  limit: number
}

export type PendingLibraryUpsert = {
  rootId: string
  relPath: string
  name: string
  nameLower: string
  relLower: string
  kind: string
  bytes: number
  mtimeMs: number
  contentIndexed: number
  contentText: string
  searchBlob: string
  tokens: string
}

export const UPSERT_LIBRARY_FILE_SQL = `
  INSERT INTO files(root_id, rel_path, name, name_lower, rel_lower, kind, bytes, mtime_ms, content_indexed, content_text, search_blob, tokens)
  VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(root_id, rel_path) DO UPDATE SET
    name = excluded.name,
    name_lower = excluded.name_lower,
    rel_lower = excluded.rel_lower,
    kind = excluded.kind,
    bytes = excluded.bytes,
    mtime_ms = excluded.mtime_ms,
    content_indexed = excluded.content_indexed,
    content_text = excluded.content_text,
    search_blob = excluded.search_blob,
    tokens = excluded.tokens
`

const LIBRARY_SEARCH_DDL = `
  DROP TRIGGER IF EXISTS lib_files_ai;
  DROP TRIGGER IF EXISTS lib_files_ad;
  DROP TRIGGER IF EXISTS lib_files_au;
  DROP TABLE IF EXISTS lib_tok;
  DROP TABLE IF EXISTS lib_tri;
  DROP TABLE IF EXISTS files;
  DROP TABLE IF EXISTS roots;
  CREATE TABLE roots (
    root_id TEXT PRIMARY KEY,
    root_path TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    file_count INTEGER NOT NULL
  );
  CREATE TABLE files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    root_id TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    name TEXT NOT NULL,
    name_lower TEXT NOT NULL,
    rel_lower TEXT NOT NULL,
    kind TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    content_indexed INTEGER NOT NULL DEFAULT 0,
    content_text TEXT NOT NULL DEFAULT '',
    search_blob TEXT NOT NULL DEFAULT '',
    tokens TEXT NOT NULL DEFAULT '',
    UNIQUE(root_id, rel_path)
  );
  CREATE INDEX idx_lib_files_root ON files(root_id);
  CREATE INDEX idx_lib_files_mtime ON files(root_id, mtime_ms DESC);
  CREATE VIRTUAL TABLE lib_tok USING fts5(
    tokens,
    content='files',
    content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE VIRTUAL TABLE lib_tri USING fts5(
    search_blob,
    content='files',
    content_rowid='id',
    tokenize='trigram case_sensitive 0'
  );
  CREATE TRIGGER lib_files_ai AFTER INSERT ON files BEGIN
    INSERT INTO lib_tok(rowid, tokens) VALUES (new.id, new.tokens);
    INSERT INTO lib_tri(rowid, search_blob) VALUES (new.id, new.search_blob);
  END;
  CREATE TRIGGER lib_files_ad AFTER DELETE ON files BEGIN
    INSERT INTO lib_tok(lib_tok, rowid, tokens) VALUES ('delete', old.id, old.tokens);
    INSERT INTO lib_tri(lib_tri, rowid, search_blob) VALUES ('delete', old.id, old.search_blob);
  END;
  CREATE TRIGGER lib_files_au AFTER UPDATE ON files BEGIN
    INSERT INTO lib_tok(lib_tok, rowid, tokens) VALUES ('delete', old.id, old.tokens);
    INSERT INTO lib_tri(lib_tri, rowid, search_blob) VALUES ('delete', old.id, old.search_blob);
    INSERT INTO lib_tok(rowid, tokens) VALUES (new.id, new.tokens);
    INSERT INTO lib_tri(rowid, search_blob) VALUES (new.id, new.search_blob);
  END;
  PRAGMA user_version = ${LIBRARY_SEARCH_SCHEMA_VERSION};
`

export function librarySearchIndexPath(): string {
  return path.join(APP_HOME, 'cache', 'library-search-index.sqlite')
}

export function assertNotLibrarySearchSymlink(target: string): void {
  try {
    if (fs.lstatSync(target).isSymbolicLink()) {
      throw Error('Refusing a library search index symlink')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function buildLibrarySnippet(text: string, needleLower: string): { snippet: string; line: number } | null {
  const idx = text.toLowerCase().indexOf(needleLower)
  if (idx < 0) return null
  const before = text.slice(0, idx)
  const line = before.split('\n').length
  const start = Math.max(0, idx - 60)
  const end = Math.min(text.length, idx + needleLower.length + 100)
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return {
    snippet: (start > 0 ? '…' : '') + raw + (end < text.length ? '…' : ''),
    line,
  }
}

function isSqliteBusyError(error: unknown): boolean {
  const code = (error as { errcode?: number } | undefined)?.errcode
  const message = error instanceof Error ? error.message : String(error)
  return (
    code === 5 ||
    code === 6 ||
    code === 15 ||
    /database is locked|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_PROTOCOL/i.test(message)
  )
}

function sleepBusyBackoffSync(attempt: number): void {
  const waitMs = Math.min(100, 5 * (attempt + 1) + Math.floor(Math.random() * 10))
  const buf = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(buf), 0, 0, waitMs)
}

/**
 * Atomically checks `PRAGMA user_version` and (re)creates the library FTS5 schema
 * inside an explicit `BEGIN IMMEDIATE ... COMMIT` transaction so concurrent
 * main-thread / worker cold-starts never race or observe partial DDL.
 */
export function ensureLibrarySearchSchema(conn: DatabaseSync): void {
  try {
    conn.exec('PRAGMA busy_timeout = 5000;')
  } catch {
    /* ignore if caller already opened an explicit transaction */
  }
  for (let attempt = 0; ; attempt++) {
    let inTx = false
    try {
      conn.exec('BEGIN IMMEDIATE')
      inTx = true
      const version = Number(
        (conn.prepare('PRAGMA user_version').get() as { user_version: number } | undefined)?.user_version ?? 0,
      )
      const hasCoreTables =
        version === LIBRARY_SEARCH_SCHEMA_VERSION &&
        Boolean(conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files' LIMIT 1").get()) &&
        Boolean(conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'roots' LIMIT 1").get())
      if (!hasCoreTables) {
        conn.exec(LIBRARY_SEARCH_DDL)
      }
      conn.exec('COMMIT')
      inTx = false
      return
    } catch (error) {
      if (inTx) {
        try {
          conn.exec('ROLLBACK')
        } catch {
          /* ignore rollback failure */
        }
      }
      if (attempt < 10 && isSqliteBusyError(error)) {
        sleepBusyBackoffSync(attempt)
        continue
      }
      throw error
    }
  }
}

export function openLibrarySearchDb(filePath = librarySearchIndexPath()): DatabaseSync {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const target of [dir, filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    assertNotLibrarySearchSymlink(target)
  }
  const conn = new DatabaseSync(filePath)
  try {
    fs.chmodSync(filePath, 0o600)
  } catch {
    /* best effort */
  }
  conn.exec('PRAGMA busy_timeout = 5000;')
  for (let attempt = 0; ; attempt++) {
    try {
      conn.exec(
        'PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=5000; PRAGMA wal_autocheckpoint=1000;',
      )
      break
    } catch (error) {
      if (attempt < 10 && isSqliteBusyError(error)) {
        sleepBusyBackoffSync(attempt)
        continue
      }
      try {
        conn.close()
      } catch {}
      throw error
    }
  }
  try {
    ensureLibrarySearchSchema(conn)
  } catch (error) {
    try {
      conn.close()
    } catch {}
    throw error
  }
  return conn
}

const ftsQuote = (term: string) => '"' + term.replace(/"/g, '""') + '"'
const CJK_QUERY_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/

export function executeLibrarySearchSql(
  conn: DatabaseSync,
  getStatement: (conn: DatabaseSync, sql: string) => StatementSync,
  args: IndexedLibraryQueryArgs,
): IndexedLibraryHit[] {
  const needle = String(args.query ?? '').trim().toLowerCase()
  const placeholders = args.rootIds.map(() => '?').join(',')
  const where: string[] = [`f.root_id IN (${placeholders})`]
  const params: Array<string | number> = [...args.rootIds]
  if (args.kind && args.kind !== 'all') {
    where.push('f.kind = ?')
    params.push(args.kind)
  }
  if (args.minBytes !== undefined) {
    where.push('f.bytes >= ?')
    params.push(args.minBytes)
  }
  if (args.maxBytes !== undefined) {
    where.push('f.bytes <= ?')
    params.push(args.maxBytes)
  }
  if (args.updatedAfter !== undefined) {
    where.push('f.mtime_ms >= ?')
    params.push(args.updatedAfter)
  }

  const candidateLimit = Math.max((args.limit || 24) * 4, 240)
  type Row = {
    root_id: string
    rel_path: string
    name: string
    name_lower: string
    rel_lower: string
    kind: string
    bytes: number
    mtime_ms: number
    content_indexed: number
    content_text: string
  }
  let rows: Row[]

  if (!needle) {
    if (!args.includeFiles) return []
    rows = getStatement(
      conn,
      `SELECT f.root_id, f.rel_path, f.name, f.name_lower, f.rel_lower, f.kind, f.bytes, f.mtime_ms, f.content_indexed, '' AS content_text
       FROM files f
       WHERE ${where.join(' AND ')}
       ORDER BY f.mtime_ms DESC
       LIMIT ?`,
    ).all(...params, candidateLimit) as Row[]
  } else {
    const terms = buildHybridQueryTerms(args.query)
    const hasCjk = CJK_QUERY_RE.test(args.query)
    let joinSql = ''
    const queryParams: Array<string | number> = []
    if (terms.length) {
      joinSql = 'JOIN lib_tok ON lib_tok.rowid = f.id'
      where.push('lib_tok MATCH ?')
      queryParams.push(terms.map(ftsQuote).join(' AND '))
    } else if (!hasCjk && Array.from(needle).length >= 3 && !needle.includes('\0')) {
      joinSql = 'JOIN lib_tri ON lib_tri.rowid = f.id'
      where.push('lib_tri MATCH ?')
      queryParams.push(ftsQuote(needle))
    }
    where.push('instr(f.search_blob, ?) > 0')
    queryParams.push(needle)
    rows = getStatement(
      conn,
      `SELECT f.root_id, f.rel_path, f.name, f.name_lower, f.rel_lower, f.kind, f.bytes, f.mtime_ms, f.content_indexed, f.content_text
       FROM files f
       ${joinSql}
       WHERE ${where.join(' AND ')}
       ORDER BY f.mtime_ms DESC
       LIMIT ?`,
    ).all(...params, ...queryParams, candidateLimit) as Row[]
  }

  const hits: IndexedLibraryHit[] = []
  for (const row of rows) {
    const matchedName = !needle || row.name_lower.includes(needle) || row.rel_lower.includes(needle)
    let snippet: string | undefined
    let line: number | undefined
    let matchedContent = false
    if (needle && args.includeContent && row.content_indexed && row.content_text) {
      const hit = buildLibrarySnippet(row.content_text, needle)
      if (hit) {
        matchedContent = true
        snippet = hit.snippet
        line = hit.line
      }
    }
    if ((!args.includeFiles || !matchedName) && (!args.includeContent || !matchedContent)) continue
    const nameScore = !needle
      ? Math.round(row.mtime_ms / 1e9)
      : row.name_lower === needle
        ? 100
        : row.name_lower.includes(needle)
          ? 75
          : 45
    hits.push({
      rootId: row.root_id,
      relPath: row.rel_path,
      name: row.name,
      kind: row.kind,
      bytes: row.bytes,
      modifiedAt: row.mtime_ms,
      snippet,
      line,
      matchedName,
      matchedContent,
      score: Math.max(matchedName ? nameScore : 0, matchedContent ? 82 : 0),
    })
  }
  return hits
}
