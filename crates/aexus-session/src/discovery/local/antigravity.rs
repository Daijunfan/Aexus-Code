use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use aexus_contract::EngineKind;
use anyhow::{Context, Result};
use serde_json::Value;

use super::{
    CachedDbSessions, DiscoveredHistoryMessage, DiscoveredSession, HistoryRole,
    MAX_ANTIGRAVITY_ROWS, MAX_DB_CACHE_ROWS, MAX_TITLE_CHARS, MIN_VALID_EPOCH_MS,
    cwd_matches_filter, default_home_cwd, discovery_cache, first_line_truncated, make_db_stamp,
    now_ms, open_sqlite_readonly, parse_json_timestamp_ms, percent_decode, short_id,
    sqlite_value_to_ts_ms, unwrap_tag,
};

pub fn discover_antigravity_sessions_in(
    homes: &[PathBuf],
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let mut unique: HashMap<String, DiscoveredSession> = HashMap::new();

    for home in homes {
        let db_path = home.join("conversation_summaries.db");
        let Some(db_stamp) = make_db_stamp(&db_path) else {
            continue;
        };

        let cached_rows = discovery_cache()
            .lock()
            .ok()
            .and_then(|g| g.dbs.get(&db_path).cloned())
            .filter(|c| c.stamp == db_stamp);

        let all_for_home = match cached_rows {
            Some(hit) => hit.sessions,
            None => {
                let queried = query_antigravity_db_unfiltered(home, &db_path);
                if let Ok(mut guard) = discovery_cache().lock() {
                    guard.trim_if_needed();
                    guard.dbs.insert(
                        db_path,
                        CachedDbSessions {
                            stamp: db_stamp,
                            sessions: queried.clone(),
                        },
                    );
                }
                queried
            }
        };

        // Filter by `project_cwd` BEFORE capping at `MAX_ANTIGRAVITY_ROWS` so project sessions
        // are never dropped behind newer sessions from unrelated projects.
        for session in all_for_home {
            if cwd_matches_filter(&session.cwd, project_cwd) {
                let id = session.external_session_id.clone();
                if unique.get(&id).is_none_or(|existing| session.updated_at_ms > existing.updated_at_ms) {
                    unique.insert(id, session);
                }
            }
        }
    }

    let mut sessions: Vec<_> = unique.into_values().collect();
    sessions.sort_unstable_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    sessions.truncate(MAX_ANTIGRAVITY_ROWS);
    sessions
}

fn query_antigravity_db_unfiltered(home: &Path, db_path: &Path) -> Vec<DiscoveredSession> {
    let Ok(conn) = open_sqlite_readonly(db_path) else {
        return Vec::new();
    };

    let sql_with_steps = "SELECT conversation_id, title, preview, last_modified_time, workspace_uris, last_user_input_time, step_count \
                          FROM conversation_summaries \
                          WHERE parent_conversation_id = '' AND killed = 0 \
                          ORDER BY last_modified_time DESC \
                          LIMIT ?1";
    let sql_fallback = "SELECT conversation_id, title, preview, last_modified_time, workspace_uris, last_user_input_time, -1 \
                        FROM conversation_summaries \
                        WHERE parent_conversation_id = '' AND killed = 0 \
                        ORDER BY last_modified_time DESC \
                        LIMIT ?1";
    let Ok(mut stmt) = conn
        .prepare(sql_with_steps)
        .or_else(|_| conn.prepare(sql_fallback))
    else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([MAX_DB_CACHE_ROWS as i64], |row| {
        let conv_id: String = row.get(0)?;
        let title: Option<String> = row.get(1).ok();
        let preview: Option<String> = row.get(2).ok();
        let last_modified = sqlite_value_to_ts_ms(row.get_ref(3).ok());
        let workspace_uris: Option<String> = row.get(4).ok();
        let last_user_input = sqlite_value_to_ts_ms(row.get_ref(5).ok());
        let step_count: i64 = row.get(6).unwrap_or(-1);
        Ok((
            conv_id,
            title,
            preview,
            last_modified,
            workspace_uris,
            last_user_input,
            step_count,
        ))
    }) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for row in rows.flatten() {
        let (conv_id, title_raw, preview_raw, last_mod, ws_uris, last_user, step_count) = row;
        if conv_id.trim().is_empty() {
            continue;
        }

        let logs_dir = home
            .join("brain")
            .join(&conv_id)
            .join(".system_generated")
            .join("logs");
        let full_path = logs_dir.join("transcript_full.jsonl");
        let compact_path = logs_dir.join("transcript.jsonl");
        let has_transcript = full_path.is_file() || compact_path.is_file();

        let cleaned_title = title_raw
            .as_deref()
            .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
            .filter(|s| !s.is_empty());
        let cleaned_preview = preview_raw
            .as_deref()
            .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
            .filter(|s| !s.is_empty());

        if cleaned_title.is_none()
            && cleaned_preview.is_none()
            && !has_transcript
            && step_count <= 0
        {
            continue;
        }

        let cwd = ws_uris
            .as_deref()
            .and_then(parse_antigravity_workspace_cwd)
            .unwrap_or_else(default_home_cwd);

        let title_candidate = cleaned_title
            .or(cleaned_preview)
            .unwrap_or_else(|| format!("Antigravity Session {}", short_id(&conv_id)));

        let updated_at_ms = last_mod
            .filter(|&t| t > MIN_VALID_EPOCH_MS)
            .or_else(|| last_user.filter(|&t| t > MIN_VALID_EPOCH_MS))
            .unwrap_or_else(now_ms);

        let source_path = if full_path.is_file() {
            Some(full_path)
        } else {
            Some(compact_path)
        };

        out.push(DiscoveredSession {
            engine: EngineKind::Antigravity,
            external_session_id: conv_id,
            title: title_candidate,
            cwd,
            created_at_ms: updated_at_ms,
            updated_at_ms,
            source_path,
        });
    }
    out
}

