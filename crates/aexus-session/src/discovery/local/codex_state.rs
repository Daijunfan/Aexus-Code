use std::collections::{HashMap, HashSet};
use std::fs::{self, File, TryLockError};
use std::path::{Path, PathBuf};

use aexus_contract::EngineKind;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use super::codex::{
    clean_codex_title, clean_codex_user_text, codex_rollout_turn_open,
    load_codex_session_index_cached,
};
use super::{
    DiscoveredHistoryMessage, DiscoveredSession, HistoryRole, extract_text_from_content_value,
    file_timestamps_ms, open_sqlite_readonly, short_id,
};

pub(crate) fn codex_home(home: &Path) -> PathBuf {
    std::env::var_os("CODEX_HOME")
        .filter(|path| !path.is_empty())
        .map_or_else(|| home.join(".codex"), PathBuf::from)
}

fn open_codex_db(home: &Path, prefix: &str) -> Option<Connection> {
    let root = std::env::var_os("CODEX_SQLITE_HOME")
        .filter(|dir| !dir.is_empty())
        .map_or_else(|| home.to_path_buf(), PathBuf::from);
    let mut paths: Vec<_> = fs::read_dir(root)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let version = name
                .to_str()?
                .strip_prefix(prefix)?
                .strip_suffix(".sqlite")?;
            Some((version.parse::<u32>().ok()?, entry.path()))
        })
        .collect();
    paths.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    paths
        .into_iter()
        .find_map(|(_, path)| open_sqlite_readonly(&path).ok())
}

pub(super) struct CodexCatalog {
    pub sessions: HashMap<String, DiscoveredSession>,
    pub excluded: HashSet<String>,
}

fn load_spawned_child_ids(db: &Connection, ids: &[String]) -> HashSet<String> {
    let mut out = HashSet::new();
    let sql = if ids.is_empty() {
        "SELECT child_thread_id FROM thread_spawn_edges".to_owned()
    } else {
        format!(
            "SELECT child_thread_id FROM thread_spawn_edges WHERE child_thread_id IN ({})",
            vec!["?"; ids.len()].join(", ")
        )
    };
    let Ok(mut stmt) = db.prepare(&sql) else {
        return out;
    };
    let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(ids), |row| {
        row.get::<_, String>(0)
    }) else {
        return out;
    };
    for id in rows.flatten() {
        if !id.trim().is_empty() {
            out.insert(id);
        }
    }
    out
}

