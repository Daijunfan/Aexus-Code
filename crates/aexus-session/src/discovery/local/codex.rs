use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read as _};
use std::path::{Path, PathBuf};

use aexus_contract::EngineKind;
use anyhow::{Context, Result};
use serde_json::Value;

use super::codex_state::{CodexCatalog, is_subagent_source, read_catalog};
use super::{
    ArcIndexMap, CachedCodexIndex, CachedCodexRollout, CachedDirListing, CodexIndexEntry,
    DiscoveredHistoryMessage, DiscoveredSession, FileStamp, HEAD_SCAN_MAX_BYTES, HistoryRole,
    MAX_CODEX_FILES, MAX_METADATA_LINES, MAX_TITLE_CHARS, RawCodexRolloutMeta, cwd_matches_filter,
    default_home_cwd, discovery_cache, extract_text_from_content_value, file_timestamps_ms,
    first_line_truncated, make_file_stamp, now_ms, parse_json_timestamp_ms,
    refresh_top_file_stamps, short_id,
};

pub fn discover_codex_sessions_in(
    codex_home: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let index = load_codex_session_index_cached(&codex_home.join("session_index.jsonl"));
    let CodexCatalog { mut sessions, excluded } = read_catalog(codex_home, &[])
        .unwrap_or_else(|| CodexCatalog { sessions: HashMap::new(), excluded: Default::default() });
    let mut rollout_files: Vec<(PathBuf, i64, i64, FileStamp)> = Vec::new();
    collect_codex_rollout_files(&codex_home.join("sessions"), &mut rollout_files);
    rollout_files.sort_by_key(|f| std::cmp::Reverse(f.2));
    refresh_top_file_stamps(&mut rollout_files, 24);
    rollout_files.sort_by_key(|f| std::cmp::Reverse(f.2));

    // Only truncate BEFORE parsing when unfiltered; when `project_cwd` is set, filter by cwd
    // BEFORE applying `MAX_CODEX_FILES` so older project sessions are never dropped behind
    // unrelated projects!
    if project_cwd.is_none() {
        rollout_files.truncate(MAX_CODEX_FILES);
    }

    let mut legacy_count = 0;
    for (path, btime, mtime, stamp) in rollout_files {
        if let Some(id) = rollout_uuid(&path)
            && (sessions.contains_key(id) || excluded.contains(id))
        {
            continue;
        }
        let cached_opt = discovery_cache()
            .lock()
            .ok()
            .and_then(|g| g.codex_rollouts.get(&path).cloned())
            .filter(|c| c.stamp == stamp);

        let raw_meta = match cached_opt {
            Some(hit) => hit.meta,
            None => {
                let parsed = parse_codex_rollout_raw(&path, btime, mtime);
                if let Ok(mut guard) = discovery_cache().lock() {
                    guard.trim_if_needed();
                    guard.codex_rollouts.insert(
                        path,
                        CachedCodexRollout {
                            stamp,
                            meta: parsed.clone(),
                        },
                    );
                }
                parsed
            }
        };

        let Some(raw) = raw_meta else {
            continue;
        };
        if sessions.contains_key(&raw.ext_id)
            || excluded.contains(&raw.ext_id)
            || !cwd_matches_filter(&raw.cwd, project_cwd)
        {
            continue;
        }
        let idx_entry = index.get(&raw.ext_id);
        let title = idx_entry
            .and_then(|e| e.thread_name.clone())
            .or(raw.agent_nickname)
            .or(raw.first_user_msg)
            .unwrap_or_else(|| format!("Codex Session {}", short_id(&raw.ext_id)));
        let updated_at_ms = idx_entry
            .and_then(|e| e.updated_at_ms)
            .unwrap_or(raw.mtime_ms)
            .max(raw.mtime_ms);

        sessions.insert(raw.ext_id.clone(), DiscoveredSession {
            engine: EngineKind::Codex,
            external_session_id: raw.ext_id,
            title,
            cwd: raw.cwd,
            created_at_ms: raw.created_at_ms,
            updated_at_ms,
            source_path: Some(raw.source_path),
        });
        legacy_count += 1;
        if legacy_count >= MAX_CODEX_FILES {
            break;
        }
    }
    let mut results: Vec<_> = sessions.into_values()
        .filter(|s| cwd_matches_filter(&s.cwd, project_cwd))
        .collect();
    results.sort_unstable_by(|a, b| {
        b.updated_at_ms.cmp(&a.updated_at_ms)
            .then_with(|| a.external_session_id.cmp(&b.external_session_id))
    });
    results
}