fn parse_antigravity_workspace_cwd(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) {
        for item in arr {
            if let Some(uri) = item.as_str()
                && let Some(path) = file_uri_to_path(uri)
            {
                return Some(path);
            }
        }
    }
    file_uri_to_path(trimmed)
}

fn file_uri_to_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("file://") {
        let no_host = rest.strip_prefix("localhost").unwrap_or(rest);
        let path_part = no_host
            .split(['?', '#'])
            .next()
            .unwrap_or(no_host);
        let mut decoded = percent_decode(path_part);
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
            decoded.remove(0);
        }
        if !decoded.is_empty() {
            return Some(decoded);
        }
    } else if trimmed.starts_with('/')
        || (trimmed.as_bytes().len() >= 2
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':')
    {
        return Some(trimmed.to_owned());
    }
    None
}

fn extract_antigravity_home_and_conv_id(path: &Path) -> Option<(PathBuf, String)> {
    let comps: Vec<&std::ffi::OsStr> = path.iter().collect();
    for i in 0..comps.len().saturating_sub(1) {
        if comps[i] == "brain" {
            let conv_id = comps[i + 1].to_str()?.trim();
            if conv_id.is_empty() {
                return None;
            }
            let mut home = PathBuf::new();
            for c in &comps[..i] {
                home.push(c);
            }
            if !home.as_os_str().is_empty() {
                return Some((home, conv_id.to_owned()));
            }
        }
    }
    None
}

fn load_antigravity_history_from_sqlite(
    home: &Path,
    conv_id: &str,
) -> Vec<DiscoveredHistoryMessage> {
    let db_path = home.join("conversation_summaries.db");
    let Ok(conn) = open_sqlite_readonly(&db_path) else {
        return Vec::new();
    };

    let mut messages = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT chunk_index, user_body, agent_body, last_modified_time \
         FROM conversations_fts \
         WHERE conversation_id = ?1 \
         ORDER BY chunk_index ASC",
    ) && let Ok(rows) = stmt.query_map([conv_id], |row| {
        let chunk_idx: i64 = row.get(0).unwrap_or(0);
        let user_body: String = row.get(1).unwrap_or_default();
        let agent_body: String = row.get(2).unwrap_or_default();
        let ts = sqlite_value_to_ts_ms(row.get_ref(3).ok()).unwrap_or_else(now_ms);
        Ok((chunk_idx, user_body, agent_body, ts))
    }) {
        for (chunk_idx, user_body, agent_body, ts) in rows.flatten() {
            let u = user_body.trim();
            if !u.is_empty() {
                let cleaned_u = unwrap_tag(u, "USER_REQUEST").unwrap_or(u).trim();
                if !cleaned_u.is_empty() {
                    messages.push(DiscoveredHistoryMessage {
                        id: Some(format!("fts-{chunk_idx}-u")),
                        role: HistoryRole::User,
                        text: cleaned_u.to_owned(),
                        timestamp_ms: ts,
                    });
                }
            }
            let a = agent_body.trim();
            if !a.is_empty() {
                messages.push(DiscoveredHistoryMessage {
                    id: Some(format!("fts-{chunk_idx}-a")),
                    role: HistoryRole::Assistant,
                    text: a.to_owned(),
                    timestamp_ms: ts,
                });
            }
        }
    }

    if !messages.is_empty() {
        return messages;
    }

    if let Ok(mut stmt) = conn.prepare(
        "SELECT preview, last_modified_time FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1",
    ) && let Ok((preview, ts)) = stmt.query_row([conv_id], |row| {
        let preview: String = row.get(0).unwrap_or_default();
        let ts = sqlite_value_to_ts_ms(row.get_ref(1).ok()).unwrap_or_else(now_ms);
        Ok((preview, ts))
    }) {
        let trimmed = preview.trim();
        if !trimmed.is_empty() {
            messages.push(DiscoveredHistoryMessage {
                id: Some("summary-preview".to_owned()),
                role: HistoryRole::User,
                text: trimmed.to_owned(),
                timestamp_ms: ts,
            });
        }
    }

    messages
}

