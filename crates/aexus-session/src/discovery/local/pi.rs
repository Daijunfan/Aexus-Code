use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};

use aexus_contract::EngineKind;
use anyhow::{Context, Result};
use serde_json::Value;

use super::{
    CachedFileSession, DiscoveredHistoryMessage, DiscoveredSession, FileStamp, HEAD_SCAN_MAX_BYTES,
    HistoryRole, MAX_METADATA_LINES, MAX_PI_FILES, MAX_TITLE_CHARS, TAIL_SCAN_MAX_BYTES,
    collect_jsonl_dir_cached, default_home_cwd, discovery_cache, extract_text_from_content_value,
    file_timestamps_ms, first_line_truncated, now_ms, parse_json_timestamp_ms,
    refresh_top_file_stamps, short_id,
};
use crate::discovery::{canonicalize_with_missing_tail, cwd_matches_project};

const MAX_PI_HISTORY_BYTES: u64 = 64 * 1024 * 1024;
#[allow(dead_code)]
const PI_TURN_TAIL_WINDOWS: [u64; 3] = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024];

/// Encodes a project working directory into Pi's `<sessionsDir>/--<slug>--` directory name.
pub fn encode_pi_project_slug(cwd: &str) -> String {
    let stripped = cwd
        .trim()
        .trim_end_matches(['/', '\\'])
        .trim_start_matches(['/', '\\']);
    let encoded: String = stripped
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' => '-',
            other => other,
        })
        .collect();
    format!("--{encoded}--")
}

/// Resolves a bare Pi session UUID to its on-disk `<timestamp>_<uuid>.jsonl` file when present
/// locally so `pi --mode rpc --session <target>` resumes reliably.
pub(crate) fn resolve_local_pi_session_target(ext_id: &str) -> String {
    let trimmed = ext_id.trim();
    if trimmed.is_empty() || trimmed.ends_with(".jsonl") || Path::new(trimmed).is_file() {
        return trimmed.to_owned();
    }
    let sessions_dir = std::env::var_os("PI_CODING_AGENT_SESSION_DIR")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("PI_CODING_AGENT_DIR")
                .filter(|s| !s.is_empty())
                .map(|p| PathBuf::from(p).join("sessions"))
        })
        .or_else(|| dirs::home_dir().map(|h| super::pi_sessions_dir(&h)));
    let Some(sessions_dir) = sessions_dir else {
        return trimmed.to_owned();
    };
    let Ok(ws_entries) = fs::read_dir(sessions_dir) else {
        return trimmed.to_owned();
    };
    let exact = format!("{trimmed}.jsonl");
    let suffix = format!("_{trimmed}.jsonl");
    for ws in ws_entries.flatten() {
        let Ok(files) = fs::read_dir(ws.path()) else {
            continue;
        };
        for f in files.flatten() {
            let p = f.path();
            if let Some(name) = p.file_name().and_then(|s| s.to_str())
                && (name == exact || name.ends_with(&suffix))
                && p.is_file()
            {
                return p.to_string_lossy().into_owned();
            }
        }
    }
    trimmed.to_owned()
}

fn pi_candidate_slugs_for_cwd(cwd: &str) -> HashSet<String> {
    let mut slugs = HashSet::new();
    let mut add_with_symlink_aliases = |raw: &str| {
        let trimmed = raw.trim().replace('\\', "/");
        if trimmed.is_empty() {
            return;
        }
        slugs.insert(encode_pi_project_slug(&trimmed));
        if let Some(rest) = trimmed.strip_prefix("/private/tmp/") {
            slugs.insert(encode_pi_project_slug(&format!("/tmp/{rest}")));
        } else if trimmed == "/private/tmp" {
            slugs.insert(encode_pi_project_slug("/tmp"));
        } else if let Some(rest) = trimmed.strip_prefix("/tmp/") {
            slugs.insert(encode_pi_project_slug(&format!("/private/tmp/{rest}")));
        } else if trimmed == "/tmp" {
            slugs.insert(encode_pi_project_slug("/private/tmp"));
        }
        if let Some(rest) = trimmed.strip_prefix("/private/var/") {
            slugs.insert(encode_pi_project_slug(&format!("/var/{rest}")));
        } else if trimmed == "/private/var" {
            slugs.insert(encode_pi_project_slug("/var"));
        } else if let Some(rest) = trimmed.strip_prefix("/var/") {
            slugs.insert(encode_pi_project_slug(&format!("/private/var/{rest}")));
        } else if trimmed == "/var" {
            slugs.insert(encode_pi_project_slug("/private/var"));
        }
    };

    add_with_symlink_aliases(cwd);
    if let Ok(real) = fs::canonicalize(cwd) {
        add_with_symlink_aliases(&real.to_string_lossy());
    }
    if let Some(resolved_tail) = canonicalize_with_missing_tail(cwd) {
        add_with_symlink_aliases(&resolved_tail);
    }
    slugs
}