pub(super) fn read_catalog(home: &Path, ids: &[String]) -> Option<CodexCatalog> {
    let db = open_codex_db(home, "state_")?;
    let names = load_codex_session_index_cached(&home.join("session_index.jsonl"));
    let spawned_children = load_spawned_child_ids(&db, ids);
    let columns: HashSet<String> = db
        .prepare("SELECT name FROM pragma_table_info('threads')")
        .ok()?
        .query_map([], |row| row.get(0))
        .ok()?
        .filter_map(Result::ok)
        .collect();
    let field = |column: &'static str, fallback: &'static str| {
        if columns.contains(column) {
            column
        } else {
            fallback
        }
    };
    let filter = if ids.is_empty() {
        String::new()
    } else {
        format!(" WHERE id IN ({})", vec!["?"; ids.len()].join(", "))
    };
    let sql = format!(
        "SELECT id, cwd, title, rollout_path, source, archived, {},
            COALESCE({}, created_at * 1000), COALESCE({}, updated_at * 1000),
            COALESCE({}, 0), {}, {}, {}, {}, {}
         FROM threads{filter}",
        field("name", "NULL"),
        field("created_at_ms", "NULL"),
        field("updated_at_ms", "NULL"),
        field("recency_at_ms", "0"),
        field("attached_thread_parent_id", "NULL"),
        field("preview", "NULL"),
        field("thread_source", "NULL"),
        field("agent_nickname", "NULL"),
        field("first_user_message", "NULL"),
    );
    let mut stmt = db.prepare(&sql).ok()?;
    let mut rows = stmt.query(rusqlite::params_from_iter(ids)).ok()?;
    let mut catalog = CodexCatalog {
        sessions: HashMap::new(),
        excluded: HashSet::new(),
    };
    while let Some(row) = rows.next().ok()? {
        let Ok(id) = row.get::<_, String>(0) else {
            continue;
        };
        if id.trim().is_empty() {
            continue;
        }
        let source = row.get::<_, Option<String>>(4).ok().flatten().unwrap_or_default();
        let archived = row.get::<_, Option<bool>>(5).ok().flatten().unwrap_or(false);
        let attached = row
            .get::<_, Option<String>>(10)
            .ok()
            .flatten()
            .filter(|s| !s.trim().is_empty());
        let thread_source = row.get::<_, Option<String>>(12).ok().flatten().unwrap_or_default();
        if archived
            || attached.is_some()
            || spawned_children.contains(&id)
            || is_subagent_source(&source)
            || is_subagent_source(&thread_source)
        {
            catalog.excluded.insert(id);
            continue;
        }
        let cwd = row
            .get::<_, Option<String>>(1)
            .ok()
            .flatten()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(super::default_home_cwd);
        let title = row.get::<_, Option<String>>(2).ok().flatten().unwrap_or_default();
        let rollout_path = row.get::<_, Option<String>>(3).ok().flatten().unwrap_or_default();
        let name = row.get::<_, Option<String>>(6).ok().flatten();
        let preview = row.get::<_, Option<String>>(11).ok().flatten();
        let nickname = row.get::<_, Option<String>>(13).ok().flatten();
        let first_user_message = row.get::<_, Option<String>>(14).ok().flatten();
        let index_entry = names.get(&id);
        let label = [
            name.as_deref(),
            index_entry.and_then(|entry| entry.thread_name.as_deref()),
            nickname.as_deref(),
            Some(title.as_str()),
            first_user_message.as_deref(),
            preview.as_deref(),
        ]
        .into_iter()
        .flatten()
        .find_map(clean_codex_title);
        // Codex can create a thread index row before it has a rollout or a user message.
        if ids.is_empty()
            && label.is_none()
            && (rollout_path.is_empty() || !Path::new(&rollout_path).is_file())
        {
            continue;
        }
        let created_at_ms = row.get::<_, Option<i64>>(7).ok().flatten().unwrap_or(0);
        let updated_col = row
            .get::<_, Option<i64>>(8)
            .ok()
            .flatten()
            .unwrap_or(created_at_ms);
        let recency_col = row.get::<_, Option<i64>>(9).ok().flatten().unwrap_or(0);
        let updated_at_ms = updated_col.max(recency_col).max(
            index_entry
                .and_then(|entry| entry.updated_at_ms)
                .unwrap_or(0),
        );
        catalog.sessions.insert(
            id.clone(),
            DiscoveredSession {
                engine: EngineKind::Codex,
                title: label.unwrap_or_else(|| format!("Codex Session {}", short_id(&id))),
                external_session_id: id,
                cwd,
                created_at_ms,
                updated_at_ms,
                source_path: (!rollout_path.is_empty()).then(|| PathBuf::from(rollout_path)),
            },
        );
    }
    Some(catalog)
}

pub(super) fn is_subagent_source(source: &str) -> bool {
    let trimmed = source.trim();
    trimmed.eq_ignore_ascii_case("subagent")
        || trimmed.eq_ignore_ascii_case("computer_history")
        || trimmed.starts_with(r#"{"subagent":"#)
}

fn codex_root_for_rollout(path: &Path) -> Option<&Path> {
    path.ancestors()
        .find(|p| {
            p.file_name()
                .is_some_and(|name| name == "sessions" || name == "archived_sessions")
        })
        .and_then(Path::parent)
}

pub(super) fn projected_history(
    rollout_path: &Path,
    thread_id: &str,
    limit: i64,
) -> Option<Vec<DiscoveredHistoryMessage>> {
    let home = codex_root_for_rollout(rollout_path)?;
    let db = open_codex_db(home, "thread_history_")?;

    // If the on-disk rollout file has unprojected bytes ahead of `thread_history_projection_state`
    // (e.g. an actively streaming turn), prefer reading the live rollout transcript directly so the
    // newest user/assistant messages are never delayed behind projection lag.
    if limit < 0
        && let Ok(meta) = fs::metadata(rollout_path)
        && meta.is_file()
        && let Some(proj_offset) = query_projected_byte_offset(&db, thread_id)
        && meta.len() > proj_offset
        && let Ok(live_msgs) = super::codex::load_codex_history(rollout_path)
        && !live_msgs.is_empty()
    {
        return Some(live_msgs);
    }

    let mut stmt = db
        .prepare(
            "SELECT item_id, item_type, created_at_ms, item_json
         FROM thread_items
         WHERE thread_id = ?1
           AND item_type IN ('userMessage', 'agentMessage', 'UserMessage', 'AgentMessage')
         ORDER BY rollout_ordinal DESC LIMIT ?2",
        )
        .ok()?;
    let mut messages: Vec<_> = stmt
        .query_map(rusqlite::params![thread_id, limit], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .ok()?
        .filter_map(Result::ok)
        .filter_map(|(id, kind, timestamp_ms, json)| {
            let item: Value = serde_json::from_str(&json).ok()?;
            let (role, text) = if kind.eq_ignore_ascii_case("usermessage") {
                let raw = item
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| item.get("content").and_then(extract_text_from_content_value))?;
                (HistoryRole::User, clean_codex_user_text(&raw))
            } else {
                let raw = item
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| item.get("content").and_then(extract_text_from_content_value))?;
                (HistoryRole::Assistant, raw.trim().to_owned())
            };
            (!text.is_empty()).then_some(DiscoveredHistoryMessage {
                id: Some(id),
                role,
                text,
                timestamp_ms,
            })
        })
        .collect();
    messages.reverse();
    (!messages.is_empty()).then_some(messages)
}

