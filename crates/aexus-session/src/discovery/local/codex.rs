use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read as _, Seek as _, SeekFrom};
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
    refresh_top_file_stamps, short_id, unwrap_tag,
};

pub fn discover_codex_sessions_in(
    codex_home: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let index = load_codex_session_index_cached(&codex_home.join("session_index.jsonl"));
    let CodexCatalog {
        mut sessions,
        excluded,
    } = read_catalog(codex_home, &[]).unwrap_or_else(|| CodexCatalog {
        sessions: HashMap::new(),
        excluded: Default::default(),
    });
    let mut rollout_files: Vec<(PathBuf, i64, i64, FileStamp)> = Vec::new();
    collect_codex_rollout_files(&codex_home.join("sessions"), &mut rollout_files);
    rollout_files.sort_by_key(|f| std::cmp::Reverse(f.2));
    refresh_top_file_stamps(&mut rollout_files, 64);
    rollout_files.sort_by_key(|f| std::cmp::Reverse(f.2));

    // Only truncate BEFORE parsing when unfiltered; when `project_cwd` is set, filter by cwd
    // BEFORE applying `MAX_CODEX_FILES` so older project sessions are never dropped behind
    // unrelated projects!
    if project_cwd.is_none() {
        rollout_files.truncate(MAX_CODEX_FILES);
    }

    let mut legacy_count = 0;
    for (path, btime, mtime, stamp) in rollout_files {
        if let Some(id) = rollout_uuid(&path) {
            if excluded.contains(id) {
                continue;
            }
            if let Some(existing) = sessions.get_mut(id) {
                // Keep catalog-backed threads synchronized with newer rollout files on disk
                // (including compound `<thread_id>_<fork_id>.jsonl` continuation rollouts and
                // unprojected active writes).
                let replace_source = match existing.source_path.as_deref() {
                    None => true,
                    Some(cur_path) if cur_path == path.as_path() => false,
                    Some(cur_path) => match fs::metadata(cur_path) {
                        Ok(cur_meta) => mtime > file_timestamps_ms(&cur_meta).1,
                        Err(_) => true,
                    },
                };
                if replace_source {
                    existing.source_path = Some(path.clone());
                }
                if mtime > existing.updated_at_ms {
                    existing.updated_at_ms = mtime;
                }
                if is_generic_codex_title(&existing.title, id)
                    && let Some(raw) = load_codex_rollout_meta_cached(&path, btime, mtime, stamp)
                    && let Some(better) = raw.agent_nickname.or(raw.first_user_msg)
                {
                    existing.title = better;
                }
                continue;
            }
        }

        let Some(raw) = load_codex_rollout_meta_cached(&path, btime, mtime, stamp) else {
            continue;
        };
        if excluded.contains(&raw.ext_id) {
            continue;
        }
        if let Some(existing) = sessions.get_mut(&raw.ext_id) {
            let replace_source = match existing.source_path.as_deref() {
                None => true,
                Some(cur_path) if cur_path == raw.source_path.as_path() => false,
                Some(cur_path) => match fs::metadata(cur_path) {
                    Ok(cur_meta) => raw.mtime_ms > file_timestamps_ms(&cur_meta).1,
                    Err(_) => true,
                },
            };
            if replace_source {
                existing.source_path = Some(raw.source_path);
            }
            if raw.mtime_ms > existing.updated_at_ms {
                existing.updated_at_ms = raw.mtime_ms;
            }
            if is_generic_codex_title(&existing.title, &raw.ext_id)
                && let Some(better) = raw.agent_nickname.or(raw.first_user_msg)
            {
                existing.title = better;
            }
            continue;
        }
        if !cwd_matches_filter(&raw.cwd, project_cwd) {
            continue;
        }
        let idx_entry = index.get(&raw.ext_id);
        let title = idx_entry
            .and_then(|e| e.thread_name.as_deref())
            .and_then(clean_codex_title)
            .or(raw.agent_nickname)
            .or(raw.first_user_msg)
            .unwrap_or_else(|| format!("Codex Session {}", short_id(&raw.ext_id)));
        let updated_at_ms = idx_entry
            .and_then(|e| e.updated_at_ms)
            .unwrap_or(raw.mtime_ms)
            .max(raw.mtime_ms);

        sessions.insert(
            raw.ext_id.clone(),
            DiscoveredSession {
                engine: EngineKind::Codex,
                external_session_id: raw.ext_id,
                title,
                cwd: raw.cwd,
                created_at_ms: raw.created_at_ms,
                updated_at_ms,
                source_path: Some(raw.source_path),
            },
        );
        legacy_count += 1;
        if legacy_count >= MAX_CODEX_FILES {
            break;
        }
    }
    let mut results: Vec<_> = sessions
        .into_values()
        .filter(|s| cwd_matches_filter(&s.cwd, project_cwd))
        .collect();
    results.sort_unstable_by(|a, b| {
        b.updated_at_ms
            .cmp(&a.updated_at_ms)
            .then_with(|| a.external_session_id.cmp(&b.external_session_id))
    });
    results
}