fn rollout_uuid(path: &Path) -> Option<&str> {
    let name = path.file_stem()?.to_str()?;
    let id = name.get(name.len().checked_sub(36)?..)?;
    uuid::Uuid::parse_str(id).ok().map(|_| id)
}

pub(super) fn load_codex_session_index_cached(path: &Path) -> ArcIndexMap {
    let Ok(meta) = fs::metadata(path) else {
        return std::sync::Arc::new(HashMap::new());
    };
    let stamp = make_file_stamp(&meta);
    if let Ok(guard) = discovery_cache().lock()
        && let Some(cached) = guard.codex_indices.get(path)
        && cached.stamp == stamp
    {
        return std::sync::Arc::clone(&cached.entries);
    }

    let entries = std::sync::Arc::new(load_codex_session_index(path));
    if let Ok(mut guard) = discovery_cache().lock() {
        guard.trim_if_needed();
        guard.codex_indices.insert(
            path.to_path_buf(),
            CachedCodexIndex {
                stamp,
                entries: std::sync::Arc::clone(&entries),
            },
        );
    }
    entries
}

fn load_codex_session_index(path: &Path) -> HashMap<String, CodexIndexEntry> {
    let mut map = HashMap::new();
    let Ok(file) = File::open(path) else {
        return map;
    };
    let reader = BufReader::new(file);
    for line in reader.lines().map_while(Result::ok) {
        let Ok(val) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(id) = val.get("id").and_then(Value::as_str) else {
            continue;
        };
        let thread_name = val
            .get("thread_name")
            .and_then(Value::as_str)
            .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
            .filter(|s| !s.is_empty());
        let updated_at_ms = val.get("updated_at").and_then(parse_json_timestamp_ms);
        map.insert(
            id.to_owned(),
            CodexIndexEntry {
                thread_name,
                updated_at_ms,
            },
        );
    }
    map
}

fn collect_codex_rollout_files(dir: &Path, out: &mut Vec<(PathBuf, i64, i64, FileStamp)>) {
    if let Ok(dir_meta) = fs::metadata(dir) {
        let dir_mtime_ns = make_file_stamp(&dir_meta).mtime_ns;
        if let Ok(guard) = discovery_cache().lock()
            && let Some(cached) = guard.dir_listings.get(dir)
            && cached.dir_mtime_ns == dir_mtime_ns
        {
            out.extend(cached.files.iter().cloned());
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut subdirs = Vec::new();
        let mut local_files = Vec::new();
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if ft.is_dir() {
                subdirs.push(path);
            } else if ft.is_file()
                && let Some(name) = path.file_name().and_then(|s| s.to_str())
                && name.starts_with("rollout-")
                && name.ends_with(".jsonl")
                && let Ok(meta) = entry.metadata()
            {
                let (btime, mtime) = file_timestamps_ms(&meta);
                local_files.push((path, btime, mtime, make_file_stamp(&meta)));
            }
        }
        if subdirs.is_empty() {
            if let Ok(mut guard) = discovery_cache().lock() {
                guard.trim_if_needed();
                guard.dir_listings.insert(
                    dir.to_path_buf(),
                    CachedDirListing {
                        dir_mtime_ns,
                        files: local_files.clone(),
                    },
                );
            }
            out.extend(local_files);
        } else {
            out.extend(local_files);
            for sub in subdirs {
                collect_codex_rollout_files(&sub, out);
            }
        }
    }
}

