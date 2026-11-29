use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;

use aexus_contract::{
    AppLayoutState, ContextChip, EngineKind, HostId, HostSource, HostSpec, HunkId, OsKind,
    ResourceId, ReviewNote, ReviewNoteId, SessionEvent, SessionEventKind, SessionId, SessionState,
    SessionSummary, ThinkingEffort, WorkspaceId,
};
use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::error::{StoreError, StoreResult};
use crate::legacy_import::{
    LegacyImportReport, default_legacy_app_support_dir, run_legacy_import_from_dir,
};
use crate::models::{ReviewHunkState, WorkspaceRecord};
use crate::pool::{DEFAULT_READ_POOL_SIZE, ReadPool};
use crate::schema::{configure_writer_connection, migrate};
use crate::writer::StoreWriter;

/// Returns the default database path `~/.aexus-code/aexus-code.db`.
pub fn default_db_path() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".aexus-code")
        .join("aexus-code.db")
}

#[derive(Debug, Clone)]
pub struct StoreConfig {
    pub path: Option<PathBuf>,
    pub read_pool_size: usize,
}

impl Default for StoreConfig {
    fn default() -> Self {
        Self {
            path: Some(default_db_path()),
            read_pool_size: DEFAULT_READ_POOL_SIZE,
        }
    }
}

struct StoreInner {
    path: Option<PathBuf>,
    writer: StoreWriter,
    read_pool: Option<ReadPool>,
}

/// High-performance SQLite WAL persistence handle.
///
/// Cloneable, `Send + Sync`, and safe to share across UI, IPC, and background tasks:
/// - Writes are serialized through a dedicated background `StoreWriter` actor.
/// - Reads on file-backed databases run concurrently on a bounded `ReadPool` of
///   read-only WAL connections with `prepare_cached`.
#[derive(Clone)]
pub struct AexusStore {
    inner: Arc<StoreInner>,
}

impl std::fmt::Debug for AexusStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AexusStore")
            .field("path", &self.inner.path)
            .field(
                "read_pool_size",
                &self.inner.read_pool.as_ref().map(ReadPool::size).unwrap_or(0),
            )
            .finish()
    }
}

impl AexusStore {
    /// Opens the default database at `~/.aexus-code/aexus-code.db`.
    pub fn open_default() -> StoreResult<Self> {
        Self::open(default_db_path())
    }

    /// Opens or creates a file-backed WAL database at `path` with the default read pool size (4).
    pub fn open(path: impl AsRef<Path>) -> StoreResult<Self> {
        Self::open_with_config(StoreConfig {
            path: Some(path.as_ref().to_path_buf()),
            read_pool_size: DEFAULT_READ_POOL_SIZE,
        })
    }

    /// Opens an in-memory database (ideal for isolated unit tests).
    pub fn open_in_memory() -> StoreResult<Self> {
        Self::open_with_config(StoreConfig {
            path: None,
            read_pool_size: 1,
        })
    }

    pub fn open_with_config(config: StoreConfig) -> StoreResult<Self> {
        match config.path {
            Some(path) => {
                if let Some(parent) = path.parent()
                    && !parent.as_os_str().is_empty()
                {
                    std::fs::create_dir_all(parent)?;
                }
                let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
                    | OpenFlags::SQLITE_OPEN_CREATE
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX;
                let mut writer_conn = Connection::open_with_flags(&path, flags)?;
                configure_writer_connection(&writer_conn, true)?;
                migrate(&mut writer_conn)?;
                repair_mojibake_workspace_ids(&mut writer_conn)?;

                let read_pool = ReadPool::open(&path, config.read_pool_size)?;
                let writer = StoreWriter::spawn(writer_conn)?;

                Ok(Self {
                    inner: Arc::new(StoreInner {
                        path: Some(path),
                        writer,
                        read_pool: Some(read_pool),
                    }),
                })
            }
            None => {
                let mut writer_conn = Connection::open_in_memory()?;
                configure_writer_connection(&writer_conn, false)?;
                migrate(&mut writer_conn)?;
                repair_mojibake_workspace_ids(&mut writer_conn)?;
                let writer = StoreWriter::spawn(writer_conn)?;
                Ok(Self {
                    inner: Arc::new(StoreInner {
                        path: None,
                        writer,
                        read_pool: None,
                    }),
                })
            }
        }
    }