fn extract_pi_stem_uuid(stem: &str) -> &str {
    if let Some((_, suffix)) = stem.rsplit_once('_')
        && suffix.len() == 36
        && suffix
            .bytes()
            .enumerate()
            .all(|(i, b)| match i {
                8 | 13 | 18 | 23 => b == b'-',
                _ => b.is_ascii_hexdigit(),
            })
    {
        return suffix;
    }
    stem
}

pub fn discover_pi_sessions_in(
    sessions_dir: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    if !sessions_dir.is_dir() {
        return Vec::new();
    }

    let candidate_dirs: Vec<PathBuf> = if let Some(cwd) = project_cwd {
        pi_candidate_slugs_for_cwd(cwd)
            .into_iter()
            .map(|slug| sessions_dir.join(slug))
            .filter(|d| d.is_dir())
            .collect()
    } else {
        fs::read_dir(sessions_dir)
            .ok()
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect()
    };

    let force_stat_scoped = project_cwd.is_some() || candidate_dirs.len() <= 32;
    let mut files: Vec<(PathBuf, i64, i64, FileStamp)> = Vec::new();
    for dir in candidate_dirs {
        files.extend(collect_jsonl_dir_cached(&dir, None, force_stat_scoped));
    }

    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    refresh_top_file_stamps(&mut files, 128);
    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    if project_cwd.is_none() {
        files.truncate(MAX_PI_FILES);
    }

    let fallback_cwd = project_cwd
        .map(ToOwned::to_owned)
        .unwrap_or_else(default_home_cwd);

    let mut results = Vec::with_capacity(files.len());
    for (path, btime, mtime, stamp) in files {
        let cached_opt = discovery_cache()
            .lock()
            .ok()
            .and_then(|g| g.files.get(&path).cloned())
            .filter(|c| c.stamp == stamp);

        let parsed = match cached_opt {
            Some(hit) => hit.session,
            None => {
                let session =
                    parse_pi_session_file(&path, btime, mtime, stamp.len, &fallback_cwd);
                if let Ok(mut guard) = discovery_cache().lock() {
                    guard.trim_if_needed();
                    guard.files.insert(
                        path,
                        CachedFileSession {
                            stamp,
                            session: session.clone(),
                        },
                    );
                }
                session
            }
        };
        if let Some(s) = parsed
            && cwd_matches_project(&s.cwd, project_cwd)
        {
            results.push(s);
            if results.len() >= MAX_PI_FILES {
                break;
            }
        }
    }
    results
}