fn parse_codex_rollout_raw(
    path: &Path,
    btime_ms: i64,
    mtime_ms: i64,
) -> Option<RawCodexRolloutMeta> {
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file.take(HEAD_SCAN_MAX_BYTES));

    let mut id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut agent_nickname: Option<String> = None;
    let mut first_user_msg: Option<String> = None;
    let mut created_ms: Option<i64> = None;

    for (line_idx, line) in reader.lines().map_while(Result::ok).enumerate() {
        if line_idx >= MAX_METADATA_LINES {
            break;
        }
        if !line.contains("\"event_msg\"")
            && !line.contains("\"session_meta\"")
            && !line.contains("\"response_item\"")
        {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let ev_type = ev.get("type").and_then(Value::as_str);
        let payload = ev.get("payload").unwrap_or(&Value::Null);

        match ev_type {
            Some("session_meta") => {
                let parent_id = payload
                    .get("parent_thread_id")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        payload
                            .pointer("/source/subagent/thread_spawn/parent_thread_id")
                            .and_then(Value::as_str)
                    });
                if parent_id.is_some_and(|p| !p.trim().is_empty())
                    || payload.get("source").is_some_and(|source| {
                        source.get("subagent").is_some()
                            || source.as_str().is_some_and(is_subagent_source)
                    })
                {
                    return None;
                }

                if id.is_none() {
                    id = payload
                        .get("id")
                        .or_else(|| payload.get("session_id"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                }
                if cwd.is_none() {
                    cwd = payload
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                }
                if agent_nickname.is_none() {
                    agent_nickname = payload
                        .get("agent_nickname")
                        .and_then(Value::as_str)
                        .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
                        .filter(|s| !s.is_empty());
                }
                if created_ms.is_none() {
                    created_ms = payload
                        .get("timestamp")
                        .or_else(|| ev.get("timestamp"))
                        .and_then(parse_json_timestamp_ms);
                }
                if id.is_some() && cwd.is_some() && agent_nickname.is_some() {
                    break;
                }
            }
            Some("event_msg") if first_user_msg.is_none() => {
                if let Some((HistoryRole::User, text, _)) = extract_codex_event_message(payload) {
                    let label = first_line_truncated(&text, MAX_TITLE_CHARS);
                    if !label.is_empty() {
                        first_user_msg = Some(label);
                    }
                }
            }
            Some("response_item") if first_user_msg.is_none() => {
                if payload.get("role").and_then(Value::as_str) == Some("user")
                    && let Some(text) =
                        payload.get("content").and_then(extract_text_from_content_value)
                {
                    let trimmed = text.trim();
                    if !trimmed.starts_with("# AGENTS.md")
                        && !trimmed.starts_with("<permissions")
                        && !trimmed.starts_with("<environment_context>")
                    {
                        let label = first_line_truncated(trimmed, MAX_TITLE_CHARS);
                        if !label.is_empty() {
                            first_user_msg = Some(label);
                        }
                    }
                }
            }
            _ => {}
        }

        if id.is_some() && cwd.is_some() && first_user_msg.is_some() {
            break;
        }
    }

    let ext_id = id.or_else(|| rollout_uuid(path).map(ToOwned::to_owned))?;

    Some(RawCodexRolloutMeta {
        ext_id,
        cwd: cwd.unwrap_or_else(default_home_cwd),
        agent_nickname,
        first_user_msg,
        created_at_ms: created_ms.unwrap_or(btime_ms),
        mtime_ms,
        source_path: path.to_path_buf(),
    })
}

fn extract_codex_event_message(payload: &Value) -> Option<(HistoryRole, String, Option<String>)> {
    match payload.get("type").and_then(Value::as_str) {
        Some("item_completed") => {
            let item = payload.get("item")?;
            let role = match item.get("type").and_then(Value::as_str) {
                Some("UserMessage" | "userMessage") => HistoryRole::User,
                Some("AgentMessage" | "agentMessage") => HistoryRole::Assistant,
                _ => return None,
            };
            let text = item.get("text").and_then(Value::as_str).map(str::to_owned)
                .or_else(|| item.get("content").and_then(extract_text_from_content_value))?;
            let item_id = item.get("id").and_then(Value::as_str).map(ToOwned::to_owned);
            Some((role, text, item_id))
        }
        Some("user_message") => {
            let text = payload.get("message").and_then(Value::as_str)?.to_owned();
            Some((HistoryRole::User, text, None))
        }
        Some("agent_message") => {
            let text = payload.get("message").and_then(Value::as_str)?.to_owned();
            Some((HistoryRole::Assistant, text, None))
        }
        _ => None,
    }
}