pub fn load_antigravity_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let mut messages = Vec::new();
    let candidate_path = if path.is_file() {
        Some(path.to_path_buf())
    } else if let Some(parent) = path.parent() {
        let full = parent.join("transcript_full.jsonl");
        let compact = parent.join("transcript.jsonl");
        if full.is_file() {
            Some(full)
        } else if compact.is_file() {
            Some(compact)
        } else {
            None
        }
    } else {
        None
    };

    if let Some(ref file_path) = candidate_path
        && let Ok(file) = File::open(file_path)
    {
        let mut reader = BufReader::new(file);
        let mut line = String::new();

        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            if !line.contains("\"USER_INPUT\"") && !line.contains("\"PLANNER_RESPONSE\"") {
                continue;
            }
            let Ok(step) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let step_type = step.get("type").and_then(Value::as_str);
            let ts = step
                .get("created_at")
                .and_then(parse_json_timestamp_ms)
                .unwrap_or_else(now_ms);
            let id = step
                .get("step_index")
                .and_then(Value::as_u64)
                .map(|n| format!("step-{n}"));

            match step_type {
                Some("USER_INPUT") => {
                    if step.get("source").and_then(Value::as_str) != Some("USER_EXPLICIT") {
                        continue;
                    }
                    let Some(raw) = step.get("content").and_then(Value::as_str) else {
                        continue;
                    };
                    let text = unwrap_tag(raw, "USER_REQUEST")
                        .unwrap_or(raw)
                        .trim()
                        .to_owned();
                    if !text.is_empty() {
                        messages.push(DiscoveredHistoryMessage {
                            id,
                            role: HistoryRole::User,
                            text,
                            timestamp_ms: ts,
                        });
                    }
                }
                Some("PLANNER_RESPONSE") => {
                    let Some(raw) = step.get("content").and_then(Value::as_str) else {
                        continue;
                    };
                    let text = raw.trim();
                    if !text.is_empty() {
                        messages.push(DiscoveredHistoryMessage {
                            id,
                            role: HistoryRole::Assistant,
                            text: text.to_owned(),
                            timestamp_ms: ts,
                        });
                    }
                }
                _ => {}
            }
        }
    }

    if messages.is_empty()
        && let Some((home, conv_id)) = extract_antigravity_home_and_conv_id(path)
    {
        messages = load_antigravity_history_from_sqlite(&home, &conv_id);
    }

    if messages.is_empty() && candidate_path.is_none() {
        if let Some((home, _)) = extract_antigravity_home_and_conv_id(path)
            && home.join("conversation_summaries.db").is_file()
        {
            return Ok(messages);
        }
        let _ = File::open(path)
            .with_context(|| format!("open antigravity transcript {}", path.display()))?;
    }

    Ok(messages)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use rusqlite::Connection;

    use super::*;
    use crate::discovery::local::test_temp_dir;

    #[test]
    fn antigravity_sqlite_and_transcript_discovery() {
        let root = test_temp_dir("agy");
        let db_path = root.join("conversation_summaries.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                preview TEXT,
                last_modified_time TEXT,
                workspace_uris TEXT,
                parent_conversation_id TEXT,
                killed INTEGER,
                last_user_input_time TEXT
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, '', 0, ?6)",
            (
                "conv-agy-001",
                "Local Session Discovery",
                "preview text",
                "2026-05-03T08:00:00Z",
                r#"["file:///Users/djf/develop/CS/Aexus%20Code"]"#,
                "2026-05-03T07:59:00Z",
            ),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-sub', 'Sub', '', '2026-05-03T08:01:00Z', '[]', 'conv-agy-001', 0, '')",
            [],
        )
        .unwrap();
        drop(conn);

        let logs_dir = root
            .join("brain")
            .join("conv-agy-001")
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&logs_dir).unwrap();
        let transcript = logs_dir.join("transcript.jsonl");
        let lines = [
            r#"{"step_index":1,"type":"USER_INPUT","source":"USER_EXPLICIT","created_at":"2026-05-03T07:59:00Z","content":"prefix <USER_REQUEST>Build discovery</USER_REQUEST> suffix"}"#,
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","source":"MODEL","created_at":"2026-05-03T08:00:00Z","content":"All 8 engines implemented."}"#,
        ]
        .join("\n");
        fs::write(&transcript, lines).unwrap();

        let found = discover_antigravity_sessions_in(std::slice::from_ref(&root), None);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].engine, EngineKind::Antigravity);
        assert_eq!(found[0].external_session_id, "conv-agy-001");
        assert_eq!(found[0].title, "Local Session Discovery");
        assert_eq!(found[0].cwd, "/Users/djf/develop/CS/Aexus Code");

        let history = load_antigravity_history(&transcript).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, HistoryRole::User);
        assert_eq!(history[0].text, "Build discovery");
        assert_eq!(history[1].role, HistoryRole::Assistant);
        assert_eq!(history[1].text, "All 8 engines implemented.");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn antigravity_filters_zero_step_phantoms_hydrates_fts_and_sanitizes_titles() {
        let root = test_temp_dir("agy-fts");
        let db_path = root.join("conversation_summaries.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                preview TEXT NOT NULL DEFAULT '',
                step_count INTEGER NOT NULL DEFAULT 0,
                last_modified_time TEXT,
                workspace_uris TEXT,
                parent_conversation_id TEXT NOT NULL DEFAULT '',
                killed INTEGER NOT NULL DEFAULT 0,
                last_user_input_time TEXT
            );
            CREATE TABLE conversations_fts (
                conversation_id TEXT,
                chunk_index INTEGER,
                last_modified_time TEXT,
                user_body TEXT,
                agent_body TEXT
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('fefffdc-phantom', '', '', 0, '2026-11-30T10:00:00Z', '[\"file:///tmp/ws\"]', '', 0, '')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('real-fts-001', 'Refactor Focus UX', 'preview', 4, '2026-11-30T11:00:00Z', '[\"file:///tmp/ws\"]', '', 0, '2026-11-30T10:59:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversations_fts VALUES ('real-fts-001', 0, '2026-11-30T11:00:00Z', 'Implement Focus mode', 'Done implementing Focus mode.')",
            [],
        )
        .unwrap();
        drop(conn);

        let discovered =
            discover_antigravity_sessions_in(std::slice::from_ref(&root), Some("/tmp/ws"));
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0].external_session_id, "real-fts-001");
        assert_eq!(discovered[0].title, "Refactor Focus UX");

        let history = load_antigravity_history(discovered[0].source_path.as_deref().unwrap())
            .expect("FTS fallback must hydrate history when transcript.jsonl is absent");
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, HistoryRole::User);
        assert_eq!(history[0].text, "Implement Focus mode");
        assert_eq!(history[1].role, HistoryRole::Assistant);
        assert_eq!(history[1].text, "Done implementing Focus mode.");

        let ticket = "[系统提示词: 此消息是来自Agent {agent_l1_6efa4221}的Ticket]\nticket_id: tk_777 | task_id: tsk_1\ntask_title: 问候：欢迎加入 AI 研发中心\nsummary: 你好";
        assert_eq!(
            first_line_truncated(ticket, MAX_TITLE_CHARS),
            "问候：欢迎加入 AI 研发中心"
        );
        let xml_wrapped = "<system-reminder>ignore me</system-reminder>\n<USER_REQUEST>Fix Agent Window</USER_REQUEST>";
        assert_eq!(
            first_line_truncated(xml_wrapped, MAX_TITLE_CHARS),
            "Fix Agent Window"
        );

        assert_eq!(
            file_uri_to_path("file:///C:/Users/djf/Aexus%20Code?windowId=1#main"),
            Some("C:/Users/djf/Aexus Code".to_owned())
        );
        let _ = fs::remove_dir_all(&root);
    }
}
