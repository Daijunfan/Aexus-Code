use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use super::discovery_cache;

pub(crate) fn open_sqlite_readonly(path: &Path) -> Result<Connection> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let _ = conn.busy_timeout(Duration::from_millis(500));
    let _ = conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -4096;
         PRAGMA mmap_size = 67108864;",
    );
    Ok(conn)
}

pub(crate) fn sqlite_value_to_ts_ms(val: Option<rusqlite::types::ValueRef<'_>>) -> Option<i64> {
    match val? {
        rusqlite::types::ValueRef::Integer(n) => normalize_epoch_ms(n),
        rusqlite::types::ValueRef::Real(f) => normalize_epoch_ms(f as i64),
        rusqlite::types::ValueRef::Text(bytes) => {
            let s = std::str::from_utf8(bytes).ok()?;
            parse_timestamp_str_ms(s)
        }
        _ => None,
    }
}

pub(crate) fn parse_json_timestamp_ms(val: &Value) -> Option<i64> {
    match val {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .and_then(normalize_epoch_ms),
        Value::String(s) => parse_timestamp_str_ms(s),
        _ => None,
    }
}

pub(crate) fn parse_timestamp_str_ms(s: &str) -> Option<i64> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(n) = trimmed.parse::<i64>() {
        return normalize_epoch_ms(n);
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S") {
        return Some(dt.and_utc().timestamp_millis());
    }
    None
}

pub(crate) fn normalize_epoch_ms(raw: i64) -> Option<i64> {
    if raw <= 0 {
        return None;
    }
    if raw < 10_000_000_000 {
        Some(raw.saturating_mul(1000))
    } else if raw > 10_000_000_000_000 {
        Some(raw / 1000)
    } else {
        Some(raw)
    }
}

pub(crate) fn extract_text_from_content_value(content: &Value) -> Option<String> {
    match content {
        Value::String(s) => Some(s.clone()),
        Value::Array(parts) => {
            let mut joined = Vec::new();
            for part in parts {
                if let Some(s) = part.as_str() {
                    if !s.is_empty() {
                        joined.push(s.to_owned());
                    }
                    continue;
                }
                let part_type = part.get("type").and_then(Value::as_str).unwrap_or("");
                if (part_type.eq_ignore_ascii_case("text")
                    || part_type.eq_ignore_ascii_case("input_text")
                    || part_type.eq_ignore_ascii_case("output_text"))
                    && let Some(text) = part.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    joined.push(text.to_owned());
                }
            }
            if joined.is_empty() {
                None
            } else {
                Some(joined.join("\n"))
            }
        }
        _ => None,
    }
}

/// Unwraps `<tag>...</tag>` or `<tag attr="...">...</tag>`.
pub(crate) fn unwrap_tag<'a>(raw: &'a str, tag: &str) -> Option<&'a str> {
    let open_prefix = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut search_from = 0usize;
    while let Some(rel) = raw[search_from..].find(&open_prefix) {
        let idx = search_from + rel;
        let after_name = idx + open_prefix.len();
        let next_byte = raw.as_bytes().get(after_name).copied();
        if matches!(
            next_byte,
            Some(b'>') | Some(b' ') | Some(b'\t') | Some(b'\n')
        ) {
            let close_open = raw[after_name..].find('>')?;
            let content_start = after_name + close_open + 1;
            let rest = &raw[content_start..];
            let end = rest.find(&close)?;
            return Some(&rest[..end]);
        }
        search_from = after_name;
    }
    None
}

pub(crate) fn strip_tag_block(raw: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut result = raw.to_owned();
    while let Some(start) = result.find(&open) {
        if let Some(rel_end) = result[start..].find(&close) {
            let end = start + rel_end + close.len();
            result.replace_range(start..end, "");
        } else {
            break;
        }
    }
    result
}

pub(crate) fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn canonicalize_cached(path_str: &str) -> Option<PathBuf> {
    if let Ok(guard) = discovery_cache().lock()
        && let Some(cached) = guard.canon_paths.get(path_str)
    {
        return cached.clone();
    }
    let resolved = fs::canonicalize(path_str).ok();
    if let Ok(mut guard) = discovery_cache().lock() {
        guard.trim_if_needed();
        guard
            .canon_paths
            .insert(path_str.to_owned(), resolved.clone());
    }
    resolved
}

pub(crate) fn normalize_cwd_for_match(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut s = trimmed.replace('\\', "/");
    #[cfg(target_os = "macos")]
    {
        if let Some(rest) = s.strip_prefix("/private/var/") {
            s = format!("/var/{rest}");
        } else if s == "/private/var" {
            s = "/var".to_owned();
        } else if let Some(rest) = s.strip_prefix("/private/tmp/") {
            s = format!("/tmp/{rest}");
        } else if s == "/private/tmp" {
            s = "/tmp".to_owned();
        }
    }
    let trimmed_slash = s.trim_end_matches('/');
    let mut out = if trimmed_slash.is_empty() {
        "/".to_owned()
    } else {
        trimmed_slash.to_owned()
    };
    let bytes = out.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        #[cfg(windows)]
        {
            out.make_ascii_lowercase();
        }
        #[cfg(not(windows))]
        {
            out[..1].make_ascii_lowercase();
        }
    }
    out
}