fn query_projected_byte_offset(db: &Connection, thread_id: &str) -> Option<u64> {
    db.query_row(
        "SELECT next_rollout_byte_offset FROM thread_history_projection_state WHERE thread_id = ?1 LIMIT 1",
        [thread_id],
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .ok()
    .flatten()
    .and_then(|v| u64::try_from(v).ok())
}

fn is_codex_turn_status_active(status: &str) -> bool {
    matches!(
        status.trim().to_ascii_lowercase().as_str(),
        "inprogress" | "in_progress" | "running" | "streaming" | "pending" | "queued"
    )
}

fn query_latest_turn_from_conn(
    db: &Connection,
    thread_id: &str,
) -> (Option<String>, Option<i64>) {
    let cols: HashSet<String> = db
        .prepare("SELECT name FROM pragma_table_info('thread_turns')")
        .ok()
        .and_then(|mut s| {
            s.query_map([], |row| row.get::<_, String>(0))
                .ok()
                .map(|rows| rows.filter_map(Result::ok).collect())
        })
        .unwrap_or_default();
    let ts_expr = [
        "completed_at_ms",
        "completed_at",
        "updated_at_ms",
        "updated_at",
        "started_at_ms",
        "started_at",
        "created_at_ms",
        "created_at",
    ]
    .into_iter()
    .filter(|c| cols.contains(*c))
    .map(|c| format!("NULLIF({c}, 0)"))
    .collect::<Vec<_>>();
    let ts_sql = if ts_expr.is_empty() {
        "NULL".to_owned()
    } else {
        format!("COALESCE({}, NULL)", ts_expr.join(", "))
    };
    let sql = format!(
        "SELECT status, {ts_sql} FROM thread_turns WHERE thread_id = ?1
         ORDER BY rollout_ordinal DESC, rowid DESC LIMIT 1"
    );
    match db
        .query_row(&sql, [thread_id], |row| {
            let status: String = row.get(0)?;
            let ts = super::sqlite_value_to_ts_ms(row.get_ref(1).ok());
            Ok((status, ts))
        })
        .optional()
        .ok()
        .flatten()
    {
        Some((st, ts)) => (Some(st), ts),
        None => (None, None),
    }
}

/// Evaluates whether a thread whose `thread-writer-locks/<id>.lock` is currently held by a live
/// Codex Desktop / VS Code `app-server` / CLI writer actually has an open, in-flight turn (rather
/// than sitting idle on an open tab after `completed` / `interrupted` / `aborted` / `failed` or
/// before any user prompt has been sent).
fn evaluate_locked_codex_turn_open(
    home: &Path,
    history_db: Option<&Connection>,
    thread_id: &str,
    rollout_path: Option<&Path>,
) -> (bool, Option<i64>) {
    let (latest_status, turn_ts_ms) = history_db
        .map(|db| query_latest_turn_from_conn(db, thread_id))
        .unwrap_or((None, None));
    let proj_offset = history_db.and_then(|db| query_projected_byte_offset(db, thread_id));

    let rollout_info = rollout_path.and_then(|p| {
        let meta = fs::metadata(p).ok()?;
        meta.is_file()
            .then(|| (p, meta.len(), file_timestamps_ms(&meta).1))
    });

    match latest_status.as_deref() {
        Some(st) if is_codex_turn_status_active(st) => {
            // If the rollout file already has unprojected bytes beyond `thread_history` AND its
            // tail explicitly closed the turn (`task_complete` / `turn_aborted`), exit immediately.
            if let Some((rp, file_len, _)) = rollout_info
                && proj_offset.is_some_and(|off| file_len > off)
                && !codex_rollout_turn_open(rp)
            {
                return (false, turn_ts_ms);
            }
            let best_ts = turn_ts_ms
                .into_iter()
                .chain(rollout_info.map(|(_, _, mt)| mt))
                .max();
            (true, best_ts)
        }
        Some(_) => {
            // Previous turn is terminal (`completed`, `interrupted`, `aborted`, `failed`).
            // Only treat as running if a NEW turn has already started in `rollout-*.jsonl` ahead
            // of `thread_history` projection or in `active_chat_turns`.
            if has_active_chat_turn(home, thread_id) {
                return (true, rollout_info.map(|(_, _, mt)| mt).or(turn_ts_ms));
            }
            if let Some((rp, file_len, mtime_ms)) = rollout_info {
                let ahead_of_projection = match proj_offset {
                    Some(off) => file_len > off,
                    None => turn_ts_ms.is_some_and(|ts| mtime_ms > ts.saturating_add(1_500)),
                };
                if ahead_of_projection && codex_rollout_turn_open(rp) {
                    return (true, Some(mtime_ms));
                }
            }
            (false, turn_ts_ms)
        }
        None => {
            let chat_turn_active = has_active_chat_turn(home, thread_id);
            if let Some((rp, _, mtime_ms)) = rollout_info {
                if chat_turn_active || codex_rollout_turn_open(rp) {
                    return (true, Some(mtime_ms));
                }
                (false, None)
            } else {
                (chat_turn_active, None)
            }
        }
    }
}

pub(crate) fn thread_writer_active(id: &str) -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    thread_writer_active_in(&codex_home(&home), id)
}

