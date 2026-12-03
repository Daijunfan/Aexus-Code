use std::collections::{HashMap, HashSet};
use std::fs::{self, File, TryLockError};
use std::path::{Path, PathBuf};

use aexus_contract::EngineKind;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use super::codex::load_codex_session_index_cached;
use super::{
    DiscoveredHistoryMessage, DiscoveredSession, HistoryRole, MAX_TITLE_CHARS,
    extract_text_from_content_value, first_line_truncated, open_sqlite_readonly, short_id,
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

pub(super) fn read_catalog(home: &Path, ids: &[String]) -> Option<CodexCatalog> {
    let db = open_codex_db(home, "state_")?;
    let names = load_codex_session_index_cached(&home.join("session_index.jsonl"));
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
            COALESCE({}, 0), {}, {}
         FROM threads{filter}",
        field("name", "NULL"),
        field("created_at_ms", "NULL"),
        field("updated_at_ms", "NULL"),
        field("recency_at_ms", "0"),
        field("attached_thread_parent_id", "NULL"),
        field("preview", "NULL"),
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
        if archived || attached.is_some() || is_subagent_source(&source) {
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
        let index_entry = names.get(&id);
        let label = [
            name.as_deref(),
            index_entry.and_then(|entry| entry.thread_name.as_deref()),
            Some(title.as_str()),
            preview.as_deref(),
        ]
        .into_iter()
        .flatten()
        .map(|label| first_line_truncated(label, MAX_TITLE_CHARS))
        .find(|label| !label.is_empty());
        // Codex can create a thread index row before it has a rollout or a user message.
        if ids.is_empty() && label.is_none() && (rollout_path.is_empty() || !Path::new(&rollout_path).is_file()) {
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
    source == "subagent" || source.starts_with(r#"{"subagent":"#)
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
    let mut stmt = db
        .prepare(
            "SELECT item_id, item_type, created_at_ms, item_json
         FROM thread_items
         WHERE thread_id = ?1 AND item_type IN ('userMessage', 'agentMessage')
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
            let (role, text) = if kind == "userMessage" {
                (
                    HistoryRole::User,
                    extract_text_from_content_value(item.get("content")?)?,
                )
            } else {
                (
                    HistoryRole::Assistant,
                    item.get("text")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .or_else(|| item.get("content").and_then(extract_text_from_content_value))?,
                )
            };
            (!text.trim().is_empty()).then_some(DiscoveredHistoryMessage {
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

pub(crate) fn thread_writer_active(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok()
        && dirs::home_dir().is_some_and(|home| {
            writer_holds_lock(
                &codex_home(&home)
                    .join("thread-writer-locks")
                    .join(format!("{id}.lock")),
            )
        })
}

pub(crate) fn running_codex_sessions() -> Option<Vec<DiscoveredSession>> {
    let home = codex_home(&dirs::home_dir()?);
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
    let mut catalog = read_catalog(&home, &ids)?;
    let history_db = open_codex_db(&home, "thread_history_");
    Some(
        ids.into_iter()
            .filter_map(|id| {
                let mut session = catalog.sessions.remove(&id)?;
                let latest_status = history_db.as_ref().and_then(|db| {
                    db.query_row(
                        "SELECT status FROM thread_turns WHERE thread_id = ?1
                     ORDER BY rollout_ordinal DESC LIMIT 1",
                        [&id],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
                });
                if latest_status
                    .as_deref()
                    .is_some_and(|status| status != "inProgress")
                {
                    return None;
                }
                if !writer_holds_lock(&home.join("thread-writer-locks").join(format!("{id}.lock"))) {
                    return None;
                }
                if let Some(path) = session.source_path.as_ref()
                    && let Ok(meta) = fs::metadata(path)
                {
                    session.updated_at_ms = session.updated_at_ms.max(super::file_timestamps_ms(&meta).1);
                }
                Some(session)
            })
            .collect(),
    )
}

fn writer_holds_lock(path: &Path) -> bool {
    let Ok(file) = File::open(path) else {
        return false;
    };
    // A stale lock file or an unfinished projection on disk cannot make a thread "Running".
    matches!(file.try_lock_shared(), Err(TryLockError::WouldBlock))
}