fn parse_pi_session_file(
    path: &Path,
    btime_ms: i64,
    mtime_ms: i64,
    file_len: u64,
    fallback_cwd: &str,
) -> Option<DiscoveredSession> {
    let file = File::open(path).ok()?;

    let mut id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut created_ms: Option<i64> = None;
    let mut session_name: Option<String> = None;
    let mut first_user_text: Option<String> = None;

    {
        // Use byte-based `read_until` + `from_utf8_lossy` so a `HEAD_SCAN_MAX_BYTES` cut inside a
        // multi-byte CJK/UTF-8 codepoint never aborts head scanning prematurely!
        let mut reader = BufReader::new((&file).take(HEAD_SCAN_MAX_BYTES));
        let mut raw_line = Vec::new();
        let mut idx = 0usize;
        while reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
            let line = String::from_utf8_lossy(&raw_line);
            let cur_idx = idx;
            idx += 1;

            let has_info_marker = line.contains("\"session_info\"");
            let have_core = id.is_some() && cwd.is_some() && first_user_text.is_some();
            if (cur_idx >= MAX_METADATA_LINES || have_core) && !has_info_marker {
                raw_line.clear();
                if file_len > HEAD_SCAN_MAX_BYTES && have_core {
                    break;
                }
                continue;
            }
            if let Ok(entry) = serde_json::from_str::<Value>(&line) {
                match entry.get("type").and_then(Value::as_str) {
                    Some("session") => {
                        if id.is_none() {
                            id = entry
                                .get("id")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned);
                        }
                        if cwd.is_none() {
                            cwd = entry
                                .get("cwd")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned);
                        }
                        if created_ms.is_none() {
                            created_ms = entry.get("timestamp").and_then(parse_json_timestamp_ms);
                        }
                    }
                    Some("session_info") => {
                        if let Some(name) = entry.get("name").and_then(Value::as_str) {
                            let trimmed = first_line_truncated(name, MAX_TITLE_CHARS);
                            if !trimmed.is_empty() {
                                session_name = Some(trimmed);
                            }
                        }
                    }
                    Some("message") if first_user_text.is_none() => {
                        if entry.pointer("/message/role").and_then(Value::as_str) == Some("user")
                            && let Some(content) = entry.pointer("/message/content")
                            && let Some(text) = extract_text_from_content_value(content)
                        {
                            let label = first_line_truncated(&text, MAX_TITLE_CHARS);
                            if !label.is_empty() {
                                first_user_text = Some(label);
                            }
                        }
                    }
                    _ => {}
                }
            }
            raw_line.clear();
        }
    }

    if file_len > HEAD_SCAN_MAX_BYTES {
        let mut tail_file = file;
        let seek_offset = file_len.saturating_sub(TAIL_SCAN_MAX_BYTES);
        if tail_file.seek(SeekFrom::Start(seek_offset)).is_ok() {
            let mut tail_reader = BufReader::new(tail_file);
            let mut raw_line = Vec::new();
            if seek_offset > 0 {
                let _ = tail_reader.read_until(b'\n', &mut raw_line);
                raw_line.clear();
            }
            while tail_reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
                let line = String::from_utf8_lossy(&raw_line);
                if line.contains("\"session_info\"")
                    && let Ok(entry) = serde_json::from_str::<Value>(&line)
                    && entry.get("type").and_then(Value::as_str) == Some("session_info")
                    && let Some(name) = entry.get("name").and_then(Value::as_str)
                {
                    let trimmed = first_line_truncated(name, MAX_TITLE_CHARS);
                    if !trimmed.is_empty() {
                        session_name = Some(trimmed);
                    }
                }
                raw_line.clear();
            }
        }
    }

    let ext_id = id.or_else(|| {
        path.file_stem()
            .and_then(|s| s.to_str())
            .map(|stem| extract_pi_stem_uuid(stem).to_owned())
    })?;
    let title = session_name
        .or(first_user_text)
        .unwrap_or_else(|| format!("Pi Session {}", short_id(&ext_id)));

    Some(DiscoveredSession {
        engine: EngineKind::Pi,
        external_session_id: ext_id,
        title,
        cwd: cwd.unwrap_or_else(|| fallback_cwd.to_owned()),
        created_at_ms: created_ms.unwrap_or(btime_ms),
        updated_at_ms: mtime_ms,
        source_path: Some(path.to_path_buf()),
    })
}

