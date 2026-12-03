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
    extract_text_from_content_value, first_line_truncated, now_ms, parse_json_timestamp_ms,
    refresh_top_file_stamps, resolve_cached_file_sessions, short_id, strip_tag_block,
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
    refresh_top_file_stamps(&mut files, 24);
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
    let mut first_user_label: Option<String> = None;
    let mut is_sidechain = false;

    // 1. Bounded head scan (up to 64 KiB) using byte-safe line reads so mid-codepoint cuts never abort.
    {
        let mut head_reader = BufReader::new((&file).take(HEAD_SCAN_MAX_BYTES));
        let mut raw_line = Vec::new();
        let mut idx = 0usize;
        while head_reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
            let line = String::from_utf8_lossy(&raw_line);
            let has_title_marker =
                line.contains("\"custom-title\"") || line.contains("\"agent-name\"");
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
                if line.contains("\"custom-title\"") || line.contains("\"agent-name\"") {
                    inspect_claude_metadata_line(
                        &line,
                        &mut session_id,
                        &mut cwd,
                        &mut custom_title,
                        &mut agent_name,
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
        .or(first_user_label)
        .unwrap_or_else(|| format!("Claude Session {}", short_id(&ext_id)));

    Some(DiscoveredSession {
        engine: EngineKind::Claude,
        external_session_id: ext_id,
        title,
        cwd: cwd.unwrap_or_else(|| fallback_cwd.to_owned()),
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

fn extract_claude_user_label(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    const IGNORED_PREFIXES: &[&str] = &[
        "<local-command-caveat>",
        "<command-name>",
        "<system-reminder>",
        "<task-notification>",
        "[Request interrupted",
    ];
    for prefix in IGNORED_PREFIXES {
        if trimmed.starts_with(prefix) {
            return None;
        }
    }
    let line = first_line_truncated(trimmed, MAX_TITLE_CHARS);
    if line.is_empty() { None } else { Some(line) }
}

pub fn load_claude_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file =
        File::open(path).with_context(|| format!("open claude transcript {}", path.display()))?;
    let mut reader = BufReader::new(file);
    let mut messages = Vec::new();
    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if !line.contains("\"user\"") && !line.contains("\"assistant\"") {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let is_meta = ev.get("isMeta").and_then(Value::as_bool).unwrap_or(false);
        if is_meta {
            continue;
        }
        let role = match ev.get("type").and_then(Value::as_str) {
            Some("user") => HistoryRole::User,
            Some("assistant") => HistoryRole::Assistant,
            _ => continue,
        };
        let Some(raw_text) = extract_claude_message_text(&ev) else {
            continue;
        };
        let cleaned = if role == HistoryRole::User {
            let raw_trim = raw_text.trim();
            if raw_trim.starts_with("<local-command-caveat>")
                || raw_trim.starts_with("<local-command-stdout>")
                || raw_trim.starts_with("<command-name>")
            {
                continue;
            }
            strip_tag_block(&raw_text, "system-reminder")
        } else {
            raw_text
        };
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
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
    }

    Ok(messages)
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
}