pub(crate) fn thread_writer_active_in(home: &Path, id: &str) -> bool {
    let trimmed = id.trim();
    if uuid::Uuid::parse_str(trimmed).is_err() {
        return false;
    }
    let lock_path = home
        .join("thread-writer-locks")
        .join(format!("{trimmed}.lock"));
    if !writer_holds_lock(&lock_path) {
        return false;
    }

    let id_vec = vec![trimmed.to_owned()];
    let mut rollout_path: Option<PathBuf> = None;
    if let Some(mut catalog) = read_catalog(home, &id_vec) {
        if catalog.excluded.contains(trimmed) {
            return false;
        }
        if let Some(sess) = catalog.sessions.remove(trimmed) {
            rollout_path = sess.source_path;
        }
    }
    if rollout_path
        .as_deref()
        .is_none_or(|p| !p.is_file())
    {
        rollout_path = super::codex::discover_codex_sessions_in(home, None)
            .into_iter()
            .find(|s| s.external_session_id == trimmed)
            .and_then(|s| s.source_path);
    }

    let history_db = open_codex_db(home, "thread_history_");
    let (open, _) = evaluate_locked_codex_turn_open(
        home,
        history_db.as_ref(),
        trimmed,
        rollout_path.as_deref(),
    );
    open && writer_holds_lock(&lock_path)
}

pub(crate) fn query_latest_thread_turn_status(
    home: &Path,
    thread_id: &str,
) -> (bool, Option<String>, Option<i64>) {
    let Some(db) = open_codex_db(home, "thread_history_") else {
        return (false, None, None);
    };
    let (st, ts) = query_latest_turn_from_conn(&db, thread_id);
    (true, st, ts)
}

pub(crate) fn running_codex_sessions() -> Option<Vec<DiscoveredSession>> {
    let home = codex_home(&dirs::home_dir()?);
    running_codex_sessions_in(&home)
}

