use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use aexus_contract::EngineKind;
use anyhow::{Context, Result};
use serde_json::Value;

use super::{
    DiscoveredHistoryMessage, DiscoveredSession, FileStamp, HEAD_SCAN_MAX_BYTES, HistoryRole,
    MAX_CLINE_DIRS, MAX_TITLE_CHARS, MIN_VALID_EPOCH_MS, default_cline_data_dirs,
    default_home_cwd, extract_text_from_content_value, file_timestamps_ms, first_line_truncated,
    make_file_stamp, now_ms, parse_json_timestamp_ms, resolve_cached_file_sessions, short_id,
    unwrap_tag,
};
use crate::discovery::cwd_matches_project;

const MAX_CLINE_META_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CLINE_HISTORY_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Default)]
struct ClineTaskHistoryMeta {
    cwd: Option<String>,
    title: Option<String>,
    ts_ms: Option<i64>,
}

pub(crate) fn native_session_for_process_group(
    group_id: u32,
    started_at: SystemTime,
) -> Option<String> {
    let mut roots = Vec::new();
    if let Some(custom) = std::env::var_os("CLINE_DIR").filter(|s| !s.is_empty()) {
        let base = PathBuf::from(custom);
        roots.push(base.join("data/sessions"));
        roots.push(base.join("sessions"));
    } else if let Some(home) = dirs::home_dir() {
        for data_dir in default_cline_data_dirs(&home, None) {
            roots.push(data_dir.join("sessions"));
            roots.push(data_dir.join("data/sessions"));
        }
    }
    for sessions_root in roots {
        let Ok(entries) = fs::read_dir(&sessions_root) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(id) = name.to_str() else { continue };
            let metadata = entry.path().join(format!("{id}.json"));
            if !fs::metadata(&metadata)
                .and_then(|m| m.modified())
                .is_ok_and(|time| time >= started_at)
            {
                continue;
            }
            if let Some(record) = read_json_file_bounded(&metadata, MAX_CLINE_META_BYTES)
                && record
                    .get("pid")
                    .and_then(Value::as_u64)
                    .and_then(|pid| i32::try_from(pid).ok())
                    .is_some_and(|pid| belongs_to_process_group(pid, group_id))
            {
                return Some(id.to_owned());
            }
        }
    }
    None
}

fn belongs_to_process_group(pid: i32, group_id: u32) -> bool {
    if pid <= 0 || group_id == 0 {
        return false;
    }
    if pid as u32 == group_id {
        return true;
    }
    #[cfg(unix)]
    {
        // Cline's npm launcher can spawn the actual CLI as a child in its own process group.
        unsafe { libc::getpgid(pid) == group_id as i32 }
    }
    #[cfg(not(unix))]
    false
}

#[allow(dead_code)]
fn pid_is_alive_non_zombie(pid: u64) -> bool {
    let Ok(pid_i32) = i32::try_from(pid) else {
        return false;
    };
    if pid_i32 <= 1 {
        return false;
    }
    #[cfg(unix)]
    {
        let alive = unsafe { libc::kill(pid_i32, 0) == 0 }
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
        if !alive {
            return false;
        }
        #[cfg(target_os = "linux")]
        if let Ok(stat) = fs::read_to_string(format!("/proc/{pid_i32}/stat"))
            && let Some(rparen) = stat.rfind(')')
            && let Some(state_ch) = stat[rparen + 1..].trim_start().chars().next()
            && matches!(state_ch, 'Z' | 'X')
        {
            return false;
        }
        true
    }
    #[cfg(not(unix))]
    {
        let _ = pid_i32;
        true
    }
}

fn read_json_file_bounded(path: &Path, max_bytes: u64) -> Option<Value> {
    let file = File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(max_bytes).read_to_end(&mut buf).ok()?;
    if buf.is_empty() {
        return None;
    }
    serde_json::from_slice::<Value>(&buf).ok()
}

fn read_cline_session_meta(session_dir: &Path, ext_id: &str) -> Option<Value> {
    [
        session_dir.join(format!("{ext_id}.json")),
        session_dir.join("metadata.json"),
        session_dir.join("task_metadata.json"),
    ]
    .into_iter()
    .find(|p| p.is_file())
    .and_then(|p| read_json_file_bounded(&p, MAX_CLINE_META_BYTES))
}

