use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use aexus_contract::EngineKind;
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use super::{
    CachedDbSessions, DbStamp, DiscoveredHistoryMessage, DiscoveredSession, HistoryRole,
    MAX_CACHED_DB_ENTRIES, MAX_DB_CACHE_ROWS, MAX_OPENCODE_ROWS, MAX_TITLE_CHARS, default_home_cwd,
    discovery_cache, extract_text_from_content_value, first_line_truncated, make_db_stamp,
    make_file_stamp, now_ms, open_sqlite_readonly, parse_json_timestamp_ms, short_id,
    sqlite_value_to_ts_ms,
};
use crate::discovery::cwd_matches_project;

/// Fine-grained SQLite + WAL + SHM fingerprint that detects every uncheckpointed WAL commit
/// (even into pre-allocated 32 KiB `.db-wal` frames within the same filesystem mtime tick)
/// by hashing SQLite's header change counter, WAL header salts, and `-shm` `WalIndexHdr`.
#[derive(Clone, Copy, PartialEq, Eq)]
struct WalRichStamp {
    base: DbStamp,
    shm_mtime_ns: u128,
    shm_len: u64,
    header_digest: u64,
}

fn wal_rich_cache() -> &'static Mutex<HashMap<PathBuf, WalRichStamp>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, WalRichStamp>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn hash_file_prefix(hasher: &mut u64, path: &Path, max_bytes: usize) {
    let mut buf = [0u8; 96];
    let cap = max_bytes.min(buf.len());
    if let Ok(mut file) = File::open(path)
        && let Ok(n) = file.read(&mut buf[..cap])
    {
        for &b in &buf[..n] {
            *hasher ^= u64::from(b);
            *hasher = hasher.wrapping_mul(0x0100_0000_01b3);
        }
    }
}

fn compute_wal_rich_stamp(db_path: &Path) -> Option<WalRichStamp> {
    let base = make_db_stamp(db_path)?;
    let mut wal_os = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let wal_path = PathBuf::from(wal_os);

    let mut shm_os = db_path.as_os_str().to_os_string();
    shm_os.push("-shm");
    let shm_path = PathBuf::from(shm_os);

    let (shm_mtime_ns, shm_len) = fs::metadata(&shm_path)
        .ok()
        .map(|m| {
            let st = make_file_stamp(&m);
            (st.mtime_ns, st.len)
        })
        .unwrap_or((0, 0));

    let mut digest: u64 = 0xcbf2_9ce4_8422_2325;
    // Bytes 24..28 of main SQLite file hold the rollback-mode change counter.
    hash_file_prefix(&mut digest, db_path, 32);
    // Bytes 0..32 of `-wal` hold checkpoint-seq, salt-1, and salt-2.
    if base.wal_len > 0 || base.wal_mtime_ns > 0 {
        hash_file_prefix(&mut digest, &wal_path, 32);
    }
    // Bytes 0..96 of `-shm` hold both `WalIndexHdr` copies (`iChange` + `mxFrame`).
    if shm_len > 0 || shm_mtime_ns > 0 {
        hash_file_prefix(&mut digest, &shm_path, 96);
    }

    Some(WalRichStamp {
        base,
        shm_mtime_ns,
        shm_len,
        header_digest: digest,
    })
}

fn is_generic_placeholder_title(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("untitled")
        || trimmed.eq_ignore_ascii_case("new session")
        || trimmed
            .get(..14)
            .is_some_and(|p| p.eq_ignore_ascii_case("new session - "))
}

pub fn discover_opencode_sessions_in(
    db_path: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    discover_opencode_like_db(db_path, EngineKind::Opencode, project_cwd)
}

pub(crate) fn discover_opencode_like_db(
    db_path: &Path,
    engine: EngineKind,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let Some(rich_stamp) = compute_wal_rich_stamp(db_path) else {
        return Vec::new();
    };

    let rich_hit = wal_rich_cache()
        .lock()
        .ok()
        .and_then(|g| g.get(db_path).copied())
        == Some(rich_stamp);

    let cached_rows = if rich_hit {
        discovery_cache()
            .lock()
            .ok()
            .and_then(|g| g.dbs.get(db_path).cloned())
            .filter(|c| c.stamp == rich_stamp.base)
    } else {
        None
    };

    let all_rows = match cached_rows {
        Some(hit) => hit.sessions,
        None => match query_opencode_like_db_unfiltered(db_path, engine) {
            Some(queried) => {
                if let Ok(mut guard) = discovery_cache().lock() {
                    guard.trim_if_needed();
                    guard.dbs.insert(
                        db_path.to_path_buf(),
                        CachedDbSessions {
                            stamp: rich_stamp.base,
                            sessions: queried.clone(),
                        },
                    );
                }
                if let Ok(mut wguard) = wal_rich_cache().lock() {
                    if wguard.len() >= MAX_CACHED_DB_ENTRIES && !wguard.contains_key(db_path) {
                        wguard.clear();
                    }
                    wguard.insert(db_path.to_path_buf(), rich_stamp);
                }
                queried
            }
            None => {
                // Never poison `discovery_cache().dbs` with an empty Vec when a non-empty SQLite
                // DB (`len >= 4096`) encounters a transient lock/checkpoint error; serve the last
                // good snapshot if available and retry on the next poll.
                if rich_stamp.base.db_len >= 4096 {
                    discovery_cache()
                        .lock()
                        .ok()
                        .and_then(|g| g.dbs.get(db_path).map(|c| c.sessions.clone()))
                        .unwrap_or_default()
                } else {
                    Vec::new()
                }
            }
        },
    };

    // Filter by `project_cwd` BEFORE capping at `MAX_OPENCODE_ROWS` so older sessions for the
    // selected project are never dropped behind >200 sessions from unrelated projects!
    all_rows
        .into_iter()
        .filter(|s| cwd_matches_project(&s.cwd, project_cwd))
        .take(MAX_OPENCODE_ROWS)
        .collect()
}

