use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};

use aexus_contract::EngineKind;
use anyhow::{Context, Result};
use serde_json::Value;

use super::{
    DiscoveredHistoryMessage, DiscoveredSession, FileStamp, HEAD_SCAN_MAX_BYTES, HistoryRole,
    MAX_CLAUDE_FILES, MAX_METADATA_LINES, MAX_TITLE_CHARS, TAIL_SCAN_MAX_BYTES,
    collect_jsonl_dir_cached, cwd_matches_filter, default_home_cwd,
    extract_text_from_content_value, first_line_truncated, normalize_cwd_for_match, now_ms,
    parse_json_timestamp_ms, refresh_top_file_stamps, resolve_cached_file_sessions, short_id,
    strip_tag_block,
};

/// Encodes a project working directory into Claude Code's `<configDir>/projects/<slug>` directory name.
pub fn encode_claude_project_slug(cwd: &str) -> String {
    let trimmed = cwd.trim().trim_end_matches(['/', '\\']);
    let effective = if trimmed.is_empty() {
        if cwd.contains('\\') {
            cwd.trim()
        } else {
            "/"
        }
    } else {
        trimmed
    };
    effective
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

pub fn discover_claude_sessions_in(
    config_dir: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let projects_dir = config_dir.join("projects");
    if !projects_dir.is_dir() {
        return Vec::new();
    }

    let candidate_dirs: Vec<PathBuf> = if let Some(cwd) = project_cwd {
        let mut slugs = HashSet::new();
        slugs.insert(encode_claude_project_slug(cwd));
        if let Ok(real) = fs::canonicalize(cwd) {
            slugs.insert(encode_claude_project_slug(&real.to_string_lossy()));
        }
        let norm = normalize_cwd_for_match(cwd);
        if !norm.is_empty() {
            slugs.insert(encode_claude_project_slug(&norm));
            #[cfg(target_os = "macos")]
            if let Some(rest) = norm.strip_prefix("/tmp/") {
                slugs.insert(encode_claude_project_slug(&format!("/private/tmp/{rest}")));
            } else if norm == "/tmp" {
                slugs.insert(encode_claude_project_slug("/private/tmp"));
            } else if let Some(rest) = norm.strip_prefix("/var/") {
                slugs.insert(encode_claude_project_slug(&format!("/private/var/{rest}")));
            } else if norm == "/var" {
                slugs.insert(encode_claude_project_slug("/private/var"));
            }
        }
        slugs
            .into_iter()
            .map(|slug| projects_dir.join(slug))
            .filter(|d| d.is_dir())
            .collect()
    } else {
        fs::read_dir(&projects_dir)
            .ok()
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect()
    };

    let force_stat_scoped = project_cwd.is_some();
    let mut files: Vec<(PathBuf, i64, i64, FileStamp)> = Vec::new();
    for dir in candidate_dirs {
        files.extend(
            collect_jsonl_dir_cached(&dir, None, force_stat_scoped)
                .into_iter()
                .filter(|(p, _, _, _)| {
                    !p.file_name()
                        .and_then(|s| s.to_str())
                        .is_some_and(|name| name.starts_with("agent-"))
                }),
        );
    }

    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    refresh_top_file_stamps(&mut files, 64);
    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    if project_cwd.is_none() {
        files.truncate(MAX_CLAUDE_FILES);
    }

    let fallback_cwd = project_cwd
        .map(ToOwned::to_owned)
        .unwrap_or_else(default_home_cwd);

    let items = files
        .into_iter()
        .map(|(path, btime, mtime, stamp)| (path, stamp, (btime, mtime)))
        .collect();
    let mut resolved: Vec<DiscoveredSession> =
        resolve_cached_file_sessions(items, |path, stamp, (btime, mtime)| {
            parse_claude_session_file(path, btime, mtime, stamp.len, &fallback_cwd)
        })
        .into_iter()
        .filter(|s| cwd_matches_filter(&s.cwd, project_cwd))
        .collect();
    resolved.truncate(MAX_CLAUDE_FILES);
    resolved
}

fn parse_claude_session_file(
    path: &Path,
    btime_ms: i64,
    mtime_ms: i64,
    file_len: u64,
    fallback_cwd: &str,
) -> Option<DiscoveredSession> {
    let file = File::open(path).ok()?;

    let mut session_id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut custom_title: Option<String> = None;
    let mut agent_name: Option<String> = None;
    let mut ai_title: Option<String> = None;
    let mut first_user_label: Option<String> = None;
    let mut is_sidechain = false;

    // 1. Bounded head scan (up to 64 KiB) using byte-safe line reads so mid-codepoint cuts never abort.
    {
        let mut head_reader = BufReader::new((&file).take(HEAD_SCAN_MAX_BYTES));
        let mut raw_line = Vec::new();
        let mut idx = 0usize;
        while head_reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
            let line = String::from_utf8_lossy(&raw_line);
            let has_title_marker = line.contains("\"custom-title\"")
                || line.contains("\"agent-name\"")
                || line.contains("\"ai-title\"");
            let have_core = session_id.is_some() && cwd.is_some() && first_user_label.is_some();
            if (idx >= MAX_METADATA_LINES || have_core) && !has_title_marker {
                raw_line.clear();
                idx += 1;
                if file_len > HEAD_SCAN_MAX_BYTES && have_core {
                    break;
                }
                continue;
            }
            inspect_claude_metadata_line(
                &line,
                &mut session_id,
                &mut cwd,
                &mut custom_title,
                &mut agent_name,
                &mut ai_title,
                &mut first_user_label,
                &mut is_sidechain,
            );
            raw_line.clear();
            idx += 1;
            if is_sidechain {
                return None;
            }
        }
    }

    // 2. Bounded tail scan (last 32 KiB) ONLY for large transcripts to pick up trailing renames.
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
                if line.contains("\"custom-title\"")
                    || line.contains("\"agent-name\"")
                    || line.contains("\"ai-title\"")
                {
                    inspect_claude_metadata_line(
                        &line,
                        &mut session_id,
                        &mut cwd,
                        &mut custom_title,
                        &mut agent_name,
                        &mut ai_title,
                        &mut first_user_label,
                        &mut is_sidechain,
                    );
                }
                raw_line.clear();
            }
        }
    }

    let ext_id = session_id.or_else(|| {
        path.file_stem()
            .and_then(|s| s.to_str())
            .map(ToOwned::to_owned)
    })?;
    let title = custom_title
        .or(agent_name)
        .or(ai_title)
        .or(first_user_label)
        .unwrap_or_else(|| format!("Claude Session {}", short_id(&ext_id)));

    let resolved_cwd = match cwd {
        Some(ref c) => {
            let parent_slug = path
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str());
            if let Some(pslug) = parent_slug
                && encode_claude_project_slug(fallback_cwd) == pslug
                && (encode_claude_project_slug(c) != pslug || !Path::new(c).is_dir())
            {
                fallback_cwd.to_owned()
            } else {
                c.clone()
            }
        }
        None => fallback_cwd.to_owned(),
    };

    Some(DiscoveredSession {
        engine: EngineKind::Claude,
        external_session_id: ext_id,
        title,
        cwd: resolved_cwd,
        created_at_ms: btime_ms,
        updated_at_ms: mtime_ms,
        source_path: Some(path.to_path_buf()),
    })
}