/// Evaluates whether a Cline CLI/Extension metadata JSON document rules out or confirms an open turn.
/// Returns `Some(false)` if definitively closed/exited/subagent/dead-PID, `Some(true)` if explicitly
/// marked running without contradicting terminal fields, or `None` to defer to transcript inspection.
#[allow(dead_code)]
fn evaluate_cline_meta_turn_gate(meta: &Value) -> Option<bool> {
    if meta
        .get("isSubagent")
        .or_else(|| meta.get("is_subagent"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Some(false);
    }

    let has_ended = meta
        .get("ended_at")
        .or_else(|| meta.get("endedAt"))
        .is_some_and(|v| !v.is_null() && v.as_str().is_none_or(|s| !s.trim().is_empty()));
    if has_ended {
        return Some(false);
    }

    let has_exit_code = meta
        .get("exit_code")
        .or_else(|| meta.get("exitCode"))
        .is_some_and(|v| !v.is_null());
    if has_exit_code {
        return Some(false);
    }

    if let Some(pid) = meta.get("pid").and_then(Value::as_u64)
        && pid > 0
        && !pid_is_alive_non_zombie(pid)
    {
        return Some(false);
    }

    if let Some(status) = meta
        .get("status")
        .or_else(|| meta.get("state"))
        .and_then(Value::as_str)
    {
        let low = status.trim().to_ascii_lowercase();
        if matches!(
            low.as_str(),
            "completed"
                | "complete"
                | "done"
                | "succeeded"
                | "success"
                | "failed"
                | "error"
                | "errored"
                | "cancelled"
                | "canceled"
                | "aborted"
                | "interrupted"
                | "stopped"
                | "exited"
                | "idle"
                | "paused"
                | "waiting"
        ) {
            return Some(false);
        }
        if matches!(
            low.as_str(),
            "running" | "in_progress" | "inprogress" | "streaming" | "executing"
        ) {
            return Some(true);
        }
    }

    None
}

#[allow(dead_code)]
fn api_req_started_is_unfinished(item: &Value) -> bool {
    // Cline / Kilo / Roo-Code mutate `api_req_started.text` JSON with `cost`, `cancelReason`,
    // or `streamingFailedMessage` once the API stream finishes or aborts.
    let Some(txt) = item.get("text").and_then(Value::as_str) else {
        return true;
    };
    let Ok(req_info) = serde_json::from_str::<Value>(txt) else {
        return true;
    };
    let has_done_marker = req_info.get("cost").is_some_and(|v| !v.is_null())
        || req_info
            .get("cancelReason")
            .is_some_and(|v| !v.is_null())
        || req_info
            .get("streamingFailedMessage")
            .is_some_and(|v| !v.is_null());
    !has_done_marker
}

#[allow(dead_code)]
fn has_unclosed_preceding_api_req(items: &[Value]) -> bool {
    for item in items.iter().rev() {
        if !item.is_object() {
            continue;
        }
        match item.get("type").and_then(Value::as_str) {
            Some("ask") => return false,
            Some("say") => match item.get("say").and_then(Value::as_str) {
                Some("completion_result" | "api_req_finished" | "error") => return false,
                Some("api_req_started") => return api_req_started_is_unfinished(item),
                _ => {}
            },
            _ => {}
        }
    }
    false
}

/// Evaluates whether a Cline transcript JSON payload (`<id>.messages.json`, `ui_messages.json`,
/// or `api_conversation_history.json`) is currently in an actively running turn.
#[allow(dead_code)]
pub(crate) fn is_cline_messages_turn_open(val: &Value) -> bool {
    let Some(items) = val
        .as_array()
        .or_else(|| val.get("messages").and_then(Value::as_array))
    else {
        return false;
    };
    let Some(last) = items.iter().rev().find(|v| v.is_object()) else {
        return false;
    };

    // Schema A: Extension `ui_messages.json` (`type: "say" | "ask"`)
    if let Some(msg_type) = last.get("type").and_then(Value::as_str) {
        if last.get("partial").and_then(Value::as_bool) == Some(true) {
            // While `partial: true` is set, the LLM stream is still actively emitting tokens
            // (even if generating a tool/ask block that has not paused yet).
            return true;
        }
        return match msg_type {
            // `ask` (with `partial != true`) means Cline is paused awaiting user approval,
            // follow-up answer, command confirmation, or `resume_task`.
            "ask" => false,
            "say" => match last.get("say").and_then(Value::as_str) {
                Some("completion_result" | "api_req_finished" | "error") => false,
                Some("api_req_started") => api_req_started_is_unfinished(last),
                Some(
                    "task"
                    | "user_feedback"
                    | "user_feedback_diff"
                    | "api_req_retried"
                    | "command_output"
                    | "mcp_server_request_started"
                    | "browser_action"
                    | "browser_action_result"
                    | "tool"
                    | "subagent",
                ) => true,
                Some("reasoning" | "text") => {
                    // Between streaming blocks (`reasoning` finished with `partial: false` right
                    // before `text` or `tool` arrives), check whether the enclosing `api_req_started`
                    // is still in flight without `cost` / `cancelReason`.
                    has_unclosed_preceding_api_req(items)
                }
                _ => false,
            },
            _ => false,
        };
    }

    if last.get("partial").and_then(Value::as_bool) == Some(true) {
        return true;
    }

    // Schema B: CLI `<id>.messages.json` / `api_conversation_history.json` (`role` field)
    match last.get("role").and_then(Value::as_str) {
        Some("user" | "tool") => {
            if let Some(txt) = last
                .get("content")
                .and_then(extract_text_from_content_value)
                .or_else(|| last.get("text").and_then(Value::as_str).map(ToOwned::to_owned))
            {
                let low = txt.to_ascii_lowercase();
                if low.contains("[task was interrupted")
                    || low.contains("[request interrupted")
                    || low.contains("[execution aborted")
                    || low.contains("task was cancelled")
                {
                    return false;
                }
            }
            true
        }
        Some("assistant") => {
            if last.get("error").is_some_and(|e| !e.is_null()) {
                return false;
            }
            if let Some(stop_reason) = last
                .get("stop_reason")
                .or_else(|| last.get("stopReason"))
                .or_else(|| last.get("finish_reason"))
                .and_then(Value::as_str)
            {
                let low = stop_reason.trim().to_ascii_lowercase();
                if matches!(
                    low.as_str(),
                    "tool_use" | "tooluse" | "tool_calls" | "tool-calls"
                ) {
                    return true;
                }
                if matches!(
                    low.as_str(),
                    "end_turn"
                        | "end-turn"
                        | "stop"
                        | "max_tokens"
                        | "length"
                        | "stop_sequence"
                        | "error"
                        | "aborted"
                        | "cancelled"
                        | "canceled"
                ) {
                    return false;
                }
            }
            // Cline CLI `<id>.messages.json` omits `stop_reason`; inspect content blocks for
            // pending `tool_use` / `toolCall` invocations (excluding `attempt_completion` /
            // `ask_followup_question` which pause for user input).
            last.get("content")
                .and_then(Value::as_array)
                .is_some_and(|blocks| {
                    blocks.iter().any(|b| {
                        let is_tool = matches!(
                            b.get("type").and_then(Value::as_str),
                            Some("tool_use" | "toolCall" | "tool_call")
                        );
                        if !is_tool {
                            return false;
                        }
                        let tool_name = b.get("name").and_then(Value::as_str).unwrap_or("");
                        !matches!(
                            tool_name,
                            "attempt_completion" | "ask_followup_question" | "plan_mode_respond"
                        )
                    })
                })
        }
        _ => false,
    }
}

/// Checks whether a Cline session directory (`.../sessions/<id>` or `.../tasks/<id>`) currently
/// has an open turn.
#[allow(dead_code)]
pub(crate) fn cline_session_dir_turn_open(session_dir: &Path, ext_id: &str) -> bool {
    if !session_dir.is_dir() {
        return false;
    }
    let meta_gate = read_cline_session_meta(session_dir, ext_id)
        .as_ref()
        .and_then(evaluate_cline_meta_turn_gate);
    if meta_gate == Some(false) {
        return false;
    }

    // Prefer `ui_messages.json` over `api_conversation_history.json` for extension tasks so
    // `ask` (paused waiting on user approval) and `completion_result` are respected accurately.
    for candidate in [
        session_dir.join(format!("{ext_id}.messages.json")),
        session_dir.join("ui_messages.json"),
        session_dir.join("api_conversation_history.json"),
    ] {
        if let Ok(meta) = fs::metadata(&candidate)
            && meta.is_file()
            && meta.len() > 2
            && let Some(doc) = read_json_file_bounded(&candidate, MAX_CLINE_HISTORY_BYTES)
        {
            return is_cline_messages_turn_open(&doc);
        }
    }

    meta_gate == Some(true)
}

/// Checks whether a Cline session identified by `source_or_dir` (either the message transcript
/// path or its parent session directory) and `ext_id` currently has an open turn.
#[allow(dead_code)]
pub(crate) fn cline_session_turn_open(source_or_dir: &Path, ext_id: &str) -> bool {
    let dir = if source_or_dir.is_dir() {
        source_or_dir
    } else if let Some(parent) = source_or_dir.parent() {
        parent
    } else {
        return false;
    };
    let resolved_id = if !ext_id.trim().is_empty() {
        ext_id.trim()
    } else {
        dir.file_name().and_then(|s| s.to_str()).unwrap_or("")
    };
    cline_session_dir_turn_open(dir, resolved_id)
}

fn normalize_cline_epoch_i64(raw: i64) -> Option<i64> {
    if raw <= 0 {
        return None;
    }
    if raw < 10_000_000_000 {
        Some(raw.saturating_mul(1_000))
    } else if raw < 10_000_000_000_000 {
        Some(raw)
    } else if raw < 10_000_000_000_000_000 {
        Some(raw / 1_000)
    } else {
        Some(raw / 1_000_000)
    }
}

fn parse_cline_timestamp_ms(val: &Value) -> Option<i64> {
    match val {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                normalize_cline_epoch_i64(i)
            } else if let Some(u) = n.as_u64() {
                i64::try_from(u).ok().and_then(normalize_cline_epoch_i64)
            } else if let Some(f) = n.as_f64()
                && f.is_finite()
                && f > 0.0
            {
                if f < 10_000_000_000.0 {
                    normalize_cline_epoch_i64((f * 1_000.0).round() as i64)
                } else {
                    normalize_cline_epoch_i64(f.round() as i64)
                }
            } else {
                None
            }
        }
        Value::String(_) => parse_json_timestamp_ms(val),
        _ => None,
    }
}