    pub fn path(&self) -> Option<&Path> {
        self.inner.path.as_deref()
    }

    pub fn read_pool_size(&self) -> usize {
        self.inner
            .read_pool
            .as_ref()
            .map(ReadPool::size)
            .unwrap_or(0)
    }

    pub fn schema_version(&self) -> StoreResult<i32> {
        self.read(|conn| Ok(conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?))
    }

    pub fn journal_mode(&self) -> StoreResult<String> {
        self.read(|conn| Ok(conn.query_row("PRAGMA journal_mode;", [], |row| row.get(0))?))
    }

    fn read<F, T>(&self, f: F) -> StoreResult<T>
    where
        F: FnOnce(&Connection) -> StoreResult<T> + Send + 'static,
        T: Send + 'static,
    {
        if let Some(pool) = &self.inner.read_pool {
            let conn = pool.get();
            f(&conn)
        } else {
            self.inner.writer.execute(move |conn| f(conn))
        }
    }

    fn write<F, T>(&self, f: F) -> StoreResult<T>
    where
        F: FnOnce(&mut Connection) -> StoreResult<T> + Send + 'static,
        T: Send + 'static,
    {
        self.inner.writer.execute(f)
    }

    // -------------------------------------------------------------------------
    // Legacy Importer
    // -------------------------------------------------------------------------

    /// Runs the idempotent legacy importer once from the platform's legacy Aexus Code
    /// Application Support directory. Gracefully succeeds when legacy files do not exist.
    pub fn import_legacy_if_needed(&self) -> StoreResult<LegacyImportReport> {
        let dir = default_legacy_app_support_dir();
        run_legacy_import_from_dir(self, dir.as_deref())
    }

    /// Runs the idempotent legacy importer once from a custom directory (useful for tests).
    pub fn import_legacy_from_dir_if_needed(
        &self,
        legacy_dir: impl AsRef<Path>,
    ) -> StoreResult<LegacyImportReport> {
        run_legacy_import_from_dir(self, Some(legacy_dir.as_ref()))
    }

    // -------------------------------------------------------------------------
    // Workspaces CRUD
    // -------------------------------------------------------------------------