pub fn load_codex_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file =
        File::open(path).with_context(|| format!("open codex rollout {}", path.display()))?;
    let reader = BufReader::new(file);

    let mut ordered: Vec<DiscoveredHistoryMessage> = Vec::new();
    let mut id_to_idx: HashMap<String, usize> = HashMap::new();
    let mut fallback_items: Vec<DiscoveredHistoryMessage> = Vec::new();

    for line in reader.lines().map_while(Result::ok) {
        if !line.contains("\"event_msg\"") && !line.contains("\"response_item\"") {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let ev_type = ev.get("type").and_then(Value::as_str);
        let payload = ev.get("payload").unwrap_or(&Value::Null);
        let ts = ev
            .get("timestamp")
            .or_else(|| payload.get("timestamp"))
            .and_then(parse_json_timestamp_ms)
            .unwrap_or_else(now_ms);

        if ev_type == Some("event_msg") {
            let Some((role, text, item_id)) = extract_codex_event_message(payload) else {
                continue;
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let msg = DiscoveredHistoryMessage {
                id: item_id.clone(),
                role,
                text: trimmed.to_owned(),
                timestamp_ms: ts,
            };
            if let Some(key) = item_id {
                if let Some(&pos) = id_to_idx.get(&key) {
                    ordered[pos] = msg;
                } else {
                    id_to_idx.insert(key, ordered.len());
                    ordered.push(msg);
                }
            } else {
                ordered.push(msg);
            }
        } else if ev_type == Some("response_item") {
            let role = match payload.get("role").and_then(Value::as_str) {
                Some("user") => HistoryRole::User,
                Some("assistant") => HistoryRole::Assistant,
                _ => continue,
            };
            let Some(text) = payload
                .get("content")
                .and_then(extract_text_from_content_value)
            else {
                continue;
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            if role == HistoryRole::User
                && (trimmed.starts_with("# AGENTS.md")
                    || trimmed.starts_with("<permissions")
                    || trimmed.starts_with("<environment_context>"))
            {
                continue;
            }
            fallback_items.push(DiscoveredHistoryMessage {
                id: payload.get("id").and_then(Value::as_str).map(ToOwned::to_owned),
                role,
                text: trimmed.to_owned(),
                timestamp_ms: ts,
            });
        }
    }

    if ordered.is_empty() {
        Ok(fallback_items)
    } else {
        Ok(ordered)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::local::test_temp_dir;

    #[test]
    fn codex_index_and_rollout_discovery_and_history() {
        let root = test_temp_dir("codex");
        let index_line = r#"{"id":"codex-abc12345","thread_name":"Refactor Terminal Scrollback","updated_at":"2026-05-02T12:00:00Z"}"#;
        fs::write(root.join("session_index.jsonl"), format!("{index_line}\n")).unwrap();

        let day_dir = root.join("sessions").join("2026").join("05").join("02");
        fs::create_dir_all(&day_dir).unwrap();
        let rollout = day_dir.join("rollout-2026-05-02-codex-abc12345.jsonl");
        let lines = [
            r#"{"type":"session_meta","payload":{"id":"codex-abc12345","cwd":"/tmp/repo","timestamp":"2026-05-02T11:00:00Z"}}"#,
            r#"{"type":"event_msg","timestamp":"2026-05-02T11:01:00Z","payload":{"type":"item_completed","item":{"id":"m1","type":"UserMessage","content":[{"type":"text","text":"Add ring buffer"}]}}}"#,
            r#"{"type":"event_msg","timestamp":"2026-05-02T11:01:30Z","payload":{"type":"item_completed","item":{"id":"m2","type":"AgentMessage","content":[{"type":"text","text":"Implemented ring buffer."}]}}}"#,
        ]
        .join("\n");
        fs::write(&rollout, lines).unwrap();

        let found = discover_codex_sessions_in(&root, Some("/tmp/repo"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].engine, EngineKind::Codex);
        assert_eq!(found[0].external_session_id, "codex-abc12345");
        assert_eq!(found[0].title, "Refactor Terminal Scrollback");
        assert_eq!(found[0].cwd, "/tmp/repo");

        let history = load_codex_history(&rollout).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, HistoryRole::User);
        assert_eq!(history[0].text, "Add ring buffer");
        assert_eq!(history[1].role, HistoryRole::Assistant);
        assert_eq!(history[1].text, "Implemented ring buffer.");

        let _ = fs::remove_dir_all(&root);
    }
}