#[allow(dead_code)]
fn evaluate_pi_message_turn_open(msg: &Value) -> Option<bool> {
    if msg.get("aborted").and_then(Value::as_bool) == Some(true)
        || msg.get("cancelled").and_then(Value::as_bool) == Some(true)
        || msg.get("canceled").and_then(Value::as_bool) == Some(true)
    {
        return Some(false);
    }

    let role = msg.get("role").and_then(Value::as_str)?;
    match role {
        "system" => None,
        "user" | "toolResult" | "tool" | "tool_result" => {
            if let Some(txt) = msg
                .get("content")
                .and_then(extract_text_from_content_value)
                .or_else(|| msg.get("text").and_then(Value::as_str).map(ToOwned::to_owned))
            {
                let low = txt.trim().to_ascii_lowercase();
                if low.starts_with("[request interrupted") || low.starts_with("[aborted]") {
                    return Some(false);
                }
            }
            Some(true)
        }
        "assistant" => {
            if msg.get("partial").and_then(Value::as_bool) == Some(true)
                || msg.get("streaming").and_then(Value::as_bool) == Some(true)
            {
                return Some(true);
            }
            if msg.get("errorMessage").is_some_and(|e| !e.is_null())
                || msg.get("error").is_some_and(|e| !e.is_null())
            {
                return Some(false);
            }
            if let Some(stop_reason) = msg
                .get("stopReason")
                .or_else(|| msg.get("stop_reason"))
                .and_then(Value::as_str)
            {
                let low = stop_reason.trim().to_ascii_lowercase();
                if matches!(
                    low.as_str(),
                    "tooluse" | "tool_use" | "tool_calls" | "tool-calls" | "streaming"
                ) {
                    return Some(true);
                }
                if matches!(
                    low.as_str(),
                    "stop"
                        | "end_turn"
                        | "end-turn"
                        | "length"
                        | "max_tokens"
                        | "aborted"
                        | "cancelled"
                        | "canceled"
                        | "error"
                ) {
                    return Some(false);
                }
            }
            let has_tool_call = msg
                .get("content")
                .and_then(Value::as_array)
                .is_some_and(|blocks| {
                    blocks.iter().any(|b| {
                        matches!(
                            b.get("type").and_then(Value::as_str),
                            Some("toolCall" | "tool_call" | "tool_use")
                        )
                    })
                });
            Some(has_tool_call)
        }
        _ => None,
    }
}

/// Evaluates whether a Pi `.jsonl` transcript's active DAG leaf is currently in an open turn
/// (`user`, `toolResult`, or `assistant` with `stopReason == "toolUse"` / active streaming).
#[allow(dead_code)]
pub(crate) fn pi_session_turn_open(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    let file_len = meta.len();
    if !meta.is_file() || file_len == 0 {
        return false;
    }

    for window in PI_TURN_TAIL_WINDOWS {
        if let Some(open) = scan_pi_turn_tail_window(path, file_len, window) {
            return open;
        }
        if file_len <= window {
            break;
        }
    }
    false
}

#[allow(dead_code)]
fn scan_pi_turn_tail_window(path: &Path, file_len: u64, window_bytes: u64) -> Option<bool> {
    let mut file = File::open(path).ok()?;
    let seek_offset = file_len.saturating_sub(window_bytes);
    if seek_offset > 0 && file.seek(SeekFrom::Start(seek_offset)).is_err() {
        return None;
    }

    struct TurnNode {
        parent_id: Option<String>,
        turn_open: Option<bool>,
    }

    let mut nodes: HashMap<String, TurnNode> = HashMap::new();
    let mut last_entry_id: Option<String> = None;
    let mut last_turn_decision: Option<bool> = None;

    let mut reader = BufReader::new(file);
    let mut raw_line = Vec::new();
    if seek_offset > 0 {
        let _ = reader.read_until(b'\n', &mut raw_line);
        raw_line.clear();
    }

    while reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
        let line = String::from_utf8_lossy(&raw_line);
        if let Ok(val) = serde_json::from_str::<Value>(&line) {
            let entry_type = val.get("type").and_then(Value::as_str);
            let turn_open = match entry_type {
                Some("message") => val.get("message").and_then(evaluate_pi_message_turn_open),
                Some("turn_start" | "agent_start" | "tool_execution_start") => Some(true),
                Some("turn_end" | "agent_end" | "abort" | "aborted" | "error") => Some(false),
                _ => None,
            };
            if let Some(decision) = turn_open {
                last_turn_decision = Some(decision);
            }
            if let Some(id) = val
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
            {
                let parent_id = val
                    .get("parentId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(ToOwned::to_owned);
                last_entry_id = Some(id.clone());
                nodes.insert(id, TurnNode { parent_id, turn_open });
            }
        }
        raw_line.clear();
    }

    let mut visited = HashSet::new();
    let mut cursor = last_entry_id;
    while let Some(curr_id) = cursor {
        if !visited.insert(curr_id.clone()) {
            break;
        }
        let Some(node) = nodes.get(&curr_id) else {
            break;
        };
        if let Some(open) = node.turn_open {
            return Some(open);
        }
        cursor = node.parent_id.clone();
    }

    last_turn_decision
}