    pub fn upsert_workspace(&self, ws: &WorkspaceRecord) -> StoreResult<()> {
        let ws = ws.clone();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO workspaces (id, name, host, path, sort_order, collapsed, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    host = excluded.host,
                    path = excluded.path,
                    sort_order = excluded.sort_order,
                    collapsed = excluded.collapsed,
                    updated_at = excluded.updated_at",
            )?;
            stmt.execute(params![
                ws.id.as_str(),
                ws.name,
                ws.host.as_str(),
                ws.path,
                ws.sort_order,
                bool_to_int(ws.collapsed),
                ws.created_at,
                ws.updated_at,
            ])?;
            Ok(())
        })
    }

    pub(crate) fn insert_workspace_if_absent(&self, ws: &WorkspaceRecord) -> StoreResult<bool> {
        let ws = ws.clone();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT OR IGNORE INTO workspaces (id, name, host, path, sort_order, collapsed, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            let rows = stmt.execute(params![
                ws.id.as_str(),
                ws.name,
                ws.host.as_str(),
                ws.path,
                ws.sort_order,
                bool_to_int(ws.collapsed),
                ws.created_at,
                ws.updated_at,
            ])?;
            Ok(rows > 0)
        })
    }

    pub fn get_workspace(&self, id: &WorkspaceId) -> StoreResult<Option<WorkspaceRecord>> {
        let id = id.as_str().to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, name, host, path, sort_order, collapsed, created_at, updated_at
                 FROM workspaces WHERE id = ?1",
            )?;
            let row = stmt
                .query_row(params![id], |r| {
                    Ok(WorkspaceRecord {
                        id: WorkspaceId::new(r.get::<_, String>(0)?),
                        name: r.get(1)?,
                        host: HostId::new(r.get::<_, String>(2)?),
                        path: r.get(3)?,
                        sort_order: r.get(4)?,
                        collapsed: r.get::<_, i64>(5)? != 0,
                        created_at: r.get(6)?,
                        updated_at: r.get(7)?,
                    })
                })
                .optional()?;
            Ok(row)
        })
    }

    pub fn list_workspaces(&self) -> StoreResult<Vec<WorkspaceRecord>> {
        self.read(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, name, host, path, sort_order, collapsed, created_at, updated_at
                 FROM workspaces ORDER BY sort_order ASC, created_at ASC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(WorkspaceRecord {
                    id: WorkspaceId::new(r.get::<_, String>(0)?),
                    name: r.get(1)?,
                    host: HostId::new(r.get::<_, String>(2)?),
                    path: r.get(3)?,
                    sort_order: r.get(4)?,
                    collapsed: r.get::<_, i64>(5)? != 0,
                    created_at: r.get(6)?,
                    updated_at: r.get(7)?,
                })
            })?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item?);
            }
            Ok(out)
        })
    }

    pub fn set_workspace_collapsed(&self, id: &WorkspaceId, collapsed: bool) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        let now = now_ms();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "UPDATE workspaces SET collapsed = ?2, updated_at = ?3 WHERE id = ?1",
            )?;
            let changed = stmt.execute(params![id, bool_to_int(collapsed), now])?;
            Ok(changed > 0)
        })
    }

    pub fn delete_workspace(&self, id: &WorkspaceId) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM workspaces WHERE id = ?1")?;
            let changed = stmt.execute(params![id])?;
            Ok(changed > 0)
        })
    }

    // -------------------------------------------------------------------------
    // Cloud Hosts CRUD
    // -------------------------------------------------------------------------

    pub fn upsert_cloud_host(&self, host: &HostSpec) -> StoreResult<()> {
        let host = host.clone();
        let now = now_ms();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO cloud_hosts
                    (id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT(id) DO UPDATE SET
                    alias = excluded.alias,
                    name = excluded.name,
                    hostname = excluded.hostname,
                    port = excluded.port,
                    user = excluded.user,
                    identity_file = excluded.identity_file,
                    os = excluded.os,
                    default_dir = excluded.default_dir,
                    source = excluded.source,
                    proxy_jump = excluded.proxy_jump,
                    updated_at = excluded.updated_at",
            )?;
            stmt.execute(params![
                host.id.as_str(),
                host.alias,
                host.name,
                host.hostname,
                i64::from(host.port),
                host.user,
                host.identity_file,
                host.os.as_str(),
                host.default_dir,
                host_source_to_str(host.source),
                host.proxy_jump,
                now,
            ])?;
            Ok(())
        })
    }

    pub(crate) fn insert_cloud_host_if_absent(&self, host: &HostSpec) -> StoreResult<bool> {
        let host = host.clone();
        let now = now_ms();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT OR IGNORE INTO cloud_hosts
                    (id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            )?;
            let rows = stmt.execute(params![
                host.id.as_str(),
                host.alias,
                host.name,
                host.hostname,
                i64::from(host.port),
                host.user,
                host.identity_file,
                host.os.as_str(),
                host.default_dir,
                host_source_to_str(host.source),
                host.proxy_jump,
                now,
            ])?;
            Ok(rows > 0)
        })
    }

    pub fn get_cloud_host(&self, id: &HostId) -> StoreResult<Option<HostSpec>> {
        let id = id.as_str().to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump
                 FROM cloud_hosts WHERE id = ?1",
            )?;
            let row = stmt
                .query_row(params![id], row_to_host_spec)
                .optional()?;
            Ok(row)
        })
    }

    pub fn get_cloud_host_by_alias(&self, alias: &str) -> StoreResult<Option<HostSpec>> {
        let alias = alias.to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump
                 FROM cloud_hosts WHERE alias = ?1",
            )?;
            let row = stmt
                .query_row(params![alias], row_to_host_spec)
                .optional()?;
            Ok(row)
        })
    }

    pub fn list_cloud_hosts(&self) -> StoreResult<Vec<HostSpec>> {
        self.read(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump
                 FROM cloud_hosts ORDER BY alias ASC",
            )?;
            let rows = stmt.query_map([], row_to_host_spec)?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item?);
            }
            Ok(out)
        })
    }

    pub fn delete_cloud_host(&self, id: &HostId) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM cloud_hosts WHERE id = ?1")?;
            let changed = stmt.execute(params![id])?;
            Ok(changed > 0)
        })
    }

    // -------------------------------------------------------------------------
    // Sessions CRUD
    // -------------------------------------------------------------------------

    pub fn upsert_session(&self, session: &SessionSummary) -> StoreResult<()> {
        let session = session.clone();
        let chips_json = serde_json::to_string(&session.context_chips)?;
        let created_at = if session.updated_at_ms > 0 {
            session.updated_at_ms
        } else {
            now_ms()
        };
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO sessions (
                    id, title, engine, model, effort, host, cwd, state, pinned,
                    external_session_id, context_used_tokens, context_window_tokens,
                    context_chips_json, created_at, updated_at
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                 ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    engine = excluded.engine,
                    model = excluded.model,
                    effort = excluded.effort,
                    host = excluded.host,
                    cwd = excluded.cwd,
                    state = excluded.state,
                    pinned = excluded.pinned,
                    external_session_id = excluded.external_session_id,
                    context_used_tokens = excluded.context_used_tokens,
                    context_window_tokens = excluded.context_window_tokens,
                    context_chips_json = excluded.context_chips_json,
                    updated_at = excluded.updated_at",
            )?;
            stmt.execute(params![
                session.id.as_str(),
                session.title,
                session.engine.as_str(),
                session.model,
                session.effort.map(ThinkingEffort::as_str),
                session.host.as_str(),
                session.cwd,
                session_state_to_str(session.state),
                bool_to_int(session.pinned),
                session.external_session_id,
                session.context_used_tokens as i64,
                session.context_window_tokens as i64,
                chips_json,
                created_at,
                session.updated_at_ms,
            ])?;
            Ok(())
        })
    }

    pub fn get_session(&self, id: &SessionId) -> StoreResult<Option<SessionSummary>> {
        let id = id.as_str().to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, title, engine, model, effort, host, cwd, state, pinned,
                        external_session_id, context_used_tokens, context_window_tokens,
                        context_chips_json, updated_at
                 FROM sessions WHERE id = ?1",
            )?;
            let row = stmt
                .query_row(params![id], |r| Ok(raw_session_row(r)))
                .optional()?;
            match row {
                Some(raw) => Ok(Some(raw?)),
                None => Ok(None),
            }
        })
    }

    pub fn list_sessions(&self) -> StoreResult<Vec<SessionSummary>> {
        self.read(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, title, engine, model, effort, host, cwd, state, pinned,
                        external_session_id, context_used_tokens, context_window_tokens,
                        context_chips_json, updated_at
                 FROM sessions ORDER BY pinned DESC, updated_at DESC",
            )?;
            let rows = stmt.query_map([], |r| Ok(raw_session_row(r)))?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item??);
            }
            Ok(out)
        })
    }

    pub fn delete_session(&self, id: &SessionId) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM sessions WHERE id = ?1")?;
            let changed = stmt.execute(params![id])?;
            Ok(changed > 0)
        })
    }

    // -------------------------------------------------------------------------
    // Session Events CRUD
    // -------------------------------------------------------------------------

    pub fn append_session_event(&self, event: &SessionEvent) -> StoreResult<()> {
        let session_id = event.session_id.as_str().to_owned();
        let seq = event.seq as i64;
        let timestamp_ms = event.timestamp_ms;
        let kind_json = serde_json::to_string(&event.kind)?;
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT OR REPLACE INTO session_events (session_id, seq, timestamp_ms, kind_json)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            stmt.execute(params![session_id, seq, timestamp_ms, kind_json])?;
            Ok(())
        })
    }

    pub fn append_session_events(&self, events: &[SessionEvent]) -> StoreResult<()> {
        if events.is_empty() {
            return Ok(());
        }
        let mut serialized = Vec::with_capacity(events.len());
        for ev in events {
            serialized.push((
                ev.session_id.as_str().to_owned(),
                ev.seq as i64,
                ev.timestamp_ms,
                serde_json::to_string(&ev.kind)?,
            ));
        }
        self.write(move |conn| {
            let tx = conn.transaction()?;
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT OR REPLACE INTO session_events (session_id, seq, timestamp_ms, kind_json)
                     VALUES (?1, ?2, ?3, ?4)",
                )?;
                for (session_id, seq, timestamp_ms, kind_json) in serialized {
                    stmt.execute(params![session_id, seq, timestamp_ms, kind_json])?;
                }
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn list_session_events(
        &self,
        session_id: &SessionId,
        after_seq: Option<u64>,
        limit: Option<usize>,
    ) -> StoreResult<Vec<SessionEvent>> {
        let session_id_str = session_id.as_str().to_owned();
        let after = after_seq.map(|v| v as i64).unwrap_or(-1);
        let limit_val = limit.map(|v| v as i64).unwrap_or(-1);

        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT session_id, seq, timestamp_ms, kind_json
                 FROM session_events
                 WHERE session_id = ?1 AND seq > ?2
                 ORDER BY seq ASC
                 LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![session_id_str, after, limit_val], |r| {
                let sid: String = r.get(0)?;
                let seq: i64 = r.get(1)?;
                let ts: i64 = r.get(2)?;
                let kind_json: String = r.get(3)?;
                Ok((sid, seq, ts, kind_json))
            })?;

            let mut out = Vec::new();
            for row in rows {
                let (sid, seq, ts, kind_json) = row?;
                let kind: SessionEventKind = serde_json::from_str(&kind_json)?;
                out.push(SessionEvent {
                    seq: seq.max(0) as u64,
                    session_id: SessionId::new(sid),
                    timestamp_ms: ts,
                    kind,
                });
            }
            Ok(out)
        })
    }

    pub fn delete_session_events(&self, session_id: &SessionId) -> StoreResult<usize> {
        let session_id = session_id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt =
                conn.prepare_cached("DELETE FROM session_events WHERE session_id = ?1")?;
            let removed = stmt.execute(params![session_id])?;
            Ok(removed)
        })
    }

    // -------------------------------------------------------------------------
    // Layout State (Singleton id = 1)
    // -------------------------------------------------------------------------

    pub fn save_layout_state(&self, state: &AppLayoutState) -> StoreResult<()> {
        let state_json = serde_json::to_string(state)?;
        let now = now_ms();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO layout_state (id, state_json, updated_at)
                 VALUES (1, ?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET
                    state_json = excluded.state_json,
                    updated_at = excluded.updated_at",
            )?;
            stmt.execute(params![state_json, now])?;
            Ok(())
        })
    }

    pub fn load_layout_state(&self) -> StoreResult<Option<AppLayoutState>> {
        self.read(|conn| {
            let mut stmt =
                conn.prepare_cached("SELECT state_json FROM layout_state WHERE id = 1")?;
            let json: Option<String> = stmt.query_row([], |r| r.get(0)).optional()?;
            match json {
                Some(raw) => Ok(Some(serde_json::from_str(&raw)?)),
                None => Ok(None),
            }
        })
    }

    pub fn load_layout_state_or_default(&self) -> StoreResult<AppLayoutState> {
        Ok(self.load_layout_state()?.unwrap_or_default())
    }

    // -------------------------------------------------------------------------
    // Review Hunks & Review Notes CRUD
    // -------------------------------------------------------------------------

    pub fn set_review_hunk(
        &self,
        resource: &ResourceId,
        hunk_id: &HunkId,
        reviewed: bool,
    ) -> StoreResult<()> {
        let uri = resource.to_uri();
        let hunk_id = hunk_id.as_str().to_owned();
        let now = now_ms();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO review_hunks (resource_uri, hunk_id, reviewed, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(resource_uri, hunk_id) DO UPDATE SET
                    reviewed = excluded.reviewed,
                    updated_at = excluded.updated_at",
            )?;
            stmt.execute(params![uri, hunk_id, bool_to_int(reviewed), now])?;
            Ok(())
        })
    }

    pub fn list_review_hunks(&self, resource: &ResourceId) -> StoreResult<Vec<ReviewHunkState>> {
        let uri = resource.to_uri();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT resource_uri, hunk_id, reviewed, updated_at
                 FROM review_hunks WHERE resource_uri = ?1 ORDER BY hunk_id ASC",
            )?;
            let rows = stmt.query_map(params![uri], |r| {
                let res_uri: String = r.get(0)?;
                let hunk_id: String = r.get(1)?;
                let reviewed: i64 = r.get(2)?;
                let updated_at: i64 = r.get(3)?;
                Ok((res_uri, hunk_id, reviewed != 0, updated_at))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let (res_uri, hunk_id, reviewed, updated_at_ms) = row?;
                let parsed_resource = ResourceId::from_uri(&res_uri).map_err(|e| {
                    StoreError::InvalidData {
                        field: "review_hunks.resource_uri",
                        detail: e.to_string(),
                    }
                })?;
                out.push(ReviewHunkState {
                    resource: parsed_resource,
                    hunk_id: HunkId::new(hunk_id),
                    reviewed,
                    updated_at_ms,
                });
            }
            Ok(out)
        })
    }

    pub fn clear_review_hunks(&self, resource: &ResourceId) -> StoreResult<usize> {
        let uri = resource.to_uri();
        self.write(move |conn| {
            let mut stmt =
                conn.prepare_cached("DELETE FROM review_hunks WHERE resource_uri = ?1")?;
            let removed = stmt.execute(params![uri])?;
            Ok(removed)
        })
    }

    pub fn upsert_review_note(&self, note: &ReviewNote) -> StoreResult<()> {
        let id = note.id.as_str().to_owned();
        let uri = note.resource.to_uri();
        let hunk_id = note.hunk_id.as_ref().map(|h| h.as_str().to_owned());
        let line = note.line as i64;
        let body = note.body.clone();
        let created_at = note.created_at.timestamp_millis();

        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO review_notes (id, resource_uri, hunk_id, line, body, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(id) DO UPDATE SET
                    resource_uri = excluded.resource_uri,
                    hunk_id = excluded.hunk_id,
                    line = excluded.line,
                    body = excluded.body",
            )?;
            stmt.execute(params![id, uri, hunk_id, line, body, created_at])?;
            Ok(())
        })
    }

    pub fn get_review_note(&self, id: &ReviewNoteId) -> StoreResult<Option<ReviewNote>> {
        let id = id.as_str().to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, resource_uri, hunk_id, line, body, created_at
                 FROM review_notes WHERE id = ?1",
            )?;
            let row = stmt
                .query_row(params![id], raw_review_note_row)
                .optional()?;
            match row {
                Some(raw) => Ok(Some(decode_review_note(raw)?)),
                None => Ok(None),
            }
        })
    }

    pub fn list_review_notes(&self, resource: Option<&ResourceId>) -> StoreResult<Vec<ReviewNote>> {
        let uri_filter = resource.map(ResourceId::to_uri);
        self.read(move |conn| {
            let mut out = Vec::new();
            match uri_filter {
                Some(uri) => {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, resource_uri, hunk_id, line, body, created_at
                         FROM review_notes WHERE resource_uri = ?1
                         ORDER BY line ASC, created_at ASC",
                    )?;
                    let rows = stmt.query_map(params![uri], raw_review_note_row)?;
                    for item in rows {
                        out.push(decode_review_note(item?)?);
                    }
                }
                None => {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, resource_uri, hunk_id, line, body, created_at
                         FROM review_notes
                         ORDER BY resource_uri ASC, line ASC, created_at ASC",
                    )?;
                    let rows = stmt.query_map([], raw_review_note_row)?;
                    for item in rows {
                        out.push(decode_review_note(item?)?);
                    }
                }
            }
            Ok(out)
        })
    }

    pub fn delete_review_note(&self, id: &ReviewNoteId) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM review_notes WHERE id = ?1")?;
            let changed = stmt.execute(params![id])?;
            Ok(changed > 0)
        })
    }

    // -------------------------------------------------------------------------
    // KV Preferences CRUD
    // -------------------------------------------------------------------------

    pub fn set_pref_raw(&self, key: &str, value_json: &str) -> StoreResult<()> {
        let key = key.to_owned();
        let value_json = value_json.to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO kv_prefs (key, value_json)
                 VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
            )?;
            stmt.execute(params![key, value_json])?;
            Ok(())
        })
    }

    pub fn get_pref_raw(&self, key: &str) -> StoreResult<Option<String>> {
        let key = key.to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached("SELECT value_json FROM kv_prefs WHERE key = ?1")?;
            let val = stmt.query_row(params![key], |r| r.get(0)).optional()?;
            Ok(val)
        })
    }

    pub fn set_pref<T: Serialize>(&self, key: &str, value: &T) -> StoreResult<()> {
        let json = serde_json::to_string(value)?;
        self.set_pref_raw(key, &json)
    }

    pub fn get_pref<T: DeserializeOwned>(&self, key: &str) -> StoreResult<Option<T>> {
        match self.get_pref_raw(key)? {
            Some(raw) => Ok(Some(serde_json::from_str(&raw)?)),
            None => Ok(None),
        }
    }

    pub fn delete_pref(&self, key: &str) -> StoreResult<bool> {
        let key = key.to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM kv_prefs WHERE key = ?1")?;
            let changed = stmt.execute(params![key])?;
            Ok(changed > 0)
        })
    }

    pub fn list_prefs_with_prefix(&self, prefix: &str) -> StoreResult<Vec<(String, String)>> {
        let pattern = format!("{prefix}%");
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT key, value_json FROM kv_prefs WHERE key LIKE ?1 ORDER BY key ASC",
            )?;
            let rows = stmt.query_map(params![pattern], |r| Ok((r.get(0)?, r.get(1)?)))?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item?);
            }
            Ok(out)
        })
    }
}