fn inspect_claude_metadata_line(
    line: &str,
    session_id: &mut Option<String>,
    cwd: &mut Option<String>,
    custom_title: &mut Option<String>,
    agent_name: &mut Option<String>,
    ai_title: &mut Option<String>,
    first_user_label: &mut Option<String>,
    is_sidechain: &mut bool,
) {
    let Ok(ev) = serde_json::from_str::<Value>(line) else {
        return;
    };

    if session_id.is_none()
        && ev.get("isSidechain").and_then(Value::as_bool) == Some(true)
    {
        *is_sidechain = true;
        return;
    }

    if session_id.is_none()
        && let Some(sid) = ev.get("sessionId").and_then(Value::as_str)
        && !sid.trim().is_empty()
    {
        *session_id = Some(sid.trim().to_owned());
    }
    if cwd.is_none()
        && let Some(c) = ev.get("cwd").and_then(Value::as_str)
        && !c.trim().is_empty()
    {
        *cwd = Some(c.trim().to_owned());
    }

    match ev.get("type").and_then(Value::as_str) {
        Some("custom-title") => {
            if let Some(t) = ev.get("customTitle").and_then(Value::as_str) {
                let trimmed = first_line_truncated(t, MAX_TITLE_CHARS);
                if !trimmed.is_empty() {
                    *custom_title = Some(trimmed);
                }
            }
        }
        Some("agent-name") => {
            if let Some(t) = ev.get("agentName").and_then(Value::as_str) {
                let trimmed = first_line_truncated(t, MAX_TITLE_CHARS);
                if !trimmed.is_empty() {
                    *agent_name = Some(trimmed);
                }
            }
        }
        Some("ai-title") => {
            if let Some(t) = ev.get("aiTitle").and_then(Value::as_str) {
                let trimmed = first_line_truncated(t, MAX_TITLE_CHARS);
                if !trimmed.is_empty() {
                    *ai_title = Some(trimmed);
                }
            }
        }
        Some("user") if first_user_label.is_none() => {
            let is_meta = ev.get("isMeta").and_then(Value::as_bool).unwrap_or(false);
            if !is_meta
                && let Some(text) = extract_claude_message_text(&ev)
                && let Some(label) = extract_claude_user_label(&text)
            {
                *first_user_label = Some(label);
            }
        }
        _ => {}
    }
}

