mod hosts;
mod prefs;
mod review;
mod session_overrides;
mod session_tombstones;
mod sessions;
mod workspaces;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use aexus_contract::{HostId, HostSpec, ResourceId};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};

use crate::error::StoreResult;
use crate::legacy_import::{
    LegacyImportReport, default_legacy_app_support_dir, run_legacy_import_from_dir,
};
use crate::models::WorkspaceRecord;
use crate::pool::{DEFAULT_READ_POOL_SIZE, ReadPool};
use crate::schema::{configure_writer_connection, migrate, sync_custom_titles_json};
use crate::writer::StoreWriter;

use self::hosts::host_source_to_str;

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
                let _ = writer_conn.execute_batch(
                    "PRAGMA cache_size = -4096;
                     PRAGMA mmap_size = 67108864;
                     PRAGMA journal_size_limit = 67108864;
                     PRAGMA wal_autocheckpoint = 1000;",
                );
                migrate(&mut writer_conn)?;
                repair_mojibake_workspace_ids(&mut writer_conn)?;
                reset_stale_running_sessions_conn(&mut writer_conn)?;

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
                let _ = writer_conn.execute_batch("PRAGMA cache_size = -8192;");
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

    pub(super) fn read<F, T>(&self, f: F) -> StoreResult<T>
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

    pub(super) fn write<F, T>(&self, f: F) -> StoreResult<T>
    where
        F: FnOnce(&mut Connection) -> StoreResult<T> + Send + 'static,
        T: Send + 'static,
    {
        self.inner.writer.execute(f)
    }

    pub(super) fn write_async<F>(&self, f: F) -> StoreResult<()>
    where
        F: FnOnce(&mut Connection) -> StoreResult<()> + Send + 'static,
    {
        self.inner.writer.execute_async(f)
    }

    /// Waits for all queued background writes to complete on `StoreWriter`.
    pub fn flush(&self) -> StoreResult<()> {
        self.inner.writer.flush()
    }

    /// Resets any persisted transient/running/detached session states (`'running'`, `'detached'`,
    /// `'starting'`, `'streaming'`, `'stopping'`) back to `'idle'`, returning the number of updated rows.
    pub fn reset_stale_running_sessions(&self) -> StoreResult<usize> {
        self.write(reset_stale_running_sessions_conn)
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

    pub(crate) fn commit_legacy_import_batch(
        &self,
        hosts: Vec<HostSpec>,
        workspaces: Vec<WorkspaceRecord>,
        prefs: Vec<(String, String)>,
        done_key: &'static str,
    ) -> StoreResult<(usize, usize, usize)> {
        let now = now_ms();
        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let mut hosts_imported = 0usize;
            let mut workspaces_imported = 0usize;
            let prefs_imported = prefs.len();

            if !hosts.is_empty() {
                let mut stmt = tx.prepare_cached(
                    "INSERT OR IGNORE INTO cloud_hosts
                        (id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                )?;
                for host in hosts {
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
                    if rows > 0 {
                        hosts_imported += 1;
                    }
                }
            }

            if !workspaces.is_empty() {
                let mut stmt = tx.prepare_cached(
                    "INSERT OR IGNORE INTO workspaces (id, name, host, path, sort_order, collapsed, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )?;
                for ws in workspaces {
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
                    if rows > 0 {
                        workspaces_imported += 1;
                    }
                }
            }

            let mut custom_titles_json: Option<String> = None;
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO kv_prefs (key, value_json)
                     VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
                )?;
                for (key, val_json) in prefs {
                    if key == "aexus.ideSessions.customTitles" {
                        custom_titles_json = Some(val_json.clone());
                    }
                    stmt.execute(params![key, val_json])?;
                }
                stmt.execute(params![done_key, "true"])?;
            }

            if let Some(raw_titles) = custom_titles_json {
                sync_custom_titles_json(&tx, &raw_titles, now)?;
            }

            tx.commit()?;
            Ok((hosts_imported, workspaces_imported, prefs_imported))
        })
    }
}

pub(super) fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub(super) fn bool_to_int(v: bool) -> i64 {
    if v { 1 } else { 0 }
}

fn reset_stale_running_sessions_conn(conn: &mut Connection) -> StoreResult<usize> {
    let updated = conn.execute(
        "UPDATE sessions SET state = 'idle'
         WHERE state IN ('running', 'detached', 'starting', 'streaming', 'stopping')",
        [],
    )?;
    Ok(updated)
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
        tx.execute(
            "UPDATE sessions SET workspace_id = ?1 WHERE workspace_id = ?2",
            params![&new_id, &old_id],
        )?;
        tx.execute(
            "UPDATE session_overrides SET workspace_id = ?1 WHERE workspace_id = ?2",
            params![&new_id, &old_id],
        )?;
        tx.execute(
            "UPDATE workspace_session_groups SET workspace_id = ?1 WHERE workspace_id = ?2",
            params![&new_id, &old_id],
        )?;
    }
    tx.commit()?;
    Ok(())
}
