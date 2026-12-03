use std::path::Path;

use aexus_contract::EngineKind;
use anyhow::Result;
use serde_json::Value;

use super::{
    CachedDbSessions, DiscoveredHistoryMessage, DiscoveredSession, HistoryRole, MAX_DB_CACHE_ROWS,
    MAX_OPENCODE_ROWS, MAX_TITLE_CHARS, cwd_matches_filter, default_home_cwd, discovery_cache,
    first_line_truncated, make_db_stamp, now_ms, open_sqlite_readonly, short_id,
    sqlite_value_to_ts_ms,
};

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
    let Some(db_stamp) = make_db_stamp(db_path) else {
        return Vec::new();
    };

    let cached_rows = discovery_cache()
        .lock()
        .ok()
        .and_then(|g| g.dbs.get(db_path).cloned())
        .filter(|c| c.stamp == db_stamp);

    let all_rows = match cached_rows {
        Some(hit) => hit.sessions,
        None => {
            let queried = query_opencode_like_db_unfiltered(db_path, engine);
            if let Ok(mut guard) = discovery_cache().lock() {
                guard.trim_if_needed();
                guard.dbs.insert(
                    db_path.to_path_buf(),
                    CachedDbSessions {
                        stamp: db_stamp,
                        sessions: queried.clone(),
                    },
                );
            }
            queried
        }
    };

    // Filter by `project_cwd` BEFORE capping at `MAX_OPENCODE_ROWS` so older sessions for the
    // selected project are never dropped behind >200 sessions from unrelated projects!
    all_rows
        .into_iter()
        .filter(|s| cwd_matches_filter(&s.cwd, project_cwd))
        .take(MAX_OPENCODE_ROWS)
        .collect()
}

fn query_opencode_like_db_unfiltered(
    db_path: &Path,
    engine: EngineKind,
) -> Vec<DiscoveredSession> {
    let Ok(conn) = open_sqlite_readonly(db_path) else {
        return Vec::new();
    };
    let sql = "SELECT id, directory, title, time_created, time_updated \
               FROM session \
               WHERE time_archived IS NULL AND parent_id IS NULL \
               ORDER BY time_updated DESC \
               LIMIT ?1";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([MAX_DB_CACHE_ROWS as i64], |row| {
        let id: String = row.get(0)?;
        let directory: Option<String> = row.get(1).ok();
        let title: Option<String> = row.get(2).ok();
        let created = sqlite_value_to_ts_ms(row.get_ref(3).ok());
        let updated = sqlite_value_to_ts_ms(row.get_ref(4).ok());
        Ok((id, directory, title, created, updated))
    }) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for (id, directory, title, created, updated) in rows.flatten() {
        if id.trim().is_empty() {
            continue;
        }
        let cwd = directory
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(default_home_cwd);
        let label = title
            .map(|t| first_line_truncated(&t, MAX_TITLE_CHARS))
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| format!("{} Session {}", engine.display_name(), short_id(&id)));
        let now = now_ms();
        let created_ms = created.unwrap_or(now);
        let updated_ms = updated.unwrap_or(created_ms);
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
    out
}

pub(crate) fn load_opencode_like_history(
    db_path: &Path,
    session_id: &str,
) -> Result<Vec<DiscoveredHistoryMessage>> {
    let conn = open_sqlite_readonly(db_path)?;
    let sql = "SELECT m.id, m.time_created, m.data, \
                      (SELECT group_concat(json_extract(p.data, '$.text'), char(10)) \
                       FROM part p WHERE p.message_id = m.id AND json_extract(p.data, '$.type') = 'text') \
               FROM message m \
               WHERE m.session_id = ?1 \
               ORDER BY m.time_created ASC";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Ok(Vec::new());
    };
    let Ok(rows) = stmt.query_map([session_id], |row| {
        let id: String = row.get(0)?;
        let created = sqlite_value_to_ts_ms(row.get_ref(1).ok());
        let data_str: Option<String> = row.get(2).ok();
        let text: Option<String> = row.get(3).ok();
        Ok((id, created, data_str, text))
    }) else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    for (id, created, data_str, text_opt) in rows.flatten() {
        let role = data_str
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .and_then(|v| {
                v.get("role")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            });
        let role = match role.as_deref() {
            Some("user") => HistoryRole::User,
            Some("assistant") => HistoryRole::Assistant,
            _ => continue,
        };
        let Some(text) = text_opt else {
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
}