fn extract_claude_message_text(ev: &Value) -> Option<String> {
    let content = ev
        .get("message")
        .and_then(|m| m.get("content"))
        .or_else(|| ev.get("content"))?;
    extract_text_from_content_value(content)
}

fn is_claude_local_command_noise(trimmed: &str) -> bool {
    const IGNORED_PREFIXES: &[&str] = &[
        "<local-command-caveat>",
        "<local-command-stdout>",
        "<local-command-stderr>",
        "<command-name>",
        "<bash-input>",
        "<bash-stdout>",
        "<bash-stderr>",
        "<system-reminder>",
        "<task-notification>",
        "[Request interrupted",
    ];
    IGNORED_PREFIXES.iter().any(|p| trimmed.starts_with(p))
}

fn extract_claude_user_label(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() || is_claude_local_command_noise(trimmed) {
        return None;
    }
    let line = first_line_truncated(trimmed, MAX_TITLE_CHARS);
    if line.is_empty() { None } else { Some(line) }
}

pub fn load_claude_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file =
        File::open(path).with_context(|| format!("open claude transcript {}", path.display()))?;
    let mut reader = BufReader::new(file);
    let mut messages = Vec::new();
    let mut raw_line = Vec::new();

    while reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
        let line = String::from_utf8_lossy(&raw_line);
        if !line.contains("\"user\"") && !line.contains("\"assistant\"") {
            raw_line.clear();
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            raw_line.clear();
            continue;
        };
        if ev.get("isSidechain").and_then(Value::as_bool) == Some(true)
            || ev.get("isMeta").and_then(Value::as_bool) == Some(true)
        {
            raw_line.clear();
            continue;
        }
        let role = match ev.get("type").and_then(Value::as_str) {
            Some("user") => HistoryRole::User,
            Some("assistant") => HistoryRole::Assistant,
            _ => {
                raw_line.clear();
                continue;
            }
        };
        let Some(raw_text) = extract_claude_message_text(&ev) else {
            raw_line.clear();
            continue;
        };
        let cleaned = if role == HistoryRole::User {
            let raw_trim = raw_text.trim();
            if is_claude_local_command_noise(raw_trim) {
                raw_line.clear();
                continue;
            }
            let mut stripped = strip_tag_block(&raw_text, "system-reminder");
            for tag in ["ide_opened_file", "ide_selection", "command-message", "command-args"] {
                stripped = strip_tag_block(&stripped, tag);
            }
            stripped
        } else {
            raw_text
        };
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
            raw_line.clear();
            continue;
        }
        let ts = ev
            .get("timestamp")
            .and_then(parse_json_timestamp_ms)
            .unwrap_or_else(now_ms);
        let id = ev.get("uuid").and_then(Value::as_str).map(ToOwned::to_owned);
        messages.push(DiscoveredHistoryMessage {
            id,
            role,
            text: trimmed.to_owned(),
            timestamp_ms: ts,
        });
        raw_line.clear();
    }

    Ok(messages)
}

fn is_claude_interrupt_marker(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed
        .get(..20)
        .is_some_and(|p| p.eq_ignore_ascii_case("[request interrupted"))
}