/// Discovers all Pi sessions under `sessions_dir` whose active DAG leaf is currently in an open turn.
#[allow(dead_code)]
pub(crate) fn discover_pi_open_turn_sessions(sessions_dir: &Path) -> Vec<DiscoveredSession> {
    let Ok(ws_entries) = fs::read_dir(sessions_dir) else {
        return Vec::new();
    };
    let fallback_cwd = default_home_cwd();
    let mut out = Vec::new();
    for ws in ws_entries.flatten() {
        let ws_path = ws.path();
        if !ws_path.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(&ws_path) else {
            continue;
        };
        for f in files.flatten() {
            let p = f.path();
            if p.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = f.metadata() else {
                continue;
            };
            if !meta.is_file() || !pi_session_turn_open(&p) {
                continue;
            }
            let (btime, mtime) = file_timestamps_ms(&meta);
            if let Some(sess) = parse_pi_session_file(&p, btime, mtime, meta.len(), &fallback_cwd) {
                out.push(sess);
            }
        }
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

pub fn load_pi_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file =
        File::open(path).with_context(|| format!("open pi transcript {}", path.display()))?;
    let mut reader = BufReader::new(file.take(MAX_PI_HISTORY_BYTES));

    struct PiEntry {
        id: String,
        parent_id: Option<String>,
        role: Option<HistoryRole>,
        text: Option<String>,
        timestamp_ms: i64,
    }

    let mut entries_by_id: HashMap<String, PiEntry> = HashMap::new();
    let mut last_entry_id: Option<String> = None;
    let mut last_message_id: Option<String> = None;
    let mut raw_line = Vec::new();

    loop {
        raw_line.clear();
        match reader.read_until(b'\n', &mut raw_line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let line = String::from_utf8_lossy(&raw_line);
        let Ok(val) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(id) = val
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        let parent_id = val
            .get("parentId")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned);
        let ts = val
            .get("timestamp")
            .and_then(parse_json_timestamp_ms)
            .unwrap_or_else(now_ms);

        let (role, text) = if val.get("type").and_then(Value::as_str) == Some("message") {
            let role = match val.pointer("/message/role").and_then(Value::as_str) {
                Some("user") => Some(HistoryRole::User),
                Some("assistant") => Some(HistoryRole::Assistant),
                _ => None,
            };
            let text = val
                .pointer("/message/content")
                .and_then(extract_text_from_content_value)
                .map(|t| t.trim().to_owned())
                .filter(|t| !t.is_empty());
            if role.is_some() && text.is_some() {
                last_message_id = Some(id.clone());
            }
            (role, text)
        } else {
            (None, None)
        };

        last_entry_id = Some(id.clone());
        entries_by_id.insert(
            id.clone(),
            PiEntry {
                id,
                parent_id,
                role,
                text,
                timestamp_ms: ts,
            },
        );
    }

    let collect_from = |start: Option<String>| -> Vec<DiscoveredHistoryMessage> {
        let mut chain = Vec::new();
        let mut visited = HashSet::new();
        let mut cursor = start;
        while let Some(curr_id) = cursor {
            if !visited.insert(curr_id.clone()) {
                break;
            }
            let Some(entry) = entries_by_id.get(&curr_id) else {
                break;
            };
            if let (Some(role), Some(text)) = (entry.role, entry.text.clone()) {
                chain.push(DiscoveredHistoryMessage {
                    id: Some(entry.id.clone()),
                    role,
                    text,
                    timestamp_ms: entry.timestamp_ms,
                });
            }
            cursor = entry.parent_id.clone();
        }
        chain.reverse();
        chain
    };

    // Walk from the active DAG leaf (`last_entry_id`) so branches currently mid-toolCall /
    // mid-toolResult / mid-compaction still resolve their active branch rather than an abandoned leaf.
    let mut chain = collect_from(last_entry_id.clone());
    if chain.is_empty() && last_message_id != last_entry_id {
        chain = collect_from(last_message_id);
    }
    Ok(chain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::local::test_temp_dir;

    #[test]
    fn pi_slug_and_branch_history() {
        assert_eq!(
            encode_pi_project_slug("/Users/djf/develop/CS/Aexus-Code/"),
            "--Users-djf-develop-CS-Aexus-Code--"
        );

        let root = test_temp_dir("pi");
        let cwd = "/Users/djf/develop/CS/Aexus-Code";
        let slug_dir = root.join(encode_pi_project_slug(cwd));
        fs::create_dir_all(&slug_dir).unwrap();

        let jsonl = slug_dir.join("pi-sess-99.jsonl");
        let lines = [
            r#"{"id":"s0","type":"session","cwd":"/Users/djf/develop/CS/Aexus-Code","timestamp":"2026-05-04T09:00:00Z"}"#,
            r#"{"id":"info1","parentId":"s0","type":"session_info","name":"Pi Branch Test"}"#,
            r#"{"id":"m1","parentId":"info1","type":"message","timestamp":"2026-05-04T09:01:00Z","message":{"role":"user","content":"Hello Pi"}}"#,
            r#"{"id":"m2-abandoned","parentId":"m1","type":"message","timestamp":"2026-05-04T09:01:10Z","message":{"role":"assistant","stopReason":"stop","content":"Old branch reply"}}"#,
            r#"{"id":"m2-active","parentId":"m1","type":"message","timestamp":"2026-05-04T09:02:00Z","message":{"role":"assistant","stopReason":"stop","content":"Active branch reply"}}"#,
        ]
        .join("\n");
        fs::write(&jsonl, lines).unwrap();

        let found = discover_pi_sessions_in(&root, Some(cwd));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].engine, EngineKind::Pi);
        assert_eq!(found[0].title, "Pi Branch Test");
        assert!(!pi_session_turn_open(&jsonl));

        let history = load_pi_history(&jsonl).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, HistoryRole::User);
        assert_eq!(history[0].text, "Hello Pi");
        assert_eq!(history[1].role, HistoryRole::Assistant);
        assert_eq!(history[1].text, "Active branch reply");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pi_turn_open_and_active_tool_branch_history() {
        let root = test_temp_dir("pi-open-turn");
        let cwd = "/tmp/pi-work";
        let slug_dir = root.join(encode_pi_project_slug(cwd));
        fs::create_dir_all(&slug_dir).unwrap();

        // Active branch branched from `u1` with a toolCall + >300 KiB toolResult + model_change leaf
        let big_tool_out = "z".repeat(320 * 1024);
        let active_jsonl = slug_dir.join("pi-active.jsonl");
        let lines = [
            r#"{"id":"s0","type":"session","cwd":"/tmp/pi-work","timestamp":"2026-05-04T09:00:00Z"}"#.to_owned(),
            r#"{"id":"u1","parentId":"s0","type":"message","timestamp":"2026-05-04T09:01:00Z","message":{"role":"user","content":"First prompt"}}"#.to_owned(),
            r#"{"id":"a-old","parentId":"u1","type":"message","timestamp":"2026-05-04T09:01:10Z","message":{"role":"assistant","stopReason":"stop","content":"Abandoned answer"}}"#.to_owned(),
            r#"{"id":"tc1","parentId":"u1","type":"message","timestamp":"2026-05-04T09:02:00Z","message":{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall","id":"call_1","name":"bash"}]}}"#.to_owned(),
            format!(
                r#"{{"id":"tr1","parentId":"tc1","type":"message","timestamp":"2026-05-04T09:02:05Z","message":{{"role":"toolResult","content":"{big_tool_out}"}}}}"#
            ),
            r#"{"id":"mc1","parentId":"tr1","type":"model_change","modelId":"claude-sonnet-4-5"}"#.to_owned(),
        ]
        .join("\n");
        fs::write(&active_jsonl, lines).unwrap();

        assert!(pi_session_turn_open(&active_jsonl));
        let open_list = discover_pi_open_turn_sessions(&root);
        assert_eq!(open_list.len(), 1);
        assert_eq!(open_list[0].external_session_id, "s0");

        // Active branch history must NOT include `Abandoned answer`!
        let history = load_pi_history(&active_jsonl).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].text, "First prompt");

        // Aborted assistant leaf closes the turn immediately
        let aborted_jsonl = slug_dir.join("pi-aborted.jsonl");
        fs::write(
            &aborted_jsonl,
            [
                r#"{"id":"s1","type":"session","cwd":"/tmp/pi-work","timestamp":"2026-05-04T09:00:00Z"}"#,
                r#"{"id":"u1","parentId":"s1","type":"message","message":{"role":"user","content":"Stop me"}}"#,
                r#"{"id":"a1","parentId":"u1","type":"message","message":{"role":"assistant","stopReason":"aborted","content":[]}}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        assert!(!pi_session_turn_open(&aborted_jsonl));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pi_matches_symlink_slug_aliases_and_survives_multibyte_head_cut() {
        let root = test_temp_dir("pi-symlink-utf8");
        let private_cwd = "/private/tmp/aexus-pi-gone-wt/sub";
        let slug_dir = root.join(encode_pi_project_slug(private_cwd));
        fs::create_dir_all(&slug_dir).unwrap();

        // Build >70 KiB of multi-byte CJK padding in a system preamble so the 64 KiB head limit
        // slices straight through a 3-byte UTF-8 sequence, followed by `session_info` in the tail.
        let cjk_blob = "多字节边界安全核验".repeat(3000);
        let jsonl =
            slug_dir.join("2026-12-03T10-00-00-000Z_01a23693-5029-7478-bf26-453ebdca0716.jsonl");
        let lines = [
            format!(
                r#"{{"id":"01a23693-5029-7478-bf26-453ebdca0716","type":"session","cwd":"{private_cwd}","timestamp":"2026-12-03T10:00:00Z"}}"#
            ),
            format!(
                r#"{{"id":"sys1","parentId":"01a23693-5029-7478-bf26-453ebdca0716","type":"message","timestamp":"2026-12-03T10:00:01Z","message":{{"role":"system","content":"{cjk_blob}"}}}}"#
            ),
            r#"{"id":"u1","parentId":"sys1","type":"message","timestamp":"2026-12-03T10:00:02Z","message":{"role":"user","content":"Verify UTF-8 boundary"}}"#.to_owned(),
            r#"{"id":"info-tail","parentId":"u1","type":"session_info","name":"UTF-8 Safe Pi Title"}"#.to_owned(),
            r#"{"id":"a1","parentId":"info-tail","type":"message","timestamp":"2026-12-03T10:00:03Z","message":{"role":"assistant","stopReason":"stop","content":"All clear"}}"#.to_owned(),
        ]
        .join("\n");
        fs::write(&jsonl, lines).unwrap();

        // Query using `/tmp/...` while directory on disk uses `--private-tmp-...--` and path no longer exists!
        let found = discover_pi_sessions_in(&root, Some("/tmp/aexus-pi-gone-wt/sub"));
        assert_eq!(found.len(), 1);
        assert_eq!(
            found[0].external_session_id,
            "01a23693-5029-7478-bf26-453ebdca0716"
        );
        assert_eq!(found[0].title, "UTF-8 Safe Pi Title");
        assert!(!pi_session_turn_open(&jsonl));

        let _ = fs::remove_dir_all(&root);
    }
}