fn load_codex_rollout_meta_cached(
    path: &Path,
    btime: i64,
    mtime: i64,
    stamp: FileStamp,
) -> Option<RawCodexRolloutMeta> {
    let cached_opt = discovery_cache()
        .lock()
        .ok()
        .and_then(|g| g.codex_rollouts.get(path).cloned())
        .filter(|c| c.stamp == stamp);

    match cached_opt {
        Some(hit) => hit.meta,
        None => {
            let parsed = parse_codex_rollout_raw(path, btime, mtime);
            if let Ok(mut guard) = discovery_cache().lock() {
                guard.trim_if_needed();
                guard.codex_rollouts.insert(
                    path.to_path_buf(),
                    CachedCodexRollout {
                        stamp,
                        meta: parsed.clone(),
                    },
                );
            }
            parsed
        }
    }
}

pub(super) fn is_generic_codex_title(title: &str, ext_id: &str) -> bool {
    let trimmed = title.trim();
    trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("new thread")
        || trimmed.eq_ignore_ascii_case("untitled")
        || trimmed == format!("Codex Session {}", short_id(ext_id))
}

pub(super) fn strip_codex_xml_block_any_attrs(input: &str, tag: &str) -> String {
    let open_prefix = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = input.to_owned();
    let mut search_from = 0usize;
    while let Some(rel) = out[search_from..].find(&open_prefix) {
        let start = search_from + rel;
        let after_name = start + open_prefix.len();
        let valid_boundary = matches!(
            out.as_bytes().get(after_name).copied(),
            Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')
        );
        if !valid_boundary {
            search_from = after_name;
            continue;
        }
        if let Some(rel_close) = out[after_name..].find(&close) {
            let end = after_name + rel_close + close.len();
            out.replace_range(start..end, "\n");
            search_from = start;
        } else {
            out.truncate(start);
            break;
        }
    }
    out
}

/// Cleans injected Codex harness/environment blocks from a user message while preserving real prompt text.
pub(super) fn clean_codex_user_text(raw: &str) -> String {
    let trimmed_raw = raw.trim();
    if trimmed_raw.is_empty()
        || trimmed_raw.starts_with("# AGENTS.md")
        || trimmed_raw.starts_with("[Request interrupted")
    {
        return String::new();
    }

    let base = unwrap_tag(trimmed_raw, "USER_REQUEST").unwrap_or(trimmed_raw);
    let mut cleaned = base.to_owned();
    for tag in [
        "environment_context",
        "permissions",
        "user_instructions",
        "INSTRUCTIONS",
        "collaboration_mode",
        "subagent_notification",
        "turn_aborted",
        "system-reminder",
        "CONTEXT_SUMMARY",
        "ide_opened_file",
        "ide_selection",
    ] {
        cleaned = strip_codex_xml_block_any_attrs(&cleaned, tag);
    }

    let trimmed = cleaned.trim();
    if trimmed.is_empty()
        || trimmed.starts_with("# AGENTS.md")
        || trimmed.starts_with("<permissions")
        || trimmed.starts_with("<environment_context>")
        || trimmed.starts_with("<user_instructions>")
        || trimmed.starts_with("<turn_aborted>")
    {
        return String::new();
    }
    trimmed.to_owned()
}