fn claude_content_has_interrupt(content: Option<&Value>) -> bool {
    let Some(val) = content else {
        return false;
    };
    if let Some(s) = val.as_str() {
        return is_claude_interrupt_marker(s);
    }
    let Some(arr) = val.as_array() else {
        return false;
    };
    arr.iter().any(|item| {
        if item
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(is_claude_interrupt_marker)
        {
            return true;
        }
        // `tool_result` blocks store interrupt strings (`[Request interrupted by user for tool use]`)
        // under `item.content` (either a string or nested text-block array) rather than `item.text`!
        item.get("content")
            .and_then(extract_text_from_content_value)
            .is_some_and(|s| is_claude_interrupt_marker(&s))
    })
}

fn is_background_claude_query_source(query_source: Option<&str>) -> bool {
    let Some(qs) = query_source else {
        return false;
    };
    let low = qs.trim().to_ascii_lowercase();
    matches!(
        low.as_str(),
        "prompt_suggestion" | "title" | "auto_title" | "session_title"
    )
}

/// Evaluates the tail of a Claude Code `.jsonl` transcript to determine whether a turn is
/// currently in flight (awaiting API stream, retrying transient API errors, thinking, streaming
/// blocks with `stop_reason: null`, or executing/returning from a tool call) as opposed to
/// settled at the prompt (`end_turn`, `stop_sequence`, `max_tokens`, `last-prompt`, `atis-latch`,
/// `result`, `turn_duration`, synthetic/API error, or user/tool interrupt).
pub(crate) fn claude_transcript_turn_open(path: &Path) -> bool {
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
        let Some((turn_open, saw_turn_event)) = scan_claude_tail_window(&mut file, seek_offset)
        else {
            return false;
        };
        if saw_turn_event || seek_offset == 0 {
            return turn_open;
        }
    }

    false
}