fn parse_cline_id_timestamp_ms(ext_id: &str) -> Option<i64> {
    let prefix: String = ext_id
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if prefix.len() < 10 {
        return None;
    }
    let parsed = prefix.parse::<i64>().ok()?;
    let ms = normalize_cline_epoch_i64(parsed)?;
    (ms >= MIN_VALID_EPOCH_MS).then_some(ms)
}

fn load_cline_task_history_index(
    cline_data_dir: &Path,
) -> (HashMap<String, ClineTaskHistoryMeta>, FileStamp) {
    let mut map = HashMap::new();
    let mut stamp = FileStamp {
        mtime_ns: 0,
        len: 0,
    };
    let candidates = [
        cline_data_dir.join("state/taskHistory.json"),
        cline_data_dir.join("globalState.json"),
        cline_data_dir.join("settings/globalState.json"),
        cline_data_dir.join("data/state/taskHistory.json"),
        cline_data_dir.join("data/globalState.json"),
        cline_data_dir.join("data/settings/globalState.json"),
    ];
    for p in candidates {
        let Ok(meta) = fs::metadata(&p) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let fs_st = make_file_stamp(&meta);
        stamp.mtime_ns = stamp.mtime_ns.max(fs_st.mtime_ns);
        stamp.len = stamp.len.wrapping_add(fs_st.len);
        let Some(doc) = read_json_file_bounded(&p, MAX_CLINE_META_BYTES) else {
            continue;
        };
        let arr = doc
            .as_array()
            .or_else(|| doc.get("taskHistory").and_then(Value::as_array));
        let Some(items) = arr else {
            continue;
        };
        for item in items {
            let Some(id) = item
                .get("id")
                .and_then(|v| {
                    v.as_str()
                        .map(ToOwned::to_owned)
                        .or_else(|| v.as_i64().map(|n| n.to_string()))
                })
                .filter(|s| !s.trim().is_empty())
            else {
                continue;
            };
            let cwd = item
                .get("cwdOnTaskInitialization")
                .or_else(|| item.get("cwd"))
                .or_else(|| item.get("workspaceRoot"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let title = item
                .get("task")
                .or_else(|| item.get("title"))
                .and_then(Value::as_str)
                .map(clean_cline_title_candidate)
                .filter(|s| !s.is_empty());
            let ts_ms = item
                .get("ts")
                .or_else(|| item.get("timestamp"))
                .and_then(parse_cline_timestamp_ms);

            let entry = map.entry(id).or_insert_with(ClineTaskHistoryMeta::default);
            if entry.cwd.is_none() {
                entry.cwd = cwd;
            }
            if entry.title.is_none() {
                entry.title = title;
            }
            if ts_ms.unwrap_or(0) > entry.ts_ms.unwrap_or(0) {
                entry.ts_ms = ts_ms;
            }
        }
    }
    (map, stamp)
}

fn collect_cline_session_roots(cline_data_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for rel in ["sessions", "tasks", "data/sessions", "data/tasks"] {
        let dir = cline_data_dir.join(rel);
        if fs::metadata(&dir).is_ok_and(|m| m.is_dir()) {
            let key = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
            if seen.insert(key) {
                out.push(dir);
            }
        }
    }
    out
}

fn is_generic_cline_title(title: &str, ext_id: &str) -> bool {
    let trimmed = title.trim();
    trimmed.is_empty() || trimmed == format!("Cline Session {}", short_id(ext_id))
}

fn merge_cline_session(
    existing: &mut DiscoveredSession,
    incoming: DiscoveredSession,
    home_cwd: &str,
) {
    let existing_has_real_cwd = !existing.cwd.is_empty() && existing.cwd != home_cwd;
    let incoming_has_real_cwd = !incoming.cwd.is_empty() && incoming.cwd != home_cwd;

    if (!existing_has_real_cwd && incoming_has_real_cwd)
        || (existing_has_real_cwd == incoming_has_real_cwd
            && incoming.updated_at_ms > existing.updated_at_ms
            && !incoming.cwd.is_empty())
    {
        existing.cwd = incoming.cwd;
    }

    let existing_has_transcript = existing.source_path.is_some();
    let incoming_has_transcript = incoming.source_path.is_some();
    let existing_generic = is_generic_cline_title(&existing.title, &existing.external_session_id);
    let incoming_generic = is_generic_cline_title(&incoming.title, &incoming.external_session_id);
    if (existing_generic && !incoming_generic)
        || (!existing_has_transcript && incoming_has_transcript && !incoming_generic)
        || (existing_has_transcript == incoming_has_transcript
            && !incoming_generic
            && incoming.updated_at_ms > existing.updated_at_ms)
    {
        existing.title = incoming.title;
    }

    if incoming.created_at_ms > 0
        && (existing.created_at_ms <= 0 || incoming.created_at_ms < existing.created_at_ms)
    {
        existing.created_at_ms = incoming.created_at_ms;
    }

    if (!existing_has_transcript && incoming_has_transcript)
        || (incoming.updated_at_ms > existing.updated_at_ms && incoming.source_path.is_some())
    {
        existing.source_path = incoming.source_path;
    }

    if incoming.updated_at_ms > existing.updated_at_ms {
        existing.updated_at_ms = incoming.updated_at_ms;
    }
}

/// Discovers all top-level Cline sessions under `cline_data_dir` (`sessions/` and `tasks/`) whose
/// turn state is currently open.
#[allow(dead_code)]
pub(crate) fn discover_cline_open_turn_sessions(cline_data_dir: &Path) -> Vec<DiscoveredSession> {
    let (history_index, _) = load_cline_task_history_index(cline_data_dir);
    let home_cwd = default_home_cwd();
    let mut deduped: HashMap<String, DiscoveredSession> = HashMap::new();

    for dir in collect_cline_session_roots(cline_data_dir) {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if !meta.is_dir() {
                continue;
            }
            let Some(ext_id) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !cline_session_dir_turn_open(&path, ext_id) {
                continue;
            }
            let (btime, mut mtime) = file_timestamps_ms(&meta);
            let mut msg_path = None;
            let mut chosen_non_empty = false;
            for candidate in [
                path.join(format!("{ext_id}.messages.json")),
                path.join("ui_messages.json"),
                path.join("api_conversation_history.json"),
            ] {
                if let Ok(m) = fs::metadata(&candidate)
                    && m.is_file()
                {
                    let (_, msg_mtime) = file_timestamps_ms(&m);
                    mtime = mtime.max(msg_mtime);
                    let non_empty = m.len() > 2;
                    if !chosen_non_empty && (non_empty || msg_path.is_none()) {
                        msg_path = Some(candidate);
                        if non_empty {
                            chosen_non_empty = true;
                        }
                    }
                }
            }
            if let Some(sess) = parse_cline_session_dir(
                &path,
                ext_id,
                btime,
                mtime,
                msg_path,
                history_index.get(ext_id),
            ) {
                match deduped.get_mut(&sess.external_session_id) {
                    Some(existing) => merge_cline_session(existing, sess, &home_cwd),
                    None => {
                        deduped.insert(sess.external_session_id.clone(), sess);
                    }
                }
            }
        }
    }
    let mut out: Vec<DiscoveredSession> = deduped.into_values().collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

pub fn discover_cline_sessions_in(
    cline_data_dir: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let (history_index, history_stamp) = load_cline_task_history_index(cline_data_dir);
    let mut candidate_dirs: Vec<(PathBuf, String, i64, i64, FileStamp)> = Vec::new();
    for dir in collect_cline_session_roots(cline_data_dir) {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            // Follow valid symlinks via `fs::metadata(&path)` while skipping broken symlinks cleanly.
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if !meta.is_dir() {
                continue;
            }
            let Some(ext_id) = path
                .file_name()
                .and_then(|s| s.to_str())
                .map(ToOwned::to_owned)
            else {
                continue;
            };
            let (btime, mtime) = file_timestamps_ms(&meta);
            candidate_dirs.push((path, ext_id, btime, mtime, make_file_stamp(&meta)));
        }
    }
    candidate_dirs.sort_by_key(|c| std::cmp::Reverse(c.3));
    if project_cwd.is_none() {
        candidate_dirs.truncate(MAX_CLINE_DIRS.saturating_mul(3));
    }

    let mut batch_items = Vec::with_capacity(candidate_dirs.len());
    for (path, ext_id, btime, mut mtime, dir_stamp) in candidate_dirs {
        let mut msg_path: Option<PathBuf> = None;
        let mut chosen_non_empty = false;
        let mut combined_stamp = dir_stamp;
        combined_stamp.mtime_ns = combined_stamp.mtime_ns.max(history_stamp.mtime_ns);
        combined_stamp.len = combined_stamp.len.wrapping_add(history_stamp.len);

        for candidate in [
            path.join(format!("{ext_id}.messages.json")),
            path.join("ui_messages.json"),
            path.join("api_conversation_history.json"),
        ] {
            if let Ok(m) = fs::metadata(&candidate)
                && m.is_file()
            {
                let (_, msg_mtime) = file_timestamps_ms(&m);
                mtime = mtime.max(msg_mtime);
                let ms = make_file_stamp(&m);
                combined_stamp.mtime_ns = combined_stamp.mtime_ns.max(ms.mtime_ns);
                combined_stamp.len = combined_stamp.len.wrapping_add(ms.len);
                let non_empty = m.len() > 2;
                if !chosen_non_empty && (non_empty || msg_path.is_none()) {
                    msg_path = Some(candidate);
                    if non_empty {
                        chosen_non_empty = true;
                    }
                }
            }
        }
        let session_meta_name = format!("{ext_id}.json");
        for meta_name in [
            session_meta_name.as_str(),
            "metadata.json",
            "task_metadata.json",
        ] {
            if let Ok(mm) = fs::metadata(path.join(meta_name)) {
                let ms = make_file_stamp(&mm);
                combined_stamp.mtime_ns = combined_stamp.mtime_ns.max(ms.mtime_ns);
                combined_stamp.len = combined_stamp.len.wrapping_add(ms.len);
            }
        }
        batch_items.push((path, combined_stamp, (ext_id, btime, mtime, msg_path)));
    }

    let resolved = resolve_cached_file_sessions(
        batch_items,
        |path, _stamp, (ext_id, btime, mtime, msg_path)| {
            parse_cline_session_dir(
                path,
                &ext_id,
                btime,
                mtime,
                msg_path,
                history_index.get(&ext_id),
            )
        },
    );

    let home_cwd = default_home_cwd();
    let mut deduped: HashMap<String, DiscoveredSession> = HashMap::new();
    for sess in resolved {
        if !cwd_matches_project(&sess.cwd, project_cwd) {
            continue;
        }
        match deduped.get_mut(&sess.external_session_id) {
            Some(existing) => merge_cline_session(existing, sess, &home_cwd),
            None => {
                deduped.insert(sess.external_session_id.clone(), sess);
            }
        }
    }

    let mut out: Vec<DiscoveredSession> = deduped.into_values().collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out.truncate(MAX_CLINE_DIRS);
    out
}

fn parse_cline_session_dir(
    path: &Path,
    ext_id: &str,
    btime: i64,
    mtime: i64,
    msg_path: Option<PathBuf>,
    history_meta: Option<&ClineTaskHistoryMeta>,
) -> Option<DiscoveredSession> {
    let meta_val = read_cline_session_meta(path, ext_id);

    if meta_val
        .as_ref()
        .and_then(|v| {
            v.get("isSubagent")
                .or_else(|| v.get("is_subagent"))
                .and_then(Value::as_bool)
        })
        .unwrap_or(false)
    {
        return None;
    }

    let mut cwd_opt = meta_val
        .as_ref()
        .and_then(|v| {
            v.get("cwd")
                .or_else(|| v.get("workspace_root"))
                .or_else(|| v.get("workspaceRoot"))
                .or_else(|| v.get("workspace"))
                .or_else(|| v.get("workspacePath"))
                .or_else(|| v.get("cwdOnTaskInitialization"))
                .or_else(|| v.pointer("/origin/cwd"))
                .or_else(|| v.pointer("/metadata/cwd"))
                .or_else(|| v.pointer("/metadata/workspaceRoot"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| history_meta.and_then(|hm| hm.cwd.clone()));

    let mut title = meta_val.as_ref().and_then(|v| {
        v.get("title")
            .or_else(|| v.pointer("/metadata/title"))
            .and_then(Value::as_str)
            .map(clean_cline_title_candidate)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                v.get("prompt")
                    .or_else(|| v.get("task"))
                    .and_then(Value::as_str)
                    .map(clean_cline_title_candidate)
                    .filter(|s| !s.is_empty())
            })
    });

    let mut msg_updated_ms: Option<i64> = None;

    if let Some(ref mp) = msg_path
        && let Ok(meta) = fs::metadata(mp)
    {
        if (title.is_none() || cwd_opt.is_none() || msg_updated_ms.is_none())
            && let Ok(file) = File::open(mp)
        {
            let mut raw_buf = Vec::new();
            if file
                .take(HEAD_SCAN_MAX_BYTES)
                .read_to_end(&mut raw_buf)
                .is_ok()
            {
                let head = String::from_utf8_lossy(&raw_buf);
                if msg_updated_ms.is_none() {
                    msg_updated_ms = extract_cline_head_updated_at_ms(&head);
                }
                if cwd_opt.is_none()
                    && let Some(found_cwd) = extract_cline_env_cwd(&head)
                {
                    cwd_opt = Some(found_cwd);
                }
                if title.is_none()
                    && let Some(candidate) = extract_cline_head_title(&head)
                {
                    title = Some(candidate);
                }
            }
        }
        if (title.is_none() || cwd_opt.is_none() || msg_updated_ms.is_none())
            && meta.len() <= 256 * 1024
            && let Some(msg_doc) = read_json_file_bounded(mp, 256 * 1024)
        {
            if msg_updated_ms.is_none() {
                msg_updated_ms = msg_doc
                    .get("updated_at")
                    .or_else(|| msg_doc.get("updatedAt"))
                    .and_then(parse_cline_timestamp_ms)
                    .or_else(|| {
                        msg_doc
                            .as_array()
                            .or_else(|| msg_doc.get("messages").and_then(Value::as_array))
                            .and_then(|arr| {
                                arr.iter()
                                    .filter_map(|it| {
                                        it.get("ts")
                                            .or_else(|| it.get("timestamp"))
                                            .and_then(parse_cline_timestamp_ms)
                                    })
                                    .max()
                            })
                    });
            }
            if cwd_opt.is_none()
                && let Some(origin_cwd) = msg_doc
                    .pointer("/origin/cwd")
                    .or_else(|| msg_doc.pointer("/origin/workspaceRoot"))
                    .or_else(|| msg_doc.get("cwd"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                cwd_opt = Some(origin_cwd.to_owned());
            }
            if title.is_none()
                && let Ok(msgs) = parse_cline_history_value(&msg_doc)
                && let Some(chosen) = msgs
                    .iter()
                    .find(|m| m.role == HistoryRole::User)
                    .or_else(|| msgs.first())
            {
                let candidate = clean_cline_title_candidate(&chosen.text);
                if !candidate.is_empty() {
                    title = Some(candidate);
                }
            }
        }
    }
    if title.is_none() {
        title = history_meta.and_then(|hm| hm.title.clone());
    }
    let cwd = cwd_opt.unwrap_or_else(default_home_cwd);

    let created = meta_val
        .as_ref()
        .and_then(|v| {
            v.get("startedAt")
                .or_else(|| v.get("started_at"))
                .or_else(|| v.get("createdAt"))
                .or_else(|| v.get("created_at"))
                .or_else(|| v.get("ts"))
                .and_then(parse_cline_timestamp_ms)
        })
        .or_else(|| parse_cline_id_timestamp_ms(ext_id))
        .or_else(|| history_meta.and_then(|hm| hm.ts_ms))
        .unwrap_or(btime);

    let meta_updated = meta_val.as_ref().and_then(|v| {
        v.get("updatedAt")
            .or_else(|| v.get("updated_at"))
            .or_else(|| v.get("endedAt"))
            .or_else(|| v.get("ended_at"))
            .or_else(|| v.get("ts"))
            .and_then(parse_cline_timestamp_ms)
    });
    let updated = meta_updated
        .unwrap_or(mtime)
        .max(mtime)
        .max(msg_updated_ms.unwrap_or(0))
        .max(history_meta.and_then(|hm| hm.ts_ms).unwrap_or(0));

    Some(DiscoveredSession {
        engine: EngineKind::Cline,
        external_session_id: ext_id.to_owned(),
        title: title.unwrap_or_else(|| format!("Cline Session {}", short_id(ext_id))),
        cwd,
        created_at_ms: created,
        updated_at_ms: updated,
        source_path: msg_path,
    })
}

pub(crate) fn load_cline_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file =
        File::open(path).with_context(|| format!("open cline messages {}", path.display()))?;
    let mut raw_bytes = Vec::new();
    file.take(MAX_CLINE_HISTORY_BYTES)
        .read_to_end(&mut raw_bytes)
        .with_context(|| format!("read cline messages {}", path.display()))?;
    if raw_bytes.is_empty() {
        return Ok(Vec::new());
    }
    let val: Value = serde_json::from_slice(&raw_bytes)?;
    parse_cline_history_value(&val)
}

fn parse_cline_history_value(val: &Value) -> Result<Vec<DiscoveredHistoryMessage>> {
    let arr = val
        .as_array()
        .or_else(|| val.get("messages").and_then(Value::as_array));
    let Some(items) = arr else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    for item in items {
        if item.get("partial").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let role = match item.get("role").and_then(Value::as_str) {
            Some("user") => HistoryRole::User,
            Some("assistant") => HistoryRole::Assistant,
            None if item.get("type").and_then(Value::as_str) == Some("say") => {
                match item.get("say").and_then(Value::as_str) {
                    Some("task" | "user_feedback") => HistoryRole::User,
                    Some("text" | "completion_result") => HistoryRole::Assistant,
                    _ => continue,
                }
            }
            None if item.get("type").and_then(Value::as_str) == Some("ask")
                && item.get("ask").and_then(Value::as_str) == Some("followup") =>
            {
                let txt = item
                    .get("text")
                    .and_then(Value::as_str)
                    .and_then(|s| serde_json::from_str::<Value>(s).ok())
                    .and_then(|v| {
                        v.get("question")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned)
                    });
                if let Some(question) = txt.filter(|q| !q.trim().is_empty()) {
                    let ts = item
                        .get("ts")
                        .or_else(|| item.get("timestamp"))
                        .and_then(parse_cline_timestamp_ms)
                        .unwrap_or_else(now_ms);
                    out.push(DiscoveredHistoryMessage {
                        id: item.get("id").and_then(Value::as_str).map(ToOwned::to_owned),
                        role: HistoryRole::Assistant,
                        text: question.trim().to_owned(),
                        timestamp_ms: ts,
                    });
                }
                continue;
            }
            _ => continue,
        };
        let Some(raw_text) = item
            .get("content")
            .and_then(extract_text_from_content_value)
            .or_else(|| item.get("text").and_then(Value::as_str).map(ToOwned::to_owned))
        else {
            continue;
        };
        let cleaned = if role == HistoryRole::User {
            unwrap_cline_user_input(&raw_text)
        } else {
            raw_text.trim().to_owned()
        };
        if cleaned.is_empty() {
            continue;
        }
        let ts = item
            .get("ts")
            .or_else(|| item.get("timestamp"))
            .and_then(parse_cline_timestamp_ms)
            .unwrap_or_else(now_ms);
        out.push(DiscoveredHistoryMessage {
            id: item.get("id").and_then(Value::as_str).map(ToOwned::to_owned),
            role,
            text: cleaned,
            timestamp_ms: ts,
        });
    }
    Ok(out)
}

fn unescape_json_fragment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some('t') => out.push('\t'),
            Some('"') => out.push('"'),
            Some('\\') => out.push('\\'),
            Some('/') => out.push('/'),
            Some('u') => {
                let mut hex = String::with_capacity(4);
                for _ in 0..4 {
                    if let Some(hc) = chars.next() {
                        hex.push(hc);
                    }
                }
                if hex.len() == 4
                    && let Ok(code) = u32::from_str_radix(&hex, 16)
                    && let Some(decoded) = char::from_u32(code)
                {
                    out.push(decoded);
                }
            }
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

fn strip_cline_xml_block_any_attrs(input: &str, tag: &str) -> String {
    let open_prefix = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = input.to_owned();
    let mut search_from = 0usize;
    while let Some(rel) = out[search_from..].find(&open_prefix) {
        let start = search_from + rel;
        let after_name = start + open_prefix.len();
        let valid_tag_boundary = matches!(
            out.as_bytes().get(after_name).copied(),
            Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/')
        );
        if !valid_tag_boundary {
            search_from = after_name;
            continue;
        }
        if let Some(rel_close) = out[after_name..].find(&close) {
            let end = after_name + rel_close + close.len();
            out.replace_range(start..end, "\n");
            search_from = start;
        } else {
            // Truncated trailing noise block (e.g. `<environment_details>` cut at 64 KiB): drop tail.
            out.truncate(start);
            break;
        }
    }
    out
}

fn clean_cline_title_candidate(raw: &str) -> String {
    let unwrapped = unwrap_cline_user_input(raw);
    first_line_truncated(&unwrapped, MAX_TITLE_CHARS)
}

fn extract_cline_head_updated_at_ms(head: &str) -> Option<i64> {
    for marker in ["\"updated_at\":", "\"updatedAt\":"] {
        let Some(pos) = head.find(marker) else {
            continue;
        };
        let rest = head[pos + marker.len()..].trim_start();
        if let Some(after_quote) = rest.strip_prefix('"') {
            if let Some(end_q) = after_quote.find('"') {
                return parse_cline_timestamp_ms(&Value::String(after_quote[..end_q].to_owned()));
            }
        } else {
            let digits: String = rest
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            if let Ok(n) = digits.parse::<i64>() {
                return normalize_cline_epoch_i64(n);
            }
        }
    }
    None
}

fn extract_cline_head_title(head: &str) -> Option<String> {
    let decoded = unescape_json_fragment(head);
    for tag in ["user_input", "task", "feedback", "answer"] {
        if let Some(raw_req) = unwrap_tag(&decoded, tag) {
            let candidate = clean_cline_title_candidate(raw_req);
            if !candidate.is_empty() {
                return Some(candidate);
            }
        }
    }
    // Plain `"say": "task"` `"text": "..."` without `<task>` wrapper tags in newer Cline builds.
    if let Some(say_pos) = head.find("\"task\"") {
        let mut window_end = (say_pos + 4096).min(head.len());
        while window_end > say_pos && !head.is_char_boundary(window_end) {
            window_end -= 1;
        }
        let sub = &head[say_pos..window_end];
        if let Some(tpos) = sub.find("\"text\"") {
            let after_key = sub[tpos + 6..].trim_start();
            if let Some(after_colon) = after_key.strip_prefix(':') {
                let after_ws = after_colon.trim_start();
                if let Some(in_str) = after_ws.strip_prefix('"') {
                    let mut raw_lit = String::new();
                    let mut esc = false;
                    for ch in in_str.chars() {
                        if esc {
                            raw_lit.push('\\');
                            raw_lit.push(ch);
                            esc = false;
                        } else if ch == '\\' {
                            esc = true;
                        } else if ch == '"' {
                            break;
                        } else {
                            raw_lit.push(ch);
                        }
                    }
                    let unescaped = unescape_json_fragment(&raw_lit);
                    let candidate = clean_cline_title_candidate(&unescaped);
                    if !candidate.is_empty() {
                        return Some(candidate);
                    }
                }
            }
        }
    }
    None
}

fn extract_cline_env_cwd(text: &str) -> Option<String> {
    const MARKER: &str = "Current Working Directory (";
    let unescaped = unescape_json_fragment(text);
    let start = unescaped.find(MARKER)? + MARKER.len();
    let rest = &unescaped[start..];
    let line_end = rest.find(['\n', '\r']).unwrap_or(rest.len());
    let line = rest[..line_end].trim();
    let raw = line
        .strip_suffix(')')
        .or_else(|| line.rfind(')').map(|idx| &line[..idx]))?
        .trim();
    if raw.is_empty() {
        None
    } else {
        Some(raw.to_owned())
    }
}

fn unwrap_cline_user_input(raw: &str) -> String {
    let base = unwrap_tag(raw, "user_input")
        .or_else(|| unwrap_tag(raw, "task"))
        .or_else(|| unwrap_tag(raw, "feedback"))
        .or_else(|| unwrap_tag(raw, "answer"))
        .unwrap_or(raw);
    let mut cleaned = base.to_owned();
    for noise_tag in [
        "environment_details",
        "additional_data",
        "file_content",
        "folder_content",
        "git_status",
        "ide_opened_file",
        "ide_selection",
        "task_progress",
        "context",
    ] {
        cleaned = strip_cline_xml_block_any_attrs(&cleaned, noise_tag);
    }
    cleaned.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::local::test_temp_dir;

    #[test]
    fn cline_ui_messages_say_schema_and_env_cwd_fallback() {
        let root = test_temp_dir("cline-ui");
        let task_dir = root.join("tasks").join("1775000001");
        fs::create_dir_all(&task_dir).unwrap();
        let ui_msgs = serde_json::json!([
            {
                "ts": 1775000001000_i64,
                "type": "say",
                "say": "task",
                "text": "<task>Audit WebView RPC</task>\n<environment_details>\n# Current Working Directory (/tmp/cline-ws)\n</environment_details>"
            },
            {
                "ts": 1775000002000_i64,
                "type": "say",
                "say": "text",
                "partial": true,
                "text": "Streaming partial..."
            },
            {
                "ts": 1775000003000_i64,
                "type": "say",
                "say": "completion_result",
                "text": "Completed WebView RPC audit."
            }
        ]);
        let ui_path = task_dir.join("ui_messages.json");
        fs::write(&ui_path, ui_msgs.to_string()).unwrap();

        let found = discover_cline_sessions_in(&root, Some("/tmp/cline-ws"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].title, "Audit WebView RPC");
        assert_eq!(found[0].cwd, "/tmp/cline-ws");
        assert!(!cline_session_turn_open(&ui_path, "1775000001"));

        let hist = load_cline_history(&ui_path).unwrap();
        assert_eq!(hist.len(), 2);
        assert_eq!(hist[0].role, HistoryRole::User);
        assert_eq!(hist[0].text, "Audit WebView RPC");
        assert_eq!(hist[1].role, HistoryRole::Assistant);
        assert_eq!(hist[1].text, "Completed WebView RPC audit.");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cline_turn_open_distinguishes_streaming_inter_block_api_req_ask_and_ended_cli() {
        let root = test_temp_dir("cline-turns");

        // 1. Extension task between `reasoning(partial: false)` and `text` while `api_req_started`
        //    has no `cost` yet -> STILL OPEN!
        let t_stream = root.join("tasks").join("t-stream");
        fs::create_dir_all(&t_stream).unwrap();
        fs::write(
            t_stream.join("ui_messages.json"),
            serde_json::json!([
                { "ts": 1000, "type": "say", "say": "task", "text": "Fix bug" },
                { "ts": 1001, "type": "say", "say": "api_req_started", "text": "{\"request\":\"...\"}" },
                { "ts": 1002, "type": "say", "say": "reasoning", "partial": false, "text": "Finished thinking block" }
            ])
            .to_string(),
        )
        .unwrap();

        // 1b. Same sequence once `api_req_started` records `"cost"` and `text` finishes -> CLOSED
        let t_cost_done = root.join("tasks").join("t-cost-done");
        fs::create_dir_all(&t_cost_done).unwrap();
        fs::write(
            t_cost_done.join("ui_messages.json"),
            serde_json::json!([
                { "ts": 1000, "type": "say", "say": "task", "text": "Fix bug" },
                { "ts": 1001, "type": "say", "say": "api_req_started", "text": "{\"cost\":0.014}" },
                { "ts": 1002, "type": "say", "say": "text", "partial": false, "text": "All done." }
            ])
            .to_string(),
        )
        .unwrap();

        // 2. Extension task paused on `ask` (`command`, `followup`, `resume_task`) -> NOT OPEN
        let t_ask = root.join("tasks").join("t-ask");
        fs::create_dir_all(&t_ask).unwrap();
        fs::write(
            t_ask.join("ui_messages.json"),
            serde_json::json!([
                { "ts": 1000, "type": "say", "say": "task", "text": "Run cmd" },
                { "ts": 1002, "type": "ask", "ask": "command", "text": "ls -la" }
            ])
            .to_string(),
        )
        .unwrap();

        // 3. CLI session with live PID (current process) and open tool_use -> OPEN
        let s_live = root.join("sessions").join("s-live");
        fs::create_dir_all(&s_live).unwrap();
        fs::write(
            s_live.join("s-live.json"),
            serde_json::json!({
                "pid": std::process::id(),
                "status": "running",
                "cwd": "/tmp/cline-cli"
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            s_live.join("s-live.messages.json"),
            serde_json::json!({
                "version": 1,
                "sessionId": "s-live",
                "messages": [
                    { "role": "user", "content": [{ "type": "text", "text": "Check files" }] },
                    { "role": "assistant", "content": [{ "type": "tool_use", "name": "read_file" }] }
                ]
            })
            .to_string(),
        )
        .unwrap();

        // 4. CLI session with `ended_at` set despite trailing user message -> NOT OPEN
        let s_ended = root.join("sessions").join("s-ended");
        fs::create_dir_all(&s_ended).unwrap();
        fs::write(
            s_ended.join("s-ended.json"),
            serde_json::json!({
                "pid": std::process::id(),
                "status": "aborted",
                "ended_at": "2026-12-03T00:00:00Z",
                "exit_code": 130,
                "cwd": "/tmp/cline-cli"
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            s_ended.join("s-ended.messages.json"),
            serde_json::json!({
                "version": 1,
                "sessionId": "s-ended",
                "messages": [
                    { "role": "user", "content": [{ "type": "text", "text": "Aborted prompt" }] }
                ]
            })
            .to_string(),
        )
        .unwrap();

        assert!(cline_session_dir_turn_open(&t_stream, "t-stream"));
        assert!(!cline_session_dir_turn_open(&t_cost_done, "t-cost-done"));
        assert!(!cline_session_dir_turn_open(&t_ask, "t-ask"));
        assert!(cline_session_dir_turn_open(&s_live, "s-live"));
        assert!(!cline_session_dir_turn_open(&s_ended, "s-ended"));

        let open_all = discover_cline_open_turn_sessions(&root);
        let ids: Vec<&str> = open_all
            .iter()
            .map(|s| s.external_session_id.as_str())
            .collect();
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&"t-stream"));
        assert!(ids.contains(&"s-live"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cline_deduplicates_sessions_and_tasks_hydrates_task_history_and_normalizes_seconds_vs_ms() {
        let root = test_temp_dir("cline-dual-dedup");
        let target_cwd = "/private/tmp/cline-parens (2026)/proj";

        // 1. Extension task directory lacking inline `<environment_details>` cwd, hydrated from `state/taskHistory.json`
        let ext_task_id = "1775000500";
        let task_dir = root.join("tasks").join(ext_task_id);
        fs::create_dir_all(&task_dir).unwrap();
        fs::write(
            task_dir.join("ui_messages.json"),
            serde_json::json!([
                {
                    "ts": 1_775_000_500_i64, // seconds!
                    "type": "say",
                    "say": "task",
                    "text": "<user_input mode=\"act\">Clean XML title\nSecond line</user_input>\n<file_content path=\"a.rs\">fn main() {}</file_content>\n<environment_details>\n# Unclosed tail"
                },
                {
                    "ts": 1_775_000_505_250_i64, // milliseconds!
                    "type": "say",
                    "say": "completion_result",
                    "text": "Done"
                }
            ])
            .to_string(),
        )
        .unwrap();

        let state_dir = root.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        fs::write(
            state_dir.join("taskHistory.json"),
            serde_json::json!([
                {
                    "id": ext_task_id,
                    "ts": 1_775_000_510_i64, // seconds -> 1_775_000_510_000 ms
                    "task": "<task>Fallback taskHistory title</task>",
                    "cwdOnTaskInitialization": target_cwd
                }
            ])
            .to_string(),
        )
        .unwrap();

        // 2. Duplicate entry under `sessions/<id>` with generic metadata to verify deduplication merges cleanly
        let dup_session_dir = root.join("sessions").join(ext_task_id);
        fs::create_dir_all(&dup_session_dir).unwrap();
        fs::write(
            dup_session_dir.join(format!("{ext_task_id}.json")),
            serde_json::json!({
                "session_id": ext_task_id,
                "started_at": 1_775_000_500_i64,
                "status": "completed"
            })
            .to_string(),
        )
        .unwrap();

        // Match via `/tmp/...` symlink alias against `/private/tmp/...` containing parentheses!
        let found = discover_cline_sessions_in(&root, Some("/tmp/cline-parens (2026)/proj"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].external_session_id, ext_task_id);
        assert_eq!(found[0].title, "Clean XML title");
        assert_eq!(found[0].cwd, target_cwd);
        assert_eq!(found[0].created_at_ms, 1_775_000_500_000);
        assert!(found[0].updated_at_ms >= 1_775_000_510_000);

        let hist = load_cline_history(&task_dir.join("ui_messages.json")).unwrap();
        assert_eq!(hist.len(), 2);
        assert_eq!(hist[0].timestamp_ms, 1_775_000_500_000);
        assert_eq!(hist[1].timestamp_ms, 1_775_000_505_250);

        let _ = fs::remove_dir_all(&root);
    }
}