/// Normalizes a Codex thread title candidate, stripping environment blocks, role-init headers,
/// attachment footers, and leading `/goal ` command prefixes.
pub(super) fn clean_codex_title(raw: &str) -> Option<String> {
    let cleaned = clean_codex_user_text(raw);
    if cleaned.is_empty() {
        return None;
    }

    if cleaned.starts_with("[AEXUS_ADE_ROLE_INITIALIZATION]") {
        for marker in ["User request:", "Task:", "Goal:"] {
            if let Some(idx) = cleaned.find(marker) {
                let rest = cleaned[idx + marker.len()..].trim();
                let line = first_line_truncated(rest, MAX_TITLE_CHARS);
                if !line.is_empty() {
                    return Some(line);
                }
            }
        }
        return None;
    }

    for raw_line in cleaned.lines() {
        let mut line = raw_line.trim();
        if line.is_empty()
            || line.starts_with("Referenced image files:")
            || line.starts_with("- [Image #")
        {
            continue;
        }
        if let Some(rest) = line.strip_prefix("/goal").map(str::trim_start)
            && !rest.is_empty()
        {
            line = rest;
        }
        let truncated = first_line_truncated(line, MAX_TITLE_CHARS);
        if !truncated.is_empty() {
            return Some(truncated);
        }
    }
    None
}