fn has_sqlite_table(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        [table],
        |_| Ok(true),
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or(false)
}

fn query_session_v2_activity_and_prompt(
    conn: &Connection,
    has_session_msg: bool,
    has_session_input: bool,
    session_id: &str,
    need_prompt: bool,
) -> (Option<i64>, Option<String>) {
    let mut latest_ts: Option<i64> = None;
    let mut first_prompt: Option<String> = None;

    if has_session_msg {
        let sm_ts = conn
            .query_row(
                "SELECT COALESCE(time_updated, time_created) FROM session_message
                 WHERE session_id = ?1 ORDER BY seq DESC, time_created DESC, rowid DESC LIMIT 1",
                [session_id],
                |row| Ok(sqlite_value_to_ts_ms(row.get_ref(0).ok())),
            )
            .optional()
            .ok()
            .flatten()
            .flatten();
        if sm_ts.is_some() {
            latest_ts = sm_ts;
        }
        if need_prompt {
            first_prompt = conn
                .query_row(
                    "SELECT data FROM session_message
                     WHERE session_id = ?1 AND (type = 'user' OR json_extract(data, '$.role') = 'user')
                     ORDER BY seq ASC, time_created ASC, rowid ASC LIMIT 1",
                    [session_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .and_then(|v| {
                    v.get("content")
                        .and_then(extract_text_from_content_value)
                        .or_else(|| v.get("text").and_then(Value::as_str).map(ToOwned::to_owned))
                });
        }
    }

    if has_session_input {
        let si_row = conn
            .query_row(
                "SELECT time_created, prompt FROM session_input
                 WHERE session_id = ?1 ORDER BY admitted_seq DESC, rowid DESC LIMIT 1",
                [session_id],
                |row| {
                    let ts = sqlite_value_to_ts_ms(row.get_ref(0).ok());
                    let prompt: Option<String> = row.get(1).ok();
                    Ok((ts, prompt))
                },
            )
            .optional()
            .ok()
            .flatten();
        if let Some((ts, prompt)) = si_row {
            if ts.unwrap_or(0) > latest_ts.unwrap_or(0) {
                latest_ts = ts;
            }
            if need_prompt && first_prompt.is_none() {
                first_prompt = prompt;
            }
        }
    }

    (latest_ts, first_prompt)
}

fn query_opencode_like_db_unfiltered(
    db_path: &Path,
    engine: EngineKind,
) -> Option<Vec<DiscoveredSession>> {
    let conn = open_sqlite_readonly(db_path).ok()?;
    let has_session_msg = has_sqlite_table(&conn, "session_message");
    let has_session_input = has_sqlite_table(&conn, "session_input");

    let sql_rich = "SELECT s.id, \
                           s.directory, \
                           s.title, \
                           s.time_created, \
                           s.time_updated, \
                           (SELECT m.time_updated FROM message m \
                            WHERE m.session_id = s.id \
                            ORDER BY m.time_created DESC, m.rowid DESC LIMIT 1), \
                           (SELECT MAX(p.time_updated) FROM part p \
                            WHERE p.message_id = ( \
                                SELECT m2.id FROM message m2 \
                                WHERE m2.session_id = s.id \
                                ORDER BY m2.time_created DESC, m2.rowid DESC LIMIT 1 \
                            )), \
                           CASE \
                             WHEN s.title IS NULL \
                               OR trim(s.title) = '' \
                               OR s.title LIKE 'New session%' \
                               OR lower(trim(s.title)) = 'untitled' \
                             THEN ( \
                               SELECT json_extract(p0.data, '$.text') FROM part p0 \
                               WHERE p0.message_id = ( \
                                   SELECT m0.id FROM message m0 \
                                   WHERE m0.session_id = s.id \
                                     AND json_extract(m0.data, '$.role') = 'user' \
                                   ORDER BY m0.time_created ASC, m0.rowid ASC LIMIT 1 \
                               ) \
                                 AND json_extract(p0.data, '$.type') = 'text' \
                               ORDER BY p0.rowid ASC LIMIT 1 \
                             ) \
                             ELSE NULL \
                           END \
                    FROM session s \
                    WHERE (s.time_archived IS NULL OR s.time_archived = 0) \
                      AND (s.parent_id IS NULL OR s.parent_id = '') \
                    ORDER BY s.time_updated DESC \
                    LIMIT ?1";
    let sql_msg_only = "SELECT s.id, \
                               s.directory, \
                               s.title, \
                               s.time_created, \
                               s.time_updated, \
                               (SELECT m.time_updated FROM message m \
                                WHERE m.session_id = s.id \
                                ORDER BY m.time_created DESC, m.rowid DESC LIMIT 1), \
                               NULL, \
                               NULL \
                        FROM session s \
                        WHERE (s.time_archived IS NULL OR s.time_archived = 0) \
                          AND (s.parent_id IS NULL OR s.parent_id = '') \
                        ORDER BY s.time_updated DESC \
                        LIMIT ?1";
    let sql_primary = "SELECT id, directory, title, time_created, time_updated, NULL, NULL, NULL \
                       FROM session \
                       WHERE (time_archived IS NULL OR time_archived = 0) \
                         AND (parent_id IS NULL OR parent_id = '') \
                       ORDER BY time_updated DESC \
                       LIMIT ?1";
    let sql_fallback = "SELECT id, directory, title, time_created, time_updated, NULL, NULL, NULL \
                        FROM session \
                        ORDER BY time_updated DESC \
                        LIMIT ?1";
    let Ok(mut stmt) = conn
        .prepare(sql_rich)
        .or_else(|_| conn.prepare(sql_msg_only))
        .or_else(|_| conn.prepare(sql_primary))
        .or_else(|_| conn.prepare(sql_fallback))
    else {
        return None;
    };
    let Ok(rows) = stmt.query_map([MAX_DB_CACHE_ROWS as i64], |row| {
        let id: String = row.get(0)?;
        let directory: Option<String> = row.get(1).ok();
        let title: Option<String> = row.get(2).ok();
        let created = sqlite_value_to_ts_ms(row.get_ref(3).ok());
        let updated = sqlite_value_to_ts_ms(row.get_ref(4).ok());
        let msg_updated = sqlite_value_to_ts_ms(row.get_ref(5).ok());
        let part_updated = sqlite_value_to_ts_ms(row.get_ref(6).ok());
        let first_user_text: Option<String> = row.get(7).ok();
        Ok((
            id,
            directory,
            title,
            created,
            updated,
            msg_updated,
            part_updated,
            first_user_text,
        ))
    }) else {
        return None;
    };

    let mut out = Vec::new();
    for (id, directory, title, created, updated, msg_updated, part_updated, mut first_user_text) in
        rows.flatten()
    {
        if id.trim().is_empty() {
            continue;
        }
        let need_v2_prompt = title.as_deref().is_none_or(is_generic_placeholder_title)
            && first_user_text.as_deref().is_none_or(|s| s.trim().is_empty());
        let v2_ts = if (has_session_msg || has_session_input)
            && (msg_updated.is_none() || need_v2_prompt)
        {
            let (ts_opt, prompt_opt) = query_session_v2_activity_and_prompt(
                &conn,
                has_session_msg,
                has_session_input,
                &id,
                need_v2_prompt,
            );
            if first_user_text.is_none() {
                first_user_text = prompt_opt;
            }
            ts_opt
        } else {
            None
        };

        let cwd = directory
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(default_home_cwd);
        let derived_user_title = first_user_text
            .as_deref()
            .map(|t| first_line_truncated(t, MAX_TITLE_CHARS))
            .filter(|t| !t.is_empty());
        let label = match title.as_deref() {
            Some(raw) if !is_generic_placeholder_title(raw) => {
                let cleaned = first_line_truncated(raw, MAX_TITLE_CHARS);
                if cleaned.is_empty() {
                    derived_user_title.unwrap_or_else(|| {
                        format!("{} Session {}", engine.display_name(), short_id(&id))
                    })
                } else {
                    cleaned
                }
            }
            Some(raw) => derived_user_title.unwrap_or_else(|| {
                let cleaned = first_line_truncated(raw, MAX_TITLE_CHARS);
                if cleaned.is_empty() {
                    format!("{} Session {}", engine.display_name(), short_id(&id))
                } else {
                    cleaned
                }
            }),
            None => derived_user_title
                .unwrap_or_else(|| format!("{} Session {}", engine.display_name(), short_id(&id))),
        };
        let now = now_ms();
        let created_ms = created.unwrap_or(now);
        let updated_ms = updated
            .unwrap_or(created_ms)
            .max(msg_updated.unwrap_or(0))
            .max(part_updated.unwrap_or(0))
            .max(v2_ts.unwrap_or(0));
        out.push(DiscoveredSession {
            engine,
            external_session_id: id,
            title: label,
            cwd,
            created_at_ms: created_ms,
            updated_at_ms: updated_ms,
            source_path: Some(db_path.to_path_buf()),
        });
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    Some(out)
}

/// Evaluates whether the latest OpenCode / Kilo `message.data` (or `session_message.data`) JSON
/// payload represents an actively running / incomplete turn rather than an idle completed or errored turn.
#[allow(dead_code)]
pub(crate) fn is_opencode_message_turn_open(message_data_json: &str) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(message_data_json) else {
        return false;
    };
    if val.get("error").is_some_and(|e| !e.is_null()) {
        return false;
    }
    if val.get("aborted").and_then(Value::as_bool) == Some(true)
        || val.get("cancelled").and_then(Value::as_bool) == Some(true)
        || val.get("canceled").and_then(Value::as_bool) == Some(true)
    {
        return false;
    }

    let role = val
        .get("role")
        .or_else(|| val.get("type"))
        .and_then(Value::as_str);
    match role {
        Some("user" | "tool") => true,
        Some("assistant") => {
            if let Some(finish) = val
                .get("finish")
                .or_else(|| val.get("finishReason"))
                .or_else(|| val.get("stopReason"))
                .and_then(Value::as_str)
            {
                let low = finish.trim().to_ascii_lowercase();
                if matches!(
                    low.as_str(),
                    "tool-calls" | "tool_calls" | "tooluse" | "tool_use"
                ) {
                    return true;
                }
                if matches!(
                    low.as_str(),
                    "stop"
                        | "end_turn"
                        | "end-turn"
                        | "length"
                        | "max_tokens"
                        | "error"
                        | "aborted"
                        | "cancelled"
                        | "canceled"
                        | "content-filter"
                        | "content_filter"
                ) {
                    return false;
                }
            }
            let completed = val
                .pointer("/time/completed")
                .or_else(|| val.get("time_completed"))
                .and_then(parse_json_timestamp_ms);
            completed.is_none()
        }
        _ => false,
    }
}

#[allow(dead_code)]
fn session_v2_turn_open(
    conn: &Connection,
    has_session_msg: bool,
    has_session_input: bool,
    session_id: &str,
) -> (bool, Option<i64>) {
    if has_session_input
        && let Some(ts) = conn
            .query_row(
                "SELECT time_created FROM session_input
                 WHERE session_id = ?1 AND promoted_seq IS NULL
                 ORDER BY admitted_seq DESC, rowid DESC LIMIT 1",
                [session_id],
                |row| Ok(sqlite_value_to_ts_ms(row.get_ref(0).ok())),
            )
            .optional()
            .ok()
            .flatten()
    {
        return (true, ts);
    }

    if has_session_msg
        && let Some((msg_type, data, ts)) = conn
            .query_row(
                "SELECT type, data, COALESCE(time_updated, time_created)
                 FROM session_message
                 WHERE session_id = ?1
                 ORDER BY seq DESC, time_created DESC, rowid DESC LIMIT 1",
                [session_id],
                |row| {
                    let t: Option<String> = row.get(0).ok();
                    let d: String = row.get(1)?;
                    let ts = sqlite_value_to_ts_ms(row.get_ref(2).ok());
                    Ok((t, d, ts))
                },
            )
            .optional()
            .ok()
            .flatten()
    {
        if is_opencode_message_turn_open(&data) {
            return (true, ts);
        }
        if matches!(msg_type.as_deref(), Some("user" | "tool"))
            && serde_json::from_str::<Value>(&data)
                .ok()
                .is_none_or(|v| v.get("error").is_none_or(Value::is_null))
        {
            return (true, ts);
        }
    }

    (false, None)
}

/// Returns `true` if `session_id` in an OpenCode / Kilo SQLite database (`opencode.db` / `kilo.db`)
/// is unarchived, top-level, and currently in an open turn (or actively compacting context).
#[allow(dead_code)]
pub(crate) fn opencode_like_session_turn_open(db_path: &Path, session_id: &str) -> bool {
    let trimmed = session_id.trim();
    if trimmed.is_empty() || !db_path.is_file() {
        return false;
    }
    let Ok(conn) = open_sqlite_readonly(db_path) else {
        return false;
    };

    let sql_with_compact = "SELECT time_archived, parent_id, time_compacting \
                            FROM session WHERE id = ?1 LIMIT 1";
    let sql_basic = "SELECT time_archived, parent_id, NULL \
                     FROM session WHERE id = ?1 LIMIT 1";
    let meta = if let Ok(mut stmt) = conn
        .prepare(sql_with_compact)
        .or_else(|_| conn.prepare(sql_basic))
    {
        stmt.query_row([trimmed], |row| {
            let archived = sqlite_value_to_ts_ms(row.get_ref(0).ok());
            let parent_id: Option<String> = row.get(1).ok();
            let compacting = sqlite_value_to_ts_ms(row.get_ref(2).ok());
            Ok((archived, parent_id, compacting))
        })
        .optional()
        .ok()
        .flatten()
    } else {
        None
    };

    if let Some((archived, parent_id, compacting)) = meta {
        if archived.is_some_and(|ts| ts > 0) {
            return false;
        }
        if parent_id.as_deref().is_some_and(|p| !p.trim().is_empty()) {
            return false;
        }
        if compacting.is_some_and(|ts| ts > 0) {
            return true;
        }
    } else {
        return false;
    }

    let latest_msg: Option<String> = conn
        .query_row(
            "SELECT data FROM message \
             WHERE session_id = ?1 \
             ORDER BY time_created DESC, rowid DESC \
             LIMIT 1",
            [trimmed],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();

    if let Some(ref raw) = latest_msg {
        return is_opencode_message_turn_open(raw);
    }

    let has_session_msg = has_sqlite_table(&conn, "session_message");
    let has_session_input = has_sqlite_table(&conn, "session_input");
    if has_session_msg || has_session_input {
        return session_v2_turn_open(&conn, has_session_msg, has_session_input, trimmed).0;
    }

    false
}

/// Discovers all top-level, unarchived OpenCode / Kilo sessions in `db_path` whose turn state
/// is currently open (requires caller to pair with live OS process evidence).
#[allow(dead_code)]
pub(crate) fn discover_opencode_like_open_turn_sessions(
    db_path: &Path,
    engine: EngineKind,
) -> Vec<DiscoveredSession> {
    if !db_path.is_file() {
        return Vec::new();
    }
    let Ok(conn) = open_sqlite_readonly(db_path) else {
        return Vec::new();
    };
    let has_session_msg = has_sqlite_table(&conn, "session_message");
    let has_session_input = has_sqlite_table(&conn, "session_input");

    let sql_with_compact_and_part = "SELECT s.id, s.directory, s.title, s.time_created, s.time_updated, \
                                            s.time_compacting, \
                                            (SELECT m.data FROM message m WHERE m.session_id = s.id \
                                             ORDER BY m.time_created DESC, m.rowid DESC LIMIT 1), \
                                            (SELECT m.time_updated FROM message m WHERE m.session_id = s.id \
                                             ORDER BY m.time_created DESC, m.rowid DESC LIMIT 1), \
                                            (SELECT MAX(p.time_updated) FROM part p \
                                             WHERE p.message_id = ( \
                                                 SELECT m2.id FROM message m2 WHERE m2.session_id = s.id \
                                                 ORDER BY m2.time_created DESC, m2.rowid DESC LIMIT 1 \
                                             )) \
                                     FROM session s \
                                     WHERE (s.time_archived IS NULL OR s.time_archived = 0) \
                                       AND (s.parent_id IS NULL OR s.parent_id = '') \
                                     ORDER BY s.time_updated DESC \
                                     LIMIT 200";
    let sql_with_compact = "SELECT s.id, s.directory, s.title, s.time_created, s.time_updated, \
                                   s.time_compacting, \
                                   (SELECT m.data FROM message m WHERE m.session_id = s.id \
                                    ORDER BY m.time_created DESC, m.rowid DESC LIMIT 1), \
                                   (SELECT m.time_updated FROM message m WHERE m.session_id = s.id \
                                    ORDER BY m.time_created DESC, m.rowid DESC LIMIT 1), \
                                   NULL \
                            FROM session s \
                            WHERE (s.time_archived IS NULL OR s.time_archived = 0) \
                              AND (s.parent_id IS NULL OR s.parent_id = '') \
                            ORDER BY s.time_updated DESC \
                            LIMIT 200";
    let sql_fallback = "SELECT s.id, s.directory, s.title, s.time_created, s.time_updated, \
                               NULL, \
                               (SELECT m.data FROM message m WHERE m.session_id = s.id \
                                ORDER BY m.time_created DESC, m.rowid DESC LIMIT 1), \
                               NULL, \
                               NULL \
                        FROM session s \
                        WHERE (s.time_archived IS NULL OR s.time_archived = 0) \
                          AND (s.parent_id IS NULL OR s.parent_id = '') \
                        ORDER BY s.time_updated DESC \
                        LIMIT 200";

    let Ok(mut stmt) = conn
        .prepare(sql_with_compact_and_part)
        .or_else(|_| conn.prepare(sql_with_compact))
        .or_else(|_| conn.prepare(sql_fallback))
    else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |row| {
        let id: String = row.get(0)?;
        let directory: Option<String> = row.get(1).ok();
        let title: Option<String> = row.get(2).ok();
        let created = sqlite_value_to_ts_ms(row.get_ref(3).ok());
        let updated = sqlite_value_to_ts_ms(row.get_ref(4).ok());
        let compacting = sqlite_value_to_ts_ms(row.get_ref(5).ok());
        let latest_data: Option<String> = row.get(6).ok();
        let latest_msg_updated = sqlite_value_to_ts_ms(row.get_ref(7).ok());
        let latest_part_updated = sqlite_value_to_ts_ms(row.get_ref(8).ok());
        Ok((
            id,
            directory,
            title,
            created,
            updated,
            compacting,
            latest_data,
            latest_msg_updated,
            latest_part_updated,
        ))
    }) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    let fallback_now = now_ms();
    for (id, directory, title, created, updated, compacting, latest_data, msg_upd, part_upd) in
        rows.flatten()
    {
        if id.trim().is_empty() {
            continue;
        }
        let mut v2_ts = None;
        let is_open = if compacting.is_some_and(|ts| ts > 0) {
            true
        } else if let Some(ref data_str) = latest_data {
            is_opencode_message_turn_open(data_str)
        } else if has_session_msg || has_session_input {
            let (v2_open, ts_opt) =
                session_v2_turn_open(&conn, has_session_msg, has_session_input, &id);
            v2_ts = ts_opt;
            v2_open
        } else {
            false
        };
        if !is_open {
            continue;
        }
        let cwd = directory
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(default_home_cwd);
        let label = title
            .map(|t| first_line_truncated(&t, MAX_TITLE_CHARS))
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| format!("{} Session {}", engine.display_name(), short_id(&id)));
        let created_ms = created.unwrap_or(fallback_now);
        let updated_ms = updated
            .unwrap_or(created_ms)
            .max(msg_upd.unwrap_or(0))
            .max(part_upd.unwrap_or(0))
            .max(compacting.unwrap_or(0))
            .max(v2_ts.unwrap_or(0));
        out.push(DiscoveredSession {
            engine,
            external_session_id: id,
            title: label,
            cwd,
            created_at_ms: created_ms,
            updated_at_ms: updated_ms,
            source_path: Some(db_path.to_path_buf()),
        });
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

fn is_json_transcript_file(path: &Path) -> bool {
    if path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return true;
    }
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut head = [0u8; 16];
    let Ok(n) = f.read(&mut head) else {
        return false;
    };
    if n >= 15 && &head[..15] == b"SQLite format 3" {
        return false;
    }
    head[..n]
        .iter()
        .find(|b| !b.is_ascii_whitespace())
        .is_some_and(|b| *b == b'[' || *b == b'{')
}

pub(crate) fn load_opencode_like_history(
    db_path: &Path,
    session_id: &str,
) -> Result<Vec<DiscoveredHistoryMessage>> {
    // Kilo VS Code / Cursor extension tasks store JSON transcripts (`ui_messages.json` /
    // `api_conversation_history.json`) rather than `kilo.db`. Delegate seamlessly to `cline`.
    if is_json_transcript_file(db_path) {
        return super::cline::load_cline_history(db_path);
    }

    let conn = open_sqlite_readonly(db_path)?;

    // Load text parts in deterministic chronological order (`time_created ASC, rowid ASC`).
    let mut parts_by_msg: HashMap<String, Vec<String>> = HashMap::new();
    let part_sql_by_sess = "SELECT p.message_id, json_extract(p.data, '$.text') \
                            FROM part p \
                            WHERE p.session_id = ?1 AND json_extract(p.data, '$.type') = 'text' \
                            ORDER BY p.time_created ASC, p.rowid ASC";
    let part_sql_join = "SELECT p.message_id, json_extract(p.data, '$.text') \
                         FROM part p \
                         INNER JOIN message m ON m.id = p.message_id \
                         WHERE m.session_id = ?1 AND json_extract(p.data, '$.type') = 'text' \
                         ORDER BY p.rowid ASC";
    if let Ok(mut pstmt) = conn
        .prepare(part_sql_by_sess)
        .or_else(|_| conn.prepare(part_sql_join))
        && let Ok(prows) = pstmt.query_map([session_id], |row| {
            let mid: String = row.get(0)?;
            let txt: Option<String> = row.get(1).ok();
            Ok((mid, txt))
        })
    {
        for (mid, txt_opt) in prows.flatten() {
            if let Some(txt) = txt_opt
                && !txt.is_empty()
            {
                parts_by_msg.entry(mid).or_default().push(txt);
            }
        }
    }

    let mut out = Vec::new();
    let sql = "SELECT m.id, m.time_created, m.data \
               FROM message m \
               WHERE m.session_id = ?1 \
               ORDER BY m.time_created ASC, m.rowid ASC";
    if let Ok(mut stmt) = conn.prepare(sql)
        && let Ok(rows) = stmt.query_map([session_id], |row| {
            let id: String = row.get(0)?;
            let created = sqlite_value_to_ts_ms(row.get_ref(1).ok());
            let data_str: Option<String> = row.get(2).ok();
            Ok((id, created, data_str))
        })
    {
        for (id, created, data_str) in rows.flatten() {
            let parsed_data = data_str
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            let role = parsed_data
                .as_ref()
                .and_then(|v| v.get("role").and_then(Value::as_str));
            let role = match role {
                Some("user") => HistoryRole::User,
                Some("assistant") => HistoryRole::Assistant,
                _ => continue,
            };

            let joined_parts = parts_by_msg.remove(&id).map(|v| v.join("\n"));
            let fallback_inline = parsed_data.as_ref().and_then(|v| {
                v.get("content")
                    .and_then(extract_text_from_content_value)
                    .or_else(|| v.get("text").and_then(Value::as_str).map(ToOwned::to_owned))
            });
            let Some(text) = joined_parts.or(fallback_inline) else {
                continue;
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            out.push(DiscoveredHistoryMessage {
                id: Some(id),
                role,
                text: trimmed.to_owned(),
                timestamp_ms: created.unwrap_or_else(now_ms),
            });
        }
    }

    // Fallback to OpenCode/Kilo v2 `session_message` table when `message` has no rows for `session_id`.
    if out.is_empty()
        && has_sqlite_table(&conn, "session_message")
        && let Ok(mut sm_stmt) = conn.prepare(
            "SELECT id, type, time_created, data
             FROM session_message
             WHERE session_id = ?1
             ORDER BY seq ASC, time_created ASC, rowid ASC",
        )
        && let Ok(sm_rows) = sm_stmt.query_map([session_id], |row| {
            let id: String = row.get(0)?;
            let row_type: Option<String> = row.get(1).ok();
            let created = sqlite_value_to_ts_ms(row.get_ref(2).ok());
            let data_str: Option<String> = row.get(3).ok();
            Ok((id, row_type, created, data_str))
        })
    {
        for (id, row_type, created, data_str) in sm_rows.flatten() {
            let parsed_data = data_str
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok());
            let role_str = parsed_data
                .as_ref()
                .and_then(|v| v.get("role").and_then(Value::as_str))
                .or(row_type.as_deref());
            let role = match role_str {
                Some("user") => HistoryRole::User,
                Some("assistant") => HistoryRole::Assistant,
                _ => continue,
            };
            let Some(text) = parsed_data.as_ref().and_then(|v| {
                v.get("content")
                    .and_then(extract_text_from_content_value)
                    .or_else(|| v.get("text").and_then(Value::as_str).map(ToOwned::to_owned))
                    .or_else(|| {
                        v.get("parts")
                            .and_then(extract_text_from_content_value)
                    })
            }) else {
                continue;
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            out.push(DiscoveredHistoryMessage {
                id: Some(id),
                role,
                text: trimmed.to_owned(),
                timestamp_ms: created.unwrap_or_else(now_ms),
            });
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use rusqlite::Connection;

    use super::*;
    use crate::discovery::local::test_temp_dir;

    #[test]
    fn project_scoped_opencode_discovery_finds_older_project_sessions_past_200_other_rows() {
        let root = test_temp_dir("opencode-scoped");
        let db_path = root.join("opencode.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (
                id TEXT PRIMARY KEY,
                directory TEXT,
                title TEXT,
                time_created INTEGER,
                time_updated INTEGER,
                time_archived INTEGER,
                parent_id TEXT
            );",
        )
        .unwrap();

        // Insert 220 newer sessions in an unrelated project
        for i in 0..220i64 {
            conn.execute(
                "INSERT INTO session VALUES (?1, '/tmp/other-proj', 'Other', ?2, ?2, NULL, NULL)",
                (format!("other-{i}"), 2_000_000_000_000i64 + i),
            )
            .unwrap();
        }
        // Insert 1 older session in the target project (would be dropped if LIMIT 200 ran before filter!)
        conn.execute(
            "INSERT INTO session VALUES ('target-1', '/tmp/my-target', 'Target Session', 1700000000000, 1700000000000, NULL, NULL)",
            [],
        )
        .unwrap();
        drop(conn);

        let found = discover_opencode_sessions_in(&db_path, Some("/tmp/my-target"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].external_session_id, "target-1");
        assert_eq!(found[0].title, "Target Session");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn opencode_turn_open_state_distinguishes_streaming_tool_calls_compacting_v2_and_completed() {
        let root = test_temp_dir("opencode-turns");
        let db_path = root.join("opencode.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (
                id TEXT PRIMARY KEY,
                directory TEXT,
                title TEXT,
                time_created INTEGER,
                time_updated INTEGER,
                time_compacting INTEGER,
                time_archived INTEGER,
                parent_id TEXT
            );
            CREATE TABLE message (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL,
                data TEXT NOT NULL
            );
            CREATE TABLE part (
                id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL,
                data TEXT NOT NULL
            );
            CREATE TABLE session_input (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                prompt TEXT NOT NULL,
                delivery TEXT NOT NULL,
                admitted_seq INTEGER NOT NULL,
                promoted_seq INTEGER,
                time_created INTEGER NOT NULL
            );
            CREATE TABLE session_message (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                type TEXT NOT NULL,
                seq INTEGER,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL,
                data TEXT NOT NULL
            );",
        )
        .unwrap();

        // 1. Completed session (`finish: "stop"`, `time.completed` set) -> NOT open
        conn.execute(
            "INSERT INTO session VALUES ('s-done', '/tmp/p', 'Done', 1700000001000, 1700000002000, NULL, NULL, NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message VALUES ('m1', 's-done', 1700000001000, 1700000001000, '{\"role\":\"user\",\"time\":{\"created\":1700000001000}}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message VALUES ('m2', 's-done', 1700000002000, 1700000002000, '{\"role\":\"assistant\",\"finish\":\"stop\",\"time\":{\"created\":1700000001500,\"completed\":1700000002000}}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO part VALUES ('p2', 'm2', 's-done', 1700000001900, 1700000001900, '{\"type\":\"text\",\"text\":\"Second part\"}')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO part VALUES ('p1', 'm2', 's-done', 1700000001600, 1700000001600, '{\"type\":\"text\",\"text\":\"First part\"}')",
            [],
        )
        .unwrap();

        // 2. Streaming assistant (`time.completed` missing) -> OPEN
        conn.execute(
            "INSERT INTO session VALUES ('s-stream', '/tmp/p', 'Streaming', 1700000003000, 1700000004000, NULL, NULL, NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message VALUES ('m3', 's-stream', 1700000004000, 1700000004000, '{\"role\":\"assistant\",\"time\":{\"created\":1700000004000}}')",
            [],
        )
        .unwrap();

        // 3. Assistant mid tool-loop (`finish: "tool-calls"`) -> OPEN
        conn.execute(
            "INSERT INTO session VALUES ('s-tools', '/tmp/p', 'Tools', 1700000005000, 1700000006000, NULL, NULL, NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message VALUES ('m4', 's-tools', 1700000006000, 1700000006000, '{\"role\":\"assistant\",\"finish\":\"tool-calls\",\"time\":{\"created\":1700000005500,\"completed\":1700000006000}}')",
            [],
        )
        .unwrap();

        // 4. Subagent with open message (`parent_id` set) -> excluded from top-level open sessions
        conn.execute(
            "INSERT INTO session VALUES ('s-sub', '/tmp/p', 'Sub', 1700000007000, 1700000008000, NULL, NULL, 's-tools')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message VALUES ('m5', 's-sub', 1700000008000, 1700000008000, '{\"role\":\"user\",\"time\":{\"created\":1700000008000}}')",
            [],
        )
        .unwrap();

        // 5. v2 `session_input` / `session_message` session -> OPEN & history readable
        conn.execute(
            "INSERT INTO session VALUES ('s-v2', '/tmp/p', 'New session - 2026', 1700000009000, 1700000009000, NULL, NULL, NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session_input VALUES ('si1', 's-v2', 'Migrate v2 schema', 'immediate', 1, NULL, 1700000009500)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO session_message VALUES ('sm1', 's-v2', 'user', 1, 1700000009500, 1700000009500, '{\"role\":\"user\",\"text\":\"Migrate v2 schema\"}')",
            [],
        )
        .unwrap();
        drop(conn);

        assert!(!opencode_like_session_turn_open(&db_path, "s-done"));
        assert!(opencode_like_session_turn_open(&db_path, "s-stream"));
        assert!(opencode_like_session_turn_open(&db_path, "s-tools"));
        assert!(!opencode_like_session_turn_open(&db_path, "s-sub"));
        assert!(opencode_like_session_turn_open(&db_path, "s-v2"));

        let open_list = discover_opencode_like_open_turn_sessions(&db_path, EngineKind::Opencode);
        let open_ids: Vec<&str> = open_list
            .iter()
            .map(|s| s.external_session_id.as_str())
            .collect();
        assert_eq!(open_ids, vec!["s-v2", "s-tools", "s-stream"]);

        // Verify deterministic `time_created ASC` part concatenation and v2 history fallback
        let hist = load_opencode_like_history(&db_path, "s-done").unwrap();
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0].text, "First part\nSecond part");

        let hist_v2 = load_opencode_like_history(&db_path, "s-v2").unwrap();
        assert_eq!(hist_v2.len(), 1);
        assert_eq!(hist_v2[0].text, "Migrate v2 schema");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn wal_uncheckpointed_writes_immediately_invalidate_cache_and_enrich_title_and_timestamp() {
        let root = test_temp_dir("opencode-wal-live");
        let db_path = root.join("opencode.db");
        let writer = Connection::open(&db_path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 PRAGMA wal_autocheckpoint = 0;
                 CREATE TABLE session (
                     id TEXT PRIMARY KEY,
                     directory TEXT,
                     title TEXT,
                     time_created INTEGER,
                     time_updated INTEGER,
                     time_compacting INTEGER,
                     time_archived INTEGER,
                     parent_id TEXT
                 );
                 CREATE TABLE message (
                     id TEXT PRIMARY KEY,
                     session_id TEXT NOT NULL,
                     time_created INTEGER NOT NULL,
                     time_updated INTEGER NOT NULL,
                     data TEXT NOT NULL
                 );
                 CREATE TABLE part (
                     id TEXT PRIMARY KEY,
                     message_id TEXT NOT NULL,
                     session_id TEXT NOT NULL,
                     time_created INTEGER NOT NULL,
                     time_updated INTEGER NOT NULL,
                     data TEXT NOT NULL
                 );",
            )
            .unwrap();

        writer
            .execute(
                "INSERT INTO session VALUES ('s-wal', '/tmp/wal-proj', 'New session - 2026-12-03T10:00:00.000Z', 1700000010000, 1700000010000, NULL, NULL, NULL)",
                [],
            )
            .unwrap();

        // Populate initial cache while `writer` keeps WAL open without checkpointing.
        let initial = discover_opencode_sessions_in(&db_path, Some("/private/tmp/wal-proj"));
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].updated_at_ms, 1_700_000_010_000);
        assert!(!opencode_like_session_turn_open(&db_path, "s-wal"));

        // Commit a user prompt + streaming assistant part ONLY to `.db-wal` (leaving `session.time_updated` untouched).
        writer
            .execute(
                "INSERT INTO message VALUES ('m-u1', 's-wal', 1700000020000, 1700000020000, '{\"role\":\"user\",\"time\":{\"created\":1700000020000}}')",
                [],
            )
            .unwrap();
        writer
            .execute(
                "INSERT INTO part VALUES ('p-u1', 'm-u1', 's-wal', 1700000020000, 1700000020000, '{\"type\":\"text\",\"text\":\"Fix live WAL session detection\"}')",
                [],
            )
            .unwrap();
        writer
            .execute(
                "INSERT INTO message VALUES ('m-a1', 's-wal', 1700000021000, 1700000021000, '{\"role\":\"assistant\",\"time\":{\"created\":1700000021000}}')",
                [],
            )
            .unwrap();
        writer
            .execute(
                "INSERT INTO part VALUES ('p-a1', 'm-a1', 's-wal', 1700000021000, 1700000025500, '{\"type\":\"text\",\"text\":\"Inspecting WAL state...\"}')",
                [],
            )
            .unwrap();

        let refreshed = discover_opencode_sessions_in(&db_path, Some("/tmp/wal-proj"));
        assert_eq!(refreshed.len(), 1);
        assert_eq!(refreshed[0].title, "Fix live WAL session detection");
        assert_eq!(refreshed[0].updated_at_ms, 1_700_000_025_500);
        assert!(opencode_like_session_turn_open(&db_path, "s-wal"));

        let open_turns = discover_opencode_like_open_turn_sessions(&db_path, EngineKind::Opencode);
        assert_eq!(open_turns.len(), 1);
        assert_eq!(open_turns[0].updated_at_ms, 1_700_000_025_500);

        drop(writer);
        let _ = fs::remove_dir_all(&root);
    }
}