// -----------------------------------------------------------------------------
// Row Decoding Helpers
// -----------------------------------------------------------------------------

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn bool_to_int(v: bool) -> i64 {
    if v { 1 } else { 0 }
}

fn host_source_to_str(src: HostSource) -> &'static str {
    match src {
        HostSource::User => "user",
        HostSource::SshConfig => "ssh_config",
        HostSource::LegacyImport => "legacy_import",
    }
}

fn host_source_from_str(s: &str) -> HostSource {
    match s {
        "ssh_config" => HostSource::SshConfig,
        "legacy_import" => HostSource::LegacyImport,
        _ => HostSource::User,
    }
}

fn session_state_to_str(state: SessionState) -> &'static str {
    match state {
        SessionState::Idle => "idle",
        SessionState::Running => "running",
        SessionState::Error => "error",
        SessionState::Detached => "detached",
    }
}

fn session_state_from_str(s: &str) -> SessionState {
    match s {
        "running" => SessionState::Running,
        "error" => SessionState::Error,
        "detached" => SessionState::Detached,
        _ => SessionState::Idle,
    }
}

fn row_to_host_spec(r: &rusqlite::Row<'_>) -> rusqlite::Result<HostSpec> {
    let id: String = r.get(0)?;
    let alias: String = r.get(1)?;
    let name: String = r.get(2)?;
    let hostname: String = r.get(3)?;
    let port: i64 = r.get(4)?;
    let user: Option<String> = r.get(5)?;
    let identity_file: Option<String> = r.get(6)?;
    let os_str: String = r.get(7)?;
    let default_dir: Option<String> = r.get(8)?;
    let source_str: String = r.get(9)?;
    let proxy_jump: Option<String> = r.get(10)?;

    Ok(HostSpec {
        id: HostId::new(id),
        alias,
        name,
        hostname,
        port: u16::try_from(port).unwrap_or(22),
        user,
        identity_file,
        os: OsKind::from_str(&os_str).unwrap_or(OsKind::Unknown),
        default_dir,
        source: host_source_from_str(&source_str),
        proxy_jump,
    })
}