pub(super) fn rollout_uuid(path: &Path) -> Option<&str> {
    let name = path.file_stem()?.to_str()?;
    let mut current = name;
    let mut matched = current.get(current.len().checked_sub(36)?..)?;
    uuid::Uuid::parse_str(matched).ok()?;

    // Handle compound rollout stems such as
    // `rollout-2026-12-02T15-59-44-<thread_uuid>_<fork_or_turn_uuid>` by walking left across
    // `_<uuid>` suffixes when the preceding segment also ends with a valid 36-char UUID.
    while let Some(prefix) = current
        .strip_suffix(matched)
        .and_then(|before| before.strip_suffix('_'))
    {
        if let Some(start) = prefix.len().checked_sub(36)
            && let Some(prev_id) = prefix.get(start..)
            && uuid::Uuid::parse_str(prev_id).is_ok()
        {
            matched = prev_id;
            current = prefix;
        } else {
            break;
        }
    }

    Some(matched)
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
            .and_then(clean_codex_title);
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
            && cached.cached_at.elapsed() < std::time::Duration::from_millis(2500)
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
                        cached_at: std::time::Instant::now(),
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
    let mut reader = BufReader::new(file.take(HEAD_SCAN_MAX_BYTES));

    let mut id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut agent_nickname: Option<String> = None;
    let mut first_user_msg: Option<String> = None;
    let mut created_ms: Option<i64> = None;

    let mut raw_line = Vec::new();
    let mut line_idx = 0usize;
    while reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
        if line_idx >= MAX_METADATA_LINES {
            break;
        }
        line_idx += 1;
        let line = String::from_utf8_lossy(&raw_line);
        if !line.contains("\"event_msg\"")
            && !line.contains("\"session_meta\"")
            && !line.contains("\"response_item\"")
        {
            raw_line.clear();
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            raw_line.clear();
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
                let thread_src = payload.get("thread_source").and_then(Value::as_str);
                if parent_id.is_some_and(|p| !p.trim().is_empty())
                    || thread_src.is_some_and(is_subagent_source)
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
                        .and_then(clean_codex_title);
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
                if let Some((HistoryRole::User, text, _)) = extract_codex_event_message(payload)
                    && let Some(label) = clean_codex_title(&text)
                {
                    first_user_msg = Some(label);
                }
            }
            Some("response_item") if first_user_msg.is_none() => {
                if payload.get("role").and_then(Value::as_str) == Some("user")
                    && let Some(text) =
                        payload.get("content").and_then(extract_text_from_content_value)
                    && let Some(label) = clean_codex_title(&text)
                {
                    first_user_msg = Some(label);
                }
            }
            _ => {}
        }

        raw_line.clear();
        if id.is_some() && cwd.is_some() && first_user_msg.is_some() {
            break;
        }
    }

    // Prefer compound stem `<thread_uuid>` when present so `<thread_uuid>_<fork_uuid>` rollouts
    // always unify with their parent thread catalog entry.
    let ext_id = rollout_uuid(path)
        .map(ToOwned::to_owned)
        .or(id)?;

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
            let text = item
                .get("text")
                .and_then(Value::as_str)
                .map(str::to_owned)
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
    let mut reader = BufReader::new(file);

    let mut ordered: Vec<(usize, DiscoveredHistoryMessage)> = Vec::new();
    let mut id_to_idx: HashMap<String, usize> = HashMap::new();
    let mut fallback_items: Vec<(usize, DiscoveredHistoryMessage)> = Vec::new();

    let mut raw_line = Vec::new();
    let mut seq = 0usize;
    while reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
        let cur_seq = seq;
        seq += 1;
        let line = String::from_utf8_lossy(&raw_line);
        if !line.contains("\"event_msg\"") && !line.contains("\"response_item\"") {
            raw_line.clear();
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            raw_line.clear();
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
            let Some((role, raw_text, item_id)) = extract_codex_event_message(payload) else {
                raw_line.clear();
                continue;
            };
            let cleaned = if role == HistoryRole::User {
                clean_codex_user_text(&raw_text)
            } else {
                raw_text.trim().to_owned()
            };
            if cleaned.is_empty() {
                raw_line.clear();
                continue;
            }
            let msg = DiscoveredHistoryMessage {
                id: item_id.clone(),
                role,
                text: cleaned,
                timestamp_ms: ts,
            };
            if let Some(key) = item_id {
                if let Some(&pos) = id_to_idx.get(&key) {
                    ordered[pos] = (cur_seq, msg);
                } else {
                    id_to_idx.insert(key, ordered.len());
                    ordered.push((cur_seq, msg));
                }
            } else {
                ordered.push((cur_seq, msg));
            }
        } else if ev_type == Some("response_item") {
            let role = match payload.get("role").and_then(Value::as_str) {
                Some("user") => HistoryRole::User,
                Some("assistant") => HistoryRole::Assistant,
                _ => {
                    raw_line.clear();
                    continue;
                }
            };
            let Some(raw_text) = payload
                .get("content")
                .and_then(extract_text_from_content_value)
            else {
                raw_line.clear();
                continue;
            };
            let cleaned = if role == HistoryRole::User {
                clean_codex_user_text(&raw_text)
            } else {
                raw_text.trim().to_owned()
            };
            if cleaned.is_empty() {
                raw_line.clear();
                continue;
            }
            fallback_items.push((
                cur_seq,
                DiscoveredHistoryMessage {
                    id: payload.get("id").and_then(Value::as_str).map(ToOwned::to_owned),
                    role,
                    text: cleaned,
                    timestamp_ms: ts,
                },
            ));
        }
        raw_line.clear();
    }

    if ordered.is_empty() {
        return Ok(fallback_items.into_iter().map(|(_, m)| m).collect());
    }

    // Supplement any in-flight trailing `response_item` user/assistant messages written AFTER the
    // last `event_msg` (`item_completed`) when a turn is actively running.
    let last_ordered_seq = ordered.last().map(|(s, _)| *s).unwrap_or(0);
    let mut out: Vec<DiscoveredHistoryMessage> = ordered.into_iter().map(|(_, m)| m).collect();
    for (f_seq, f_msg) in fallback_items {
        if f_seq > last_ordered_seq
            && out
                .last()
                .is_none_or(|prev| prev.role != f_msg.role || prev.text != f_msg.text)
        {
            out.push(f_msg);
        }
    }
    Ok(out)
}