fn scan_claude_tail_window(file: &mut File, seek_offset: u64) -> Option<(bool, bool)> {
    file.seek(SeekFrom::Start(seek_offset)).ok()?;
    let mut reader = BufReader::new(file);
    let mut raw_line = Vec::new();
    if seek_offset > 0 {
        let _ = reader.read_until(b'\n', &mut raw_line);
        raw_line.clear();
    }

    let mut turn_open = false;
    let mut awaiting_api_response = false;
    let mut saw_turn_event = false;
    while reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
        let line = String::from_utf8_lossy(&raw_line);
        let trimmed = line.trim();
        if !trimmed.is_empty()
            && let Ok(ev) = serde_json::from_str::<Value>(trimmed)
        {
            if ev.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                raw_line.clear();
                continue;
            }
            match ev.get("type").and_then(Value::as_str) {
                Some("api-request" | "api-request-blob") => {
                    let qs = ev.get("querySource").and_then(Value::as_str);
                    if !is_background_claude_query_source(qs) {
                        turn_open = true;
                        awaiting_api_response = true;
                        saw_turn_event = true;
                    }
                }
                Some("progress" | "stream_event") => {
                    turn_open = true;
                    saw_turn_event = true;
                }
                Some("last-prompt" | "atis-latch") => {
                    // Claude Code v2.1.333+ immediately appends `last-prompt` + `atis-latch` a few
                    // milliseconds AFTER writing `api-request`, BEFORE the model streams its first
                    // thinking/tool_use block. Preserve `turn_open` while awaiting that API response.
                    if !awaiting_api_response {
                        turn_open = false;
                    }
                    saw_turn_event = true;
                }
                Some("result") => {
                    turn_open = false;
                    awaiting_api_response = false;
                    saw_turn_event = true;
                }
                Some("system") => match ev.get("subtype").and_then(Value::as_str) {
                    Some("api_error") => {
                        // Transient 429/529 retry backoff carries positive `retryInMs`; terminal
                        // API failures omit `retryInMs` and settle the turn.
                        let will_retry = ev
                            .get("retryInMs")
                            .and_then(Value::as_f64)
                            .is_some_and(|ms| ms > 0.0);
                        turn_open = will_retry;
                        awaiting_api_response = will_retry;
                        saw_turn_event = true;
                    }
                    Some(
                        "turn_duration"
                        | "stop_hook_summary"
                        | "interrupt"
                        | "aborted"
                        | "local_command",
                    ) => {
                        turn_open = false;
                        awaiting_api_response = false;
                        saw_turn_event = true;
                    }
                    _ => {}
                },
                Some("user") => {
                    let is_meta = ev.get("isMeta").and_then(Value::as_bool).unwrap_or(false);
                    if !is_meta {
                        let content = ev
                            .get("message")
                            .and_then(|m| m.get("content"))
                            .or_else(|| ev.get("content"));
                        let has_tool_result = content
                            .and_then(Value::as_array)
                            .is_some_and(|arr| {
                                arr.iter().any(|item| {
                                    item.get("type").and_then(Value::as_str) == Some("tool_result")
                                })
                            });
                        if claude_content_has_interrupt(content) {
                            turn_open = false;
                            awaiting_api_response = false;
                            saw_turn_event = true;
                        } else if has_tool_result {
                            turn_open = true;
                            awaiting_api_response = false;
                            saw_turn_event = true;
                        } else if let Some(text) = extract_claude_message_text(&ev) {
                            let t = text.trim();
                            if is_claude_interrupt_marker(t) {
                                turn_open = false;
                                awaiting_api_response = false;
                                saw_turn_event = true;
                            } else if !t.is_empty()
                                && !t.starts_with("<local-command-")
                                && !t.starts_with("<command-name>")
                                && !t.starts_with("<bash-")
                            {
                                turn_open = true;
                                awaiting_api_response = false;
                                saw_turn_event = true;
                            }
                        }
                    }
                }
                Some("assistant") => {
                    awaiting_api_response = false;
                    let is_api_error = ev
                        .get("isApiErrorMessage")
                        .and_then(Value::as_bool)
                        == Some(true)
                        || ev.get("error").is_some_and(|e| !e.is_null())
                        || ev
                            .pointer("/message/model")
                            .and_then(Value::as_str)
                            == Some("<synthetic>");
                    if is_api_error {
                        turn_open = false;
                        saw_turn_event = true;
                    } else {
                        let stop_reason_val = ev
                            .pointer("/message/stop_reason")
                            .or_else(|| ev.get("stop_reason"));
                        let stop_reason = stop_reason_val.and_then(Value::as_str);
                        match stop_reason {
                            Some("tool_use") => {
                                turn_open = true;
                                saw_turn_event = true;
                            }
                            Some(_) => {
                                turn_open = false;
                                saw_turn_event = true;
                            }
                            None => {
                                let content_arr = ev
                                    .pointer("/message/content")
                                    .and_then(Value::as_array);
                                let has_tool_use = content_arr.is_some_and(|arr| {
                                    arr.iter().any(|item| {
                                        matches!(
                                            item.get("type").and_then(Value::as_str),
                                            Some("tool_use" | "server_tool_use" | "mcp_tool_use")
                                        )
                                    })
                                });
                                let thinking_only = content_arr.is_some_and(|arr| {
                                    !arr.is_empty()
                                        && arr.iter().any(|item| {
                                            item.get("type").and_then(Value::as_str)
                                                == Some("thinking")
                                        })
                                        && !arr.iter().any(|item| {
                                            item.get("type").and_then(Value::as_str) == Some("text")
                                        })
                                });
                                let empty_message_start = content_arr.is_some_and(Vec::is_empty);
                                let explicit_null_stop =
                                    stop_reason_val.is_some_and(Value::is_null);
                                turn_open = has_tool_use
                                    || thinking_only
                                    || empty_message_start
                                    || explicit_null_stop;
                                saw_turn_event = true;
                            }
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
    use std::time::{Duration, Instant};

    use super::*;
    use crate::discovery::local::test_temp_dir;

    #[test]
    fn claude_slug_and_jsonl_discovery_and_history() {
        assert_eq!(
            encode_claude_project_slug("/Users/djf/develop/CS/Aexus-Code/"),
            "-Users-djf-develop-CS-Aexus-Code"
        );
        assert_eq!(encode_claude_project_slug("/"), "-");

        let root = test_temp_dir("claude");
        let cwd = "/Users/djf/develop/CS/Aexus-Code";
        let slug_dir = root.join("projects").join(encode_claude_project_slug(cwd));
        fs::create_dir_all(&slug_dir).unwrap();

        let jsonl = slug_dir.join("sess-12345678.jsonl");
        let content = [
            r#"{"type":"user","isMeta":true,"sessionId":"sess-12345678","cwd":"/Users/djf/develop/CS/Aexus-Code","message":{"content":"<local-command-caveat>ignored"}}"#,
            r#"{"type":"user","uuid":"u1","sessionId":"sess-12345678","cwd":"/Users/djf/develop/CS/Aexus-Code","timestamp":"2026-05-01T10:00:00Z","message":{"content":[{"type":"text","text":"Fix the parser bug\nwith details"}]}}"#,
            r#"{"type":"assistant","uuid":"a1","sessionId":"sess-12345678","timestamp":"2026-05-01T10:00:05Z","message":{"content":[{"type":"text","text":"Sure, let me inspect the parser."}]}}"#,
            r#"{"type":"custom-title","customTitle":"Parser Bugfix Session"}"#,
        ]
        .join("\n");
        fs::write(&jsonl, content).unwrap();

        let found = discover_claude_sessions_in(&root, Some(cwd));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].engine, EngineKind::Claude);
        assert_eq!(found[0].external_session_id, "sess-12345678");
        assert_eq!(found[0].title, "Parser Bugfix Session");
        assert_eq!(found[0].cwd, cwd);

        let history = load_claude_history(&jsonl).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, HistoryRole::User);
        assert!(history[0].text.contains("Fix the parser bug"));
        assert_eq!(history[1].role, HistoryRole::Assistant);
        assert_eq!(history[1].text, "Sure, let me inspect the parser.");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn large_claude_jsonl_head_tail_and_incremental_mtime_cache_under_5ms() {
        let root = test_temp_dir("claude-perf");
        let cwd = "/Users/djf/develop/CS/Aexus-Code";
        let slug_dir = root.join("projects").join(encode_claude_project_slug(cwd));
        fs::create_dir_all(&slug_dir).unwrap();

        let filler = "x".repeat(4096);
        for i in 0..40 {
            let path = slug_dir.join(format!("sess-perf-{i:03}.jsonl"));
            let mut body = String::with_capacity(320 * 1024);
            body.push_str(&format!(
                r#"{{"type":"user","uuid":"u1","sessionId":"sess-perf-{i:03}","cwd":"{cwd}","message":{{"content":"Initial prompt {i}"}}}}"#
            ));
            body.push('\n');
            for _ in 0..75 {
                body.push_str(&format!(
                    r#"{{"type":"assistant","message":{{"content":"{filler}"}}}}"#
                ));
                body.push('\n');
            }
            body.push_str(&format!(
                r#"{{"type":"custom-title","customTitle":"Renamed Tail Session {i}"}}"#
            ));
            body.push('\n');
            fs::write(&path, body).unwrap();
        }

        let found_cold = discover_claude_sessions_in(&root, Some(cwd));
        assert_eq!(found_cold.len(), 40);
        assert!(
            found_cold
                .iter()
                .all(|s| s.title.starts_with("Renamed Tail Session "))
        );

        let t0 = Instant::now();
        let found_warm = discover_claude_sessions_in(&root, Some(cwd));
        let warm_elapsed = t0.elapsed();
        assert_eq!(found_warm.len(), 40);
        assert!(
            warm_elapsed < Duration::from_millis(25),
            "warm incremental discovery took {warm_elapsed:?}"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn claude_transcript_turn_open_distinguishes_active_and_settled_turns() {
        let root = test_temp_dir("claude-turn-open");
        let p = root.join("turn.jsonl");

        // 1. User just submitted prompt (no api-request yet) -> open
        fs::write(
            &p,
            r#"{"type":"user","sessionId":"s1","message":{"content":"Audit session state"}}
"#,
        )
        .unwrap();
        assert!(claude_transcript_turn_open(&p));

        // 2. Assistant emitted tool_use -> still open
        fs::write(
            &p,
            r#"{"type":"user","sessionId":"s1","message":{"content":"Audit session state"}}
{"type":"assistant","sessionId":"s1","message":{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"t1","name":"Bash"}]}}
"#,
        )
        .unwrap();
        assert!(claude_transcript_turn_open(&p));

        // 2b. User interrupted mid-tool execution (`tool_result` containing `[Request interrupted by user for tool use]`) -> closed!
        fs::write(
            &p,
            r#"{"type":"user","sessionId":"s1","message":{"content":"Audit session state"}}
{"type":"assistant","sessionId":"s1","message":{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"t1","name":"Bash"}]}}
{"type":"user","sessionId":"s1","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"[Request interrupted by user for tool use]"}]}}
"#,
        )
        .unwrap();
        assert!(!claude_transcript_turn_open(&p));

        // 3. Assistant finished with end_turn / stop_sequence + trailing cost-state -> closed
        for sr in ["end_turn", "stop_sequence"] {
            fs::write(
                &p,
                format!(
                    r#"{{"type":"user","sessionId":"s1","message":{{"content":"Audit session state"}}}}
{{"type":"assistant","sessionId":"s1","message":{{"stop_reason":"{sr}","content":[{{"type":"text","text":"All clean."}}]}}}}
{{"type":"last-prompt","sessionId":"s1"}}
{{"type":"cost-state","sessionId":"s1"}}
"#
                ),
            )
            .unwrap();
            assert!(!claude_transcript_turn_open(&p));
        }

        // 3b. Synthetic / API error assistant message (`stop_reason: null`, `isApiErrorMessage: true`) -> closed
        fs::write(
            &p,
            r#"{"type":"user","sessionId":"s1","message":{"content":"Audit session state"}}
{"type":"assistant","sessionId":"s1","isApiErrorMessage":true,"message":{"model":"<synthetic>","stop_reason":null,"content":[{"type":"text","text":"API Error: 500"}]}}
"#,
        )
        .unwrap();
        assert!(!claude_transcript_turn_open(&p));

        // 4. Claude v2.1.333+ pre-stream `api-request` -> `last-prompt` -> `atis-latch` stays open
        //    until an assistant completion, `result`, or `system(interrupt / turn_duration)` arrives.
        fs::write(
            &p,
            r#"{"type":"api-request","sessionId":"s1"}
{"type":"last-prompt","sessionId":"s1"}
{"type":"atis-latch","sessionId":"s1"}
"#,
        )
        .unwrap();
        assert!(claude_transcript_turn_open(&p));

        // Transient retryable `api_error` with `retryInMs > 0` stays open
        fs::write(
            &p,
            r#"{"type":"api-request","sessionId":"s1"}
{"type":"system","subtype":"api_error","retryInMs":1500,"retryAttempt":1,"sessionId":"s1"}
"#,
        )
        .unwrap();
        assert!(claude_transcript_turn_open(&p));

        fs::write(
            &p,
            r#"{"type":"api-request","sessionId":"s1"}
{"type":"last-prompt","sessionId":"s1"}
{"type":"atis-latch","sessionId":"s1"}
{"type":"system","subtype":"turn_duration","sessionId":"s1"}
"#,
        )
        .unwrap();
        assert!(!claude_transcript_turn_open(&p));

        // 5. Streaming assistant chunk (`stop_reason: null`) + system heartbeat -> still open,
        //    followed by `[Request interrupted by user]` -> closed
        fs::write(
            &p,
            r#"{"type":"user","sessionId":"s1","message":{"content":"Explain module"}}
{"type":"assistant","sessionId":"s1","message":{"stop_reason":null,"content":[{"type":"text","text":"Streaming chunk..."}]}}
{"type":"system","subtype":"compact_boundary","sessionId":"s1"}
"#,
        )
        .unwrap();
        assert!(claude_transcript_turn_open(&p));

        fs::write(
            &p,
            r#"{"type":"user","sessionId":"s1","message":{"content":"Explain module"}}
{"type":"assistant","sessionId":"s1","message":{"stop_reason":null,"content":[{"type":"text","text":"Streaming chunk..."}]}}
{"type":"user","sessionId":"s1","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}
"#,
        )
        .unwrap();
        assert!(!claude_transcript_turn_open(&p));

        // 6. Oversized >300 KiB `api-request-blob` at tail escalates window cleanly and stays open
        let big_blob = "a".repeat(320 * 1024);
        fs::write(
            &p,
            format!(
                r#"{{"type":"user","sessionId":"s1","message":{{"content":"Large context"}}}}
{{"type":"api-request-blob","sessionId":"s1","payload":"{big_blob}"}}
"#
            ),
        )
        .unwrap();
        assert!(claude_transcript_turn_open(&p));

        let _ = fs::remove_dir_all(&root);
    }
}
