use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use aexus_contract::{EngineKind, ResourceId};
use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

use crate::error::{StoreError, StoreResult};

pub const SCHEMA_VERSION: i32 = 2;

const PREF_CUSTOM_TITLES: &str = "aexus.ideSessions.customTitles";
const PREF_DISMISSED_EXTERNAL_IDS: &str = "aexus.sessions.dismissedExternalIds";
const PREF_WORKSPACE_CURATED_SESSIONS: &str = "aexus.ade.workspaceCuratedSessions";

const MIGRATION_V1_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    host TEXT NOT NULL DEFAULT 'local',
    path TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    collapsed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspaces_sort ON workspaces (sort_order, created_at);

CREATE TABLE IF NOT EXISTS cloud_hosts (
    id TEXT PRIMARY KEY NOT NULL,
    alias TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    hostname TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    user TEXT,
    identity_file TEXT,
    os TEXT NOT NULL DEFAULT 'unknown',
    default_dir TEXT,
    source TEXT NOT NULL DEFAULT 'user',
    proxy_jump TEXT,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cloud_hosts_alias ON cloud_hosts (alias);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    host TEXT NOT NULL DEFAULT 'local',
    cwd TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'idle',
    pinned INTEGER NOT NULL DEFAULT 0,
    external_session_id TEXT,
    context_used_tokens INTEGER NOT NULL DEFAULT 0,
    context_window_tokens INTEGER NOT NULL DEFAULT 0,
    context_chips_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions (pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS session_events (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    timestamp_ms INTEGER NOT NULL,
    kind_json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq),
    FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS layout_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    state_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS review_hunks (
    resource_uri TEXT NOT NULL,
    hunk_id TEXT NOT NULL,
    reviewed INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (resource_uri, hunk_id)
);

CREATE TABLE IF NOT EXISTS review_notes (
    id TEXT PRIMARY KEY NOT NULL,
    resource_uri TEXT NOT NULL,
    hunk_id TEXT,
    line INTEGER NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_notes_resource ON review_notes (resource_uri, line, created_at);

CREATE TABLE IF NOT EXISTS kv_prefs (
    key TEXT PRIMARY KEY NOT NULL,
    value_json TEXT NOT NULL
);
"#;

const SESSION_V2_COLUMNS: &[(&str, &str)] = &[
    ("custom_title", "ALTER TABLE sessions ADD COLUMN custom_title TEXT;"),
    (
        "hidden",
        "ALTER TABLE sessions ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;",
    ),
    ("hidden_at", "ALTER TABLE sessions ADD COLUMN hidden_at INTEGER;"),
    ("source_path", "ALTER TABLE sessions ADD COLUMN source_path TEXT;"),
    ("workspace_id", "ALTER TABLE sessions ADD COLUMN workspace_id TEXT;"),
    (
        "runtime_mode",
        "ALTER TABLE sessions ADD COLUMN runtime_mode TEXT NOT NULL DEFAULT 'native_pty';",
    ),
];

const MIGRATION_V2_TABLES_SQL: &str = r#"
CREATE INDEX IF NOT EXISTS idx_sessions_visible
    ON sessions (hidden, pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_workspace
    ON sessions (workspace_id, hidden, updated_at DESC);

CREATE TABLE IF NOT EXISTS session_overrides (
    session_id TEXT PRIMARY KEY NOT NULL,
    engine TEXT NOT NULL,
    host TEXT NOT NULL DEFAULT 'local',
    external_session_id TEXT,
    custom_title TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    hidden_at INTEGER,
    workspace_id TEXT,
    group_id TEXT,
    sort_order INTEGER,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_overrides_hidden
    ON session_overrides (hidden, updated_at DESC);

CREATE TABLE IF NOT EXISTS deleted_session_tombstones (
    session_id TEXT PRIMARY KEY NOT NULL,
    engine TEXT NOT NULL,
    host TEXT NOT NULL DEFAULT 'local',
    source_path TEXT,
    deleted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_session_groups (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    collapsed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ws_groups_ws
    ON workspace_session_groups (workspace_id, sort_order ASC);
CREATE INDEX IF NOT EXISTS idx_sessions_ext
    ON sessions (engine, host, external_session_id);
CREATE INDEX IF NOT EXISTS idx_session_overrides_ext
    ON session_overrides (engine, host, external_session_id);
"#;

pub fn configure_writer_connection(conn: &Connection, enable_wal: bool) -> StoreResult<()> {
    if enable_wal {
        conn.execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;",
        )?;
    } else {
        conn.execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;",
        )?;
    }
    Ok(())
}

pub fn configure_reader_connection(conn: &Connection) -> StoreResult<()> {
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA query_only = ON;
         PRAGMA temp_store = MEMORY;",
    )?;
    Ok(())
}

pub fn migrate(conn: &mut Connection) -> StoreResult<()> {
    let current_version: i32 = conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?;
    if current_version > SCHEMA_VERSION {
        return Err(StoreError::UnsupportedSchemaVersion {
            found: current_version,
            expected: SCHEMA_VERSION,
        });
    }

    if current_version < 1 {
        let tx = conn.transaction()?;
        tx.execute_batch(MIGRATION_V1_SQL)?;
        apply_v2_ddl(&tx)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
        return Ok(());
    }

    if current_version < 2 {
        let now = Utc::now().timestamp_millis();
        let tx = conn.transaction()?;
        apply_v2_ddl(&tx)?;
        migrate_v1_kv_prefs_to_v2(&tx, now)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
    } else {
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_sessions_ext
                ON sessions (engine, host, external_session_id);
             CREATE INDEX IF NOT EXISTS idx_session_overrides_ext
                ON session_overrides (engine, host, external_session_id);",
        )?;
    }

    Ok(())
}

fn apply_v2_ddl(conn: &Connection) -> StoreResult<()> {
    let existing_cols = existing_table_columns(conn, "sessions")?;
    for (col_name, alter_sql) in SESSION_V2_COLUMNS {
        if !existing_cols.contains(*col_name) {
            conn.execute_batch(alter_sql)?;
        }
    }
    conn.execute_batch(MIGRATION_V2_TABLES_SQL)?;
    Ok(())
}

fn existing_table_columns(conn: &Connection, table: &str) -> StoreResult<HashSet<String>> {
    let sql = format!("PRAGMA table_info({table});");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
    let mut cols = HashSet::new();
    for col in rows {
        cols.insert(col?);
    }
    Ok(cols)
}

fn migrate_v1_kv_prefs_to_v2(conn: &Connection, now: i64) -> StoreResult<()> {
    if let Some(raw) = read_kv_pref(conn, PREF_CUSTOM_TITLES)? {
        sync_custom_titles_json(conn, &raw, now)?;
    }
    if let Some(raw) = read_kv_pref(conn, PREF_DISMISSED_EXTERNAL_IDS)? {
        migrate_dismissed_external_ids(conn, &raw, now)?;
    }
    if let Some(raw) = read_kv_pref(conn, PREF_WORKSPACE_CURATED_SESSIONS)? {
        migrate_workspace_curated_sessions(conn, &raw, now)?;
    }
    Ok(())
}

fn read_kv_pref(conn: &Connection, key: &str) -> StoreResult<Option<String>> {
    let val = conn
        .query_row(
            "SELECT value_json FROM kv_prefs WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()?;
    Ok(val)
}

fn parse_lenient_json(raw: &str) -> Option<Value> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    if let Value::String(inner) = &parsed
        && let Ok(nested) = serde_json::from_str::<Value>(inner)
    {
        return Some(nested);
    }
    Some(parsed)
}

/// Migrates a `aexus.ideSessions.customTitles` JSON object into `session_overrides` and `sessions`.
pub(crate) fn sync_custom_titles_json(conn: &Connection, raw_json: &str, now: i64) -> StoreResult<()> {
    let Some(Value::Object(map)) = parse_lenient_json(raw_json) else {
        return Ok(());
    };

    for (raw_sid, raw_val) in map {
        let sid = raw_sid.trim();
        let Some(title) = raw_val.as_str().map(str::trim).filter(|t| !t.is_empty()) else {
            continue;
        };
        if sid.is_empty() {
            continue;
        }
        let (engine, host, ext_id, pinned) = infer_session_identity(conn, sid)?;
        conn.execute(
            "INSERT INTO session_overrides (
                session_id, engine, host, external_session_id, custom_title,
                pinned, hidden, hidden_at, workspace_id, group_id, sort_order, updated_at
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, NULL, NULL, NULL, NULL, ?7)
             ON CONFLICT(session_id) DO UPDATE SET
                custom_title = excluded.custom_title,
                external_session_id = COALESCE(session_overrides.external_session_id, excluded.external_session_id),
                updated_at = excluded.updated_at",
            params![sid, engine, host, ext_id, title, pinned, now],
        )?;
        conn.execute(
            "UPDATE sessions SET custom_title = ?2 WHERE id = ?1",
            params![sid, title],
        )?;
    }

    Ok(())
}

fn migrate_dismissed_external_ids(conn: &Connection, raw_json: &str, now: i64) -> StoreResult<()> {
    let Some(Value::Array(items)) = parse_lenient_json(raw_json) else {
        return Ok(());
    };

    for item in items {
        let Some(sid) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let (engine, host, ext_id, pinned) = infer_session_identity(conn, sid)?;
        conn.execute(
            "INSERT INTO session_overrides (
                session_id, engine, host, external_session_id, custom_title,
                pinned, hidden, hidden_at, workspace_id, group_id, sort_order, updated_at
             )
             VALUES (?1, ?2, ?3, ?4, NULL, ?5, 1, ?6, NULL, NULL, NULL, ?6)
             ON CONFLICT(session_id) DO UPDATE SET
                hidden = 1,
                hidden_at = COALESCE(session_overrides.hidden_at, excluded.hidden_at),
                external_session_id = COALESCE(session_overrides.external_session_id, excluded.external_session_id),
                updated_at = excluded.updated_at",
            params![sid, engine, host, ext_id, pinned, now],
        )?;
        conn.execute(
            "UPDATE sessions SET hidden = 1, hidden_at = COALESCE(hidden_at, ?2) WHERE id = ?1",
            params![sid, now],
        )?;
    }

    Ok(())
}

fn migrate_workspace_curated_sessions(conn: &Connection, raw_json: &str, now: i64) -> StoreResult<()> {
    let Some(Value::Object(ws_map)) = parse_lenient_json(raw_json) else {
        return Ok(());
    };

    let ws_lookup = load_workspace_key_lookup(conn)?;

    for (raw_ws_key, entry) in ws_map {
        let ws_key = raw_ws_key.trim();
        if ws_key.is_empty() {
            continue;
        }
        let ws_id = resolve_workspace_id(&ws_lookup, ws_key);

        match entry {
            Value::Array(arr) => {
                for (idx, val) in arr.iter().enumerate() {
                    if let Some(sid) = val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        upsert_curated_session_override(
                            conn,
                            sid,
                            &ws_id,
                            None,
                            idx as i64,
                            now,
                        )?;
                    }
                }
            }
            Value::Object(obj) => {
                let root_ids = obj
                    .get("root_session_ids")
                    .or_else(|| obj.get("rootSessionIds"))
                    .and_then(Value::as_array);
                if let Some(ids) = root_ids {
                    for (idx, val) in ids.iter().enumerate() {
                        if let Some(sid) = val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            upsert_curated_session_override(
                                conn,
                                sid,
                                &ws_id,
                                None,
                                idx as i64,
                                now,
                            )?;
                        }
                    }
                }

                if let Some(groups) = obj.get("groups").and_then(Value::as_array) {
                    for (g_idx, grp) in groups.iter().enumerate() {
                        let Some(g_obj) = grp.as_object() else {
                            continue;
                        };
                        let raw_gid = g_obj
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let raw_name = g_obj
                            .get("name")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        if raw_gid.is_none() && raw_name.is_none() {
                            continue;
                        }
                        let group_id = raw_gid
                            .map(ToOwned::to_owned)
                            .unwrap_or_else(|| format!("{ws_id}::group-{g_idx}"));
                        let group_name = raw_name.unwrap_or(&group_id);
                        let collapsed = i64::from(
                            g_obj
                                .get("collapsed")
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                        );

                        conn.execute(
                            "INSERT INTO workspace_session_groups
                                (id, workspace_id, name, sort_order, collapsed, created_at, updated_at)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
                             ON CONFLICT(id) DO UPDATE SET
                                workspace_id = excluded.workspace_id,
                                name = excluded.name,
                                sort_order = excluded.sort_order,
                                updated_at = excluded.updated_at",
                            params![group_id, ws_id, group_name, g_idx as i64, collapsed, now],
                        )?;

                        let group_sids = g_obj
                            .get("session_ids")
                            .or_else(|| g_obj.get("sessionIds"))
                            .and_then(Value::as_array);
                        if let Some(sids) = group_sids {
                            for (s_idx, val) in sids.iter().enumerate() {
                                if let Some(sid) =
                                    val.as_str().map(str::trim).filter(|s| !s.is_empty())
                                {
                                    upsert_curated_session_override(
                                        conn,
                                        sid,
                                        &ws_id,
                                        Some(&group_id),
                                        s_idx as i64,
                                        now,
                                    )?;
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    Ok(())
}

fn upsert_curated_session_override(
    conn: &Connection,
    sid: &str,
    ws_id: &str,
    group_id: Option<&str>,
    sort_order: i64,
    now: i64,
) -> StoreResult<()> {
    let (engine, host, ext_id, pinned) = infer_session_identity(conn, sid)?;
    conn.execute(
        "INSERT INTO session_overrides (
            session_id, engine, host, external_session_id, custom_title,
            pinned, hidden, hidden_at, workspace_id, group_id, sort_order, updated_at
         )
         VALUES (?1, ?2, ?3, ?4, NULL, ?5, 0, NULL, ?6, ?7, ?8, ?9)
         ON CONFLICT(session_id) DO UPDATE SET
            workspace_id = COALESCE(session_overrides.workspace_id, excluded.workspace_id),
            group_id = COALESCE(excluded.group_id, session_overrides.group_id),
            sort_order = COALESCE(session_overrides.sort_order, excluded.sort_order),
            external_session_id = COALESCE(session_overrides.external_session_id, excluded.external_session_id),
            updated_at = excluded.updated_at",
        params![sid, engine, host, ext_id, pinned, ws_id, group_id, sort_order, now],
    )?;
    conn.execute(
        "UPDATE sessions SET workspace_id = COALESCE(workspace_id, ?2) WHERE id = ?1",
        params![sid, ws_id],
    )?;
    Ok(())
}

fn load_workspace_key_lookup(conn: &Connection) -> StoreResult<HashMap<String, String>> {
    let mut map = HashMap::new();
    let mut stmt = conn.prepare("SELECT id, host, path FROM workspaces")?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (id, host, path) = row?;
        map.insert(id.clone(), id.clone());
        let trimmed = path.trim_end_matches(['/', '\\']);
        if !trimmed.is_empty() && host == "local" {
            map.entry(trimmed.to_owned()).or_insert_with(|| id.clone());
        }
        map.entry(path).or_insert_with(|| id.clone());
    }
    Ok(map)
}

fn resolve_workspace_id(lookup: &HashMap<String, String>, raw_key: &str) -> String {
    if let Some(id) = lookup.get(raw_key) {
        return id.clone();
    }
    let trimmed = raw_key.trim_end_matches(['/', '\\']);
    if let Some(id) = lookup.get(trimmed) {
        return id.clone();
    }
    if let Ok(res) = ResourceId::from_uri(raw_key) {
        if let Some(id) = lookup.get(&res.to_uri()) {
            return id.clone();
        }
        if res.host.is_local() {
            let p = res.path.trim_end_matches(['/', '\\']);
            if let Some(id) = lookup.get(p) {
                return id.clone();
            }
        }
    }
    raw_key.to_owned()
}

/// Parses deterministic `ext:<engine>:<id>` (local) or `ext:<host>:<engine>:<id>` (remote)
/// session identifiers into `(EngineKind, host_str, external_session_id)`.
pub(crate) fn parse_ext_session_id(session_id: &str) -> Option<(EngineKind, String, String)> {
    let rest = session_id.strip_prefix("ext:")?;
    let (first, tail) = rest.split_once(':')?;
    if !tail.is_empty()
        && let Ok(eng) = EngineKind::from_str(first)
    {
        return Some((eng, "local".to_owned(), tail.to_owned()));
    }
    if !first.is_empty()
        && let Some((second, ext_id)) = tail.split_once(':')
        && !ext_id.is_empty()
        && let Ok(eng) = EngineKind::from_str(second)
    {
        return Some((eng, first.to_owned(), ext_id.to_owned()));
    }
    None
}

/// Formats the canonical discovered `ext:` session ID matching `aexus-session` discovery.
pub(crate) fn canonical_ext_session_id(engine: &str, host: &str, ext_id: &str) -> String {
    if host.is_empty() || host == "local" {
        format!("ext:{engine}:{ext_id}")
    } else {
        format!("ext:{host}:{engine}:{ext_id}")
    }
}

/// Infers `(engine, host, external_session_id, pinned_int)` from an existing `sessions` row
/// or deterministic `ext:<engine>:<id>` / `ext:<host>:<engine>:<id>` session ID format.
fn infer_session_identity(
    conn: &Connection,
    session_id: &str,
) -> StoreResult<(String, String, Option<String>, i64)> {
    let existing: Option<(String, String, Option<String>, i64)> = conn
        .query_row(
            "SELECT engine, host, external_session_id, pinned FROM sessions WHERE id = ?1",
            params![session_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    if let Some(row) = existing {
        return Ok(row);
    }

    if let Some((eng, host, ext_id)) = parse_ext_session_id(session_id) {
        return Ok((eng.as_str().to_owned(), host, Some(ext_id), 0));
    }

    Ok(("claude".to_owned(), "local".to_owned(), None, 0))
}