/// Evaluates the tail of a Codex `rollout-*.jsonl` file to determine whether a turn is currently
/// in progress (as opposed to an untouched open panel or a turn closed by `task_complete` /
/// `turn_aborted` / `turn_failed` / `error`, even when trailing `item_completed`, `token_count`,
/// or `thread_settings_applied` records follow completion, or when tool outputs exceed 128 KiB).
pub(crate) fn codex_rollout_turn_open(path: &Path) -> bool {
    const TAIL_WINDOWS: [u64; 3] = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024];

    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    let file_len = meta.len();
    if file_len == 0 {
        return false;
    }

    for window in TAIL_WINDOWS {
        let seek_offset = file_len.saturating_sub(window);
        let Some((turn_open, saw_turn_event)) = scan_codex_tail_window(&mut file, seek_offset)
        else {
            return false;
        };
        if saw_turn_event || seek_offset == 0 {
            return turn_open;
        }
    }

    false
}

fn scan_codex_tail_window(file: &mut File, seek_offset: u64) -> Option<(bool, bool)> {
    file.seek(SeekFrom::Start(seek_offset)).ok()?;
    let mut reader = BufReader::new(file);
    let mut raw_line = Vec::new();
    if seek_offset > 0 {
        let _ = reader.read_until(b'\n', &mut raw_line);
        raw_line.clear();
    }

    let mut turn_open = false;
    let mut saw_turn_event = false;
    while reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
        let line = String::from_utf8_lossy(&raw_line);
        let trimmed = line.trim();
        if !trimmed.is_empty()
            && let Ok(ev) = serde_json::from_str::<Value>(trimmed)
        {
            let ev_type = ev.get("type").and_then(Value::as_str);
            let payload = ev.get("payload").unwrap_or(&Value::Null);
            match ev_type {
                // Note: bare `session_meta` / `turn_context` records are written when initializing
                // an empty panel or changing settings and MUST NOT mark an untouched thread running.
                Some("event_msg") => match payload.get("type").and_then(Value::as_str) {
                    Some(
                        "task_started"
                        | "turn_started"
                        | "user_message"
                        | "exec_command_begin"
                        | "patch_apply_begin"
                        | "mcp_tool_call_begin"
                        | "web_search_begin"
                        | "agent_reasoning"
                        | "agent_reasoning_delta"
                        | "agent_message_delta"
                        | "item_started",
                    ) => {
                        turn_open = true;
                        saw_turn_event = true;
                    }
                    Some(
                        "task_complete"
                        | "turn_complete"
                        | "turn_aborted"
                        | "turn_failed"
                        | "error"
                        | "stream_error"
                        | "shutdown_complete"
                        | "exec_approval_request"
                        | "apply_patch_approval_request"
                        | "request_user_input",
                    ) => {
                        turn_open = false;
                        saw_turn_event = true;
                    }
                    _ => {}
                },
                Some("response_item") => {
                    if payload.get("role").and_then(Value::as_str) == Some("user") {
                        if let Some(raw_text) = payload
                            .get("content")
                            .and_then(extract_text_from_content_value)
                        {
                            let raw_trim = raw_text.trim();
                            if raw_trim.contains("<turn_aborted>")
                                || raw_trim.starts_with("[Request interrupted")
                            {
                                turn_open = false;
                                saw_turn_event = true;
                            } else if !clean_codex_user_text(raw_trim).is_empty() {
                                turn_open = true;
                                saw_turn_event = true;
                            }
                        }
                    } else {
                        match payload.get("type").and_then(Value::as_str) {
                            Some(
                                "reasoning"
                                | "function_call"
                                | "function_call_output"
                                | "custom_tool_call"
                                | "custom_tool_call_output"
                                | "local_shell_call"
                                | "local_shell_call_output"
                                | "web_search_call",
                            ) => {
                                turn_open = true;
                                saw_turn_event = true;
                            }
                            Some("message")
                                if payload.get("role").and_then(Value::as_str)
                                    == Some("assistant")
                                    && payload.get("phase").and_then(Value::as_str)
                                        == Some("commentary") =>
                            {
                                turn_open = true;
                                saw_turn_event = true;
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        raw_line.clear();
    }

    Some((turn_open, saw_turn_event))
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
            r##"{"type":"response_item","timestamp":"2026-05-02T11:00:30Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for /tmp/repo"}]}}"##,
            r#"{"type":"event_msg","timestamp":"2026-05-02T11:01:00Z","payload":{"type":"item_completed","item":{"id":"m1","type":"UserMessage","content":[{"type":"text","text":"<environment_context>\n<cwd>/tmp/repo</cwd>\n</environment_context>\nAdd ring buffer"}]}}}"#,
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

    #[test]
    fn codex_rollout_turn_open_handles_empty_panel_large_tool_outputs_and_post_completion() {
        let root = test_temp_dir("codex-turn-open");
        let rollout = root.join("rollout-2026-12-03-01a236c4-a0e2-7200-8076-7796350eaaed.jsonl");

        // 1. Newly opened panel with session_meta + turn_context + AGENTS.md preamble -> NOT open
        fs::write(
            &rollout,
            r##"{"type":"session_meta","payload":{"id":"01a236c4-a0e2-7200-8076-7796350eaaed","cwd":"/tmp/repo"}}
{"type":"turn_context","payload":{"cwd":"/tmp/repo","model":"gpt-5"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions"}]}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\n<cwd>/tmp/repo</cwd>\n</environment_context>"}]}}
"##,
        )
        .unwrap();
        assert!(!codex_rollout_turn_open(&rollout));

        // 2. In-progress tool execution with >300 KiB tool output + trailing token_count -> OPEN
        let big_out = "x".repeat(320 * 1024);
        fs::write(
            &rollout,
            format!(
                r#"{{"type":"session_meta","payload":{{"id":"01a236c4-a0e2-7200-8076-7796350eaaed","cwd":"/tmp/repo"}}}}
{{"type":"event_msg","payload":{{"type":"task_started"}}}}
{{"type":"response_item","payload":{{"type":"custom_tool_call_output","output":"{big_out}"}}}}
{{"type":"event_msg","payload":{{"type":"token_count"}}}}
"#
            ),
        )
        .unwrap();
        assert!(codex_rollout_turn_open(&rollout));

        // 3. Completed turn followed by trailing item_completed + thread_settings_applied -> closed
        fs::write(
            &rollout,
            r#"{"type":"session_meta","payload":{"id":"01a236c4-a0e2-7200-8076-7796350eaaed","cwd":"/tmp/repo"}}
{"type":"event_msg","payload":{"type":"task_started"}}
{"type":"response_item","payload":{"role":"assistant","type":"message","phase":"final_answer","content":[{"type":"output_text","text":"Done"}]}}
{"type":"event_msg","payload":{"type":"task_complete"}}
{"type":"event_msg","payload":{"type":"item_completed","item":{"id":"m2","type":"AgentMessage","text":"Done"}}}
{"type":"event_msg","payload":{"type":"thread_settings_applied"}}
"#,
        )
        .unwrap();
        assert!(!codex_rollout_turn_open(&rollout));

        // 4. Aborted turn followed by trailing item_completed -> closed
        fs::write(
            &rollout,
            r#"{"type":"session_meta","payload":{"id":"01a236c4-a0e2-7200-8076-7796350eaaed","cwd":"/tmp/repo"}}
{"type":"event_msg","payload":{"type":"task_started"}}
{"type":"event_msg","payload":{"type":"turn_aborted","reason":"interrupted"}}
{"type":"event_msg","payload":{"type":"item_completed","item":{"id":"m3","type":"AgentMessage","text":"Partial"}}}
"#,
        )
        .unwrap();
        assert!(!codex_rollout_turn_open(&rollout));

        // 5. Compound `<thread_id>_<fork_id>` rollout stem extracts the primary thread_id UUID
        let compound = root.join(
            "rollout-2026-12-02T15-59-44-01a2308d-301b-7641-a18d-dc6ded112fdd_01a235c4-44d1-7770-8ff8-2a0b7819c0be.jsonl",
        );
        assert_eq!(
            rollout_uuid(&compound),
            Some("01a2308d-301b-7641-a18d-dc6ded112fdd")
        );
        assert_eq!(
            rollout_uuid(&rollout),
            Some("01a236c4-a0e2-7200-8076-7796350eaaed")
        );

        let _ = fs::remove_dir_all(&root);
    }
}