fn raw_session_row(r: &rusqlite::Row<'_>) -> StoreResult<SessionSummary> {
    let id: String = r.get(0)?;
    let title: String = r.get(1)?;
    let engine_str: String = r.get(2)?;
    let model: Option<String> = r.get(3)?;
    let effort_str: Option<String> = r.get(4)?;
    let host: String = r.get(5)?;
    let cwd: String = r.get(6)?;
    let state_str: String = r.get(7)?;
    let pinned: i64 = r.get(8)?;
    let external_session_id: Option<String> = r.get(9)?;
    let context_used_tokens: i64 = r.get(10)?;
    let context_window_tokens: i64 = r.get(11)?;
    let chips_json: String = r.get(12)?;
    let updated_at: i64 = r.get(13)?;

    let engine = EngineKind::from_str(&engine_str).map_err(|e| StoreError::InvalidData {
        field: "sessions.engine",
        detail: e.to_string(),
    })?;

    let effort = match effort_str {
        Some(raw) => Some(ThinkingEffort::from_str(&raw).map_err(|e| StoreError::InvalidData {
            field: "sessions.effort",
            detail: e.to_string(),
        })?),
        None => None,
    };

    let context_chips: Vec<ContextChip> = serde_json::from_str(&chips_json)?;

    Ok(SessionSummary {
        id: SessionId::new(id),
        title,
        engine,
        model,
        effort,
        host: HostId::new(host),
        cwd,
        state: session_state_from_str(&state_str),
        pinned: pinned != 0,
        context_used_tokens: context_used_tokens.max(0) as u64,
        context_window_tokens: context_window_tokens.max(0) as u64,
        external_session_id,
        updated_at_ms: updated_at,
        context_chips,
    })
}