pub(crate) fn cwd_matches_filter(session_cwd: &str, filter: Option<&str>) -> bool {
    let Some(target) = filter else {
        return true;
    };
    let norm_b = normalize_cwd_for_match(target);
    if norm_b.is_empty() {
        return true;
    }
    let norm_a = normalize_cwd_for_match(session_cwd);
    if norm_a.is_empty() {
        return false;
    }
    if norm_a == norm_b {
        return true;
    }
    let raw_a = session_cwd.trim().trim_end_matches(['/', '\\']);
    let raw_b = target.trim().trim_end_matches(['/', '\\']);
    let canon_arg_a = if raw_a.is_empty() { "/" } else { raw_a };
    let canon_arg_b = if raw_b.is_empty() { "/" } else { raw_b };
    if let (Some(ra), Some(rb)) = (canonicalize_cached(canon_arg_a), canonicalize_cached(canon_arg_b)) {
        return ra == rb;
    }
    false
}

fn strip_xml_wrapper_block(input: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut out = input.to_owned();
    while let Some(start) = out.find(&open) {
        if let Some(end_rel) = out[start + open.len()..].find(&close) {
            let end = start + open.len() + end_rel + close.len();
            out.replace_range(start..end, "\n");
        } else {
            out.replace_range(start..start + open.len(), "");
        }
    }
    out
}

fn sanitize_session_title_candidate(text: &str) -> String {
    let base: String = if let Some(inner) = unwrap_tag(text, "USER_REQUEST") {
        inner.to_owned()
    } else {
        let mut cleaned = text.to_owned();
        for tag in [
            "system-reminder",
            "CONTEXT_SUMMARY",
            "ide_opened_file",
            "ide_selection",
            "environment_context",
            "local-command-caveat",
            "local-command-stdout",
            "command-name",
            "command-message",
            "command-args",
        ] {
            cleaned = strip_xml_wrapper_block(&cleaned, tag);
        }
        cleaned
    };

    if base.contains("task_title:") || base.contains("[系统提示词") {
        for raw_line in base.lines() {
            let line = raw_line.trim();
            if let Some(rest) = line.strip_prefix("task_title:") {
                let title = rest.trim();
                if !title.is_empty() {
                    return title.to_owned();
                }
            }
        }
        for raw_line in base.lines() {
            let line = raw_line.trim();
            if let Some(rest) = line.strip_prefix("summary:") {
                let summary = rest.trim();
                if !summary.is_empty() {
                    return summary.to_owned();
                }
            }
        }
    }

    let mut fallback: Option<String> = None;
    for raw_line in base.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('<') && line.ends_with('>') && !line.contains(' ') {
            continue;
        }
        if line.starts_with("<!--") && line.ends_with("-->") {
            continue;
        }
        if line.starts_with("ticket_id:") || line.starts_with("has_detail_ref:") {
            continue;
        }
        let is_harness_prefix = line.starts_with("[系统提示词")
            || line.starts_with("[System Prompt")
            || line.starts_with("[SYSTEM")
            || line.starts_with("The following is a <SYSTEM_MESSAGE>");
        if is_harness_prefix {
            if let Some(close_idx) = line.find(']') {
                let rest = line[close_idx + 1..].trim();
                if !rest.is_empty() {
                    line = rest;
                } else {
                    continue;
                }
            } else {
                continue;
            }
        }
        if fallback.is_none() {
            fallback = Some(line.to_owned());
        }
        if !line.starts_with('<') {
            return line.to_owned();
        }
    }
    fallback.unwrap_or_default()
}

pub(crate) fn first_line_truncated(text: &str, max_chars: usize) -> String {
    let cleaned = sanitize_session_title_candidate(text);
    let candidate = if !cleaned.is_empty() {
        cleaned
    } else {
        text.lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("")
            .to_owned()
    };
    candidate.chars().take(max_chars).collect()
}

pub(crate) fn short_id(id: &str) -> &str {
    let end = id
        .char_indices()
        .nth(8)
        .map(|(idx, _)| idx)
        .unwrap_or(id.len());
    &id[..end]
}

pub(crate) fn file_timestamps_ms(meta: &fs::Metadata) -> (i64, i64) {
    let mtime = meta
        .modified()
        .ok()
        .and_then(system_time_to_ms)
        .unwrap_or_else(now_ms);
    let btime = meta
        .created()
        .ok()
        .and_then(system_time_to_ms)
        .unwrap_or(mtime);
    (btime, mtime)
}

fn system_time_to_ms(t: SystemTime) -> Option<i64> {
    t.duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

pub(crate) fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub(crate) fn default_home_cwd() -> String {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/".to_owned())
}