pub(crate) fn running_codex_sessions_in(home: &Path) -> Option<Vec<DiscoveredSession>> {
    let entries = match fs::read_dir(home.join("thread-writer-locks")) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    let mut ids = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(id) = path.file_stem().and_then(|name| name.to_str()) else {
            continue;
        };
        if path.extension().is_some_and(|ext| ext == "lock")
            && uuid::Uuid::parse_str(id).is_ok()
            && writer_holds_lock(&path)
        {
            ids.push(id.to_owned());
        }
    }
    if ids.is_empty() {
        return Some(Vec::new());
    }

    let mut sessions_by_id: HashMap<String, DiscoveredSession> = HashMap::new();
    let mut excluded: HashSet<String> = HashSet::new();
    if let Some(catalog) = read_catalog(home, &ids) {
        sessions_by_id = catalog.sessions;
        excluded = catalog.excluded;
    }
    if ids.iter().any(|id| {
        !excluded.contains(id)
            && sessions_by_id
                .get(id)
                .and_then(|s| s.source_path.as_deref())
                .is_none_or(|p| !p.is_file())
    }) {
        for s in super::codex::discover_codex_sessions_in(home, None) {
            if excluded.contains(&s.external_session_id) {
                continue;
            }
            match sessions_by_id.get_mut(&s.external_session_id) {
                Some(existing) => {
                    if existing.source_path.as_deref().is_none_or(|p| !p.is_file())
                        || s.updated_at_ms > existing.updated_at_ms
                    {
                        if s.source_path.is_some() {
                            existing.source_path = s.source_path;
                        }
                        existing.updated_at_ms = existing.updated_at_ms.max(s.updated_at_ms);
                    }
                }
                None => {
                    sessions_by_id.insert(s.external_session_id.clone(), s);
                }
            }
        }
    }
    if sessions_by_id.is_empty() && excluded.is_empty() {
        return None;
    }

    let history_db = open_codex_db(home, "thread_history_");
    Some(
        ids.into_iter()
            .filter_map(|id| {
                let mut session = sessions_by_id.remove(&id)?;
                let (turn_open, activity_ts) = evaluate_locked_codex_turn_open(
                    home,
                    history_db.as_ref(),
                    &id,
                    session.source_path.as_deref(),
                );
                if !turn_open {
                    return None;
                }
                if !writer_holds_lock(&home.join("thread-writer-locks").join(format!("{id}.lock")))
                {
                    return None;
                }
                if let Some(ts) = activity_ts {
                    session.updated_at_ms = session.updated_at_ms.max(ts);
                }
                if let Some(path) = session.source_path.as_ref()
                    && let Ok(meta) = fs::metadata(path)
                {
                    session.updated_at_ms = session
                        .updated_at_ms
                        .max(super::file_timestamps_ms(&meta).1);
                }
                Some(session)
            })
            .collect(),
    )
}

pub(crate) fn writer_holds_lock(path: &Path) -> bool {
    let Ok(file) = File::open(path) else {
        return false;
    };
    // A stale lock file or an unfinished projection on disk cannot make a thread "Running".
    matches!(file.try_lock_shared(), Err(TryLockError::WouldBlock))
}