type RawReviewNoteTuple = (String, String, Option<String>, i64, String, i64);

fn raw_review_note_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RawReviewNoteTuple> {
    Ok((
        r.get(0)?,
        r.get(1)?,
        r.get(2)?,
        r.get(3)?,
        r.get(4)?,
        r.get(5)?,
    ))
}

fn decode_review_note(raw: RawReviewNoteTuple) -> StoreResult<ReviewNote> {
    let (id, resource_uri, hunk_id, line, body, created_at_ms) = raw;
    let resource = ResourceId::from_uri(&resource_uri).map_err(|e| StoreError::InvalidData {
        field: "review_notes.resource_uri",
        detail: e.to_string(),
    })?;
    let created_at: DateTime<Utc> = Utc
        .timestamp_millis_opt(created_at_ms)
        .single()
        .unwrap_or_else(Utc::now);

    Ok(ReviewNote {
        id: ReviewNoteId::new(id),
        resource,
        hunk_id: hunk_id.map(HunkId::new),
        line: line.max(0) as usize,
        body,
        created_at,
    })
}

/// Idempotently repairs persisted workspace rows whose URI-based `id` suffered UTF-8 → Latin-1
/// mojibake (or non-canonical percent-encoding) relative to `ResourceId::new(host, path).to_uri()`.
fn repair_mojibake_workspace_ids(conn: &mut Connection) -> StoreResult<()> {
    let candidates: Vec<(String, String, String)> = {
        let mut stmt = conn.prepare("SELECT id, host, path FROM workspaces")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out
    };

    let mut repairs: Vec<(String, String)> = Vec::new();
    for (id, host, path) in candidates {
        if !id.starts_with("aexus-ssh://") && !id.starts_with("file://") {
            continue;
        }
        let resource = ResourceId::new(HostId::new(&host), &path);
        let canonical = resource.to_uri();
        if id == canonical {
            continue;
        }
        let latin1_mojibake: String = canonical.bytes().map(|b| b as char).collect();
        let is_same_uri = ResourceId::from_uri(&id).ok().as_ref() == Some(&resource);
        let has_latin1_mojibake = id == latin1_mojibake
            || (id.chars().any(|c| ('\u{0080}'..='\u{00ff}').contains(&c))
                && !canonical.chars().any(|c| ('\u{0080}'..='\u{00ff}').contains(&c)));
        if is_same_uri || has_latin1_mojibake {
            repairs.push((id, canonical));
        }
    }

    if repairs.is_empty() {
        return Ok(());
    }

    let tx = conn.transaction()?;
    for (old_id, new_id) in repairs {
        let target_exists: bool = tx
            .query_row(
                "SELECT 1 FROM workspaces WHERE id = ?1",
                params![&new_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if target_exists {
            tx.execute("DELETE FROM workspaces WHERE id = ?1", params![&old_id])?;
        } else {
            tx.execute(
                "UPDATE workspaces SET id = ?1 WHERE id = ?2",
                params![&new_id, &old_id],
            )?;
        }
    }
    tx.commit()?;
    Ok(())
}