fn has_active_chat_turn(home: &Path, thread_id: &str) -> bool {
    let db_path = home.join("sqlite").join("codex.db");
    if !db_path.is_file() {
        return false;
    }
    let Ok(db) = open_sqlite_readonly(&db_path) else {
        return false;
    };
    db.query_row(
        "SELECT 1 FROM active_chat_turns WHERE thread_id = ?1 LIMIT 1",
        [thread_id],
        |_| Ok(true),
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::local::test_temp_dir;

    #[test]
    fn codex_lock_and_thread_turns_lifecycle_transitions_immediately() {
        let home = test_temp_dir("codex-lock-state");
        let locks_dir = home.join("thread-writer-locks");
        fs::create_dir_all(&locks_dir).unwrap();

        let sid = "01a236c4-a0e2-7200-8076-7796350eaaed";
        let state_db = Connection::open(home.join("state_5.sqlite")).unwrap();
        state_db
            .execute_batch(
                "CREATE TABLE threads (
                    id TEXT PRIMARY KEY,
                    cwd TEXT,
                    title TEXT,
                    rollout_path TEXT,
                    source TEXT,
                    archived INTEGER,
                    created_at INTEGER,
                    updated_at INTEGER
                );",
            )
            .unwrap();
        state_db
            .execute(
                "INSERT INTO threads VALUES (?1, '/tmp/repo', '/goal Live Codex Probe', '', 'vscode', 0, 1733180000, 1733180010)",
                [sid],
            )
            .unwrap();
        drop(state_db);

        let hist_db = Connection::open(home.join("thread_history_1.sqlite")).unwrap();
        hist_db
            .execute_batch(
                "CREATE TABLE thread_turns (
                    thread_id TEXT,
                    rollout_ordinal INTEGER,
                    status TEXT,
                    started_at INTEGER,
                    completed_at INTEGER
                );
                CREATE TABLE thread_history_projection_state (
                    thread_id TEXT PRIMARY KEY,
                    next_rollout_byte_offset INTEGER NOT NULL,
                    next_rollout_ordinal INTEGER NOT NULL
                );",
            )
            .unwrap();

        let lock_file = File::create(locks_dir.join(format!("{sid}.lock"))).unwrap();
        lock_file.try_lock().expect("exclusive lock must succeed");

        // 0 turns in thread_history -> idle even when lock is held (e.g. open Desktop tab)
        assert!(running_codex_sessions_in(&home).unwrap().is_empty());
        assert!(!thread_writer_active_in(&home, sid));

        // Turn starts (inProgress) with epoch-seconds `started_at` -> immediately active & ms-normalized
        hist_db
            .execute(
                "INSERT INTO thread_turns VALUES (?1, 1, 'inProgress', 1733180012, NULL)",
                [sid],
            )
            .unwrap();
        let (found_db, st, ts_ms) = query_latest_thread_turn_status(&home, sid);
        assert!(found_db);
        assert_eq!(st.as_deref(), Some("inProgress"));
        assert_eq!(ts_ms, Some(1_733_180_012_000));
        let active = running_codex_sessions_in(&home).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].external_session_id, sid);
        assert_eq!(active[0].title, "Live Codex Probe");
        assert!(thread_writer_active_in(&home, sid));

        // Turn completes while Desktop app STILL holds `<id>.lock` -> BOTH running_codex_sessions_in
        // AND thread_writer_active_in immediately transition to false!
        hist_db
            .execute(
                "INSERT INTO thread_turns VALUES (?1, 2, 'completed', 1733180012, 1733180025)",
                [sid],
            )
            .unwrap();
        let (_, st_done, ts_done) = query_latest_thread_turn_status(&home, sid);
        assert_eq!(st_done.as_deref(), Some("completed"));
        assert_eq!(ts_done, Some(1_733_180_025_000));
        assert!(running_codex_sessions_in(&home).unwrap().is_empty());
        assert!(!thread_writer_active_in(&home, sid));

        // Turn interrupted / failed while lock held -> also idle
        for terminal in ["interrupted", "aborted", "failed"] {
            hist_db
                .execute(
                    "INSERT INTO thread_turns VALUES (?1, 3, ?2, 1733180026, 1733180028)",
                    rusqlite::params![sid, terminal],
                )
                .unwrap();
            assert!(!thread_writer_active_in(&home, sid));
            assert!(running_codex_sessions_in(&home).unwrap().is_empty());
        }

        // Unprojected new turn written to rollout file ahead of `next_rollout_byte_offset` -> immediately active!
        let day_dir = home.join("sessions").join("2026").join("12").join("03");
        fs::create_dir_all(&day_dir).unwrap();
        let compound_rollout = day_dir.join(format!(
            "rollout-2026-12-03T10-00-00-{sid}_01a235c4-44d1-7770-8ff8-2a0b7819c0be.jsonl"
        ));
        fs::write(
            &compound_rollout,
            format!(
                r#"{{"type":"session_meta","payload":{{"id":"{sid}","cwd":"/tmp/repo"}}}}
{{"type":"event_msg","payload":{{"type":"task_started"}}}}
"#
            ),
        )
        .unwrap();
        hist_db
            .execute(
                "INSERT INTO thread_history_projection_state VALUES (?1, 10, 3)",
                [sid],
            )
            .unwrap();
        assert!(thread_writer_active_in(&home, sid));
        assert_eq!(running_codex_sessions_in(&home).unwrap().len(), 1);

        // Crash simulation: status left at inProgress, but lock is released -> inactive
        hist_db
            .execute(
                "INSERT INTO thread_turns VALUES (?1, 4, 'inProgress', 1733180030, NULL)",
                [sid],
            )
            .unwrap();
        drop(hist_db);
        drop(lock_file);
        assert!(running_codex_sessions_in(&home).unwrap().is_empty());
        assert!(!thread_writer_active_in(&home, sid));

        let _ = fs::remove_dir_all(&home);
    }
}
