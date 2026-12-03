use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use chrono::{DateTime, NaiveDateTime, Utc};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::Value;

use super::discovery_cache;

fn sqlite_wal_absent_or_empty(db_path: &Path) -> bool {
    let mut wal_os = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    match fs::metadata(PathBuf::from(wal_os)) {
        Ok(meta) => !meta.is_file() || meta.len() == 0,
        Err(_) => true,
    }
}

pub(crate) fn sqlite_file_uri_immutable_ro(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(raw.len() + 32);
    for b in raw.bytes() {
        match b {
            b'%' => encoded.push_str("%25"),
            b'?' => encoded.push_str("%3f"),
            b'#' => encoded.push_str("%23"),
            b' ' => encoded.push_str("%20"),
            _ => encoded.push(b as char),
        }
    }
    if encoded.starts_with('/') {
        format!("file:{encoded}?mode=ro&immutable=1")
    } else {
        format!("file:///{encoded}?mode=ro&immutable=1")
    }
}

fn configure_and_probe_readonly_conn(conn: &Connection, immutable: bool) -> Result<()> {
    let _ = conn.busy_timeout(Duration::from_millis(500));
    if immutable {
        let _ = conn.execute_batch(
            "PRAGMA query_only = ON;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -4096;",
        );
    } else {
        let _ = conn.execute_batch(
            "PRAGMA query_only = ON;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -4096;
             PRAGMA mmap_size = 67108864;",
        );
    }
    // Force SQLite to read page 1 immediately; lazy `open_with_flags(SQLITE_OPEN_READ_ONLY)` only
    // surfaces `SQLITE_CANTOPEN (14)` on the first statement when a WAL DB lacks `-shm`/`-wal`.
    let _ = conn
        .query_row("SELECT 1 FROM sqlite_master LIMIT 1", [], |_| Ok(()))
        .optional()?;
    Ok(())
}

pub(crate) fn open_sqlite_readonly(path: &Path) -> Result<Connection> {
    let primary_attempt: Result<Connection> = (|| {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        configure_and_probe_readonly_conn(&conn, false)?;
        Ok(conn)
    })();

    match primary_attempt {
        Ok(conn) => Ok(conn),
        Err(primary_err) => {
            if sqlite_wal_absent_or_empty(path) {
                let uri = sqlite_file_uri_immutable_ro(path);
                if let Ok(immutable_conn) = Connection::open_with_flags(
                    &uri,
                    OpenFlags::SQLITE_OPEN_READ_ONLY
                        | OpenFlags::SQLITE_OPEN_URI
                        | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                ) && configure_and_probe_readonly_conn(&immutable_conn, true).is_ok()
                {
                    return Ok(immutable_conn);
                }
            }
            Err(primary_err)
        }
    }
}

pub(crate) fn sqlite_value_is_truthy(val: Option<rusqlite::types::ValueRef<'_>>) -> bool {
    match val {
        Some(rusqlite::types::ValueRef::Integer(n)) => n != 0,
        Some(rusqlite::types::ValueRef::Real(f)) => f != 0.0 && !f.is_nan(),
        Some(rusqlite::types::ValueRef::Text(bytes)) => {
            let Ok(s) = std::str::from_utf8(bytes) else {
                return false;
            };
            let trimmed = s.trim();
            trimmed == "1"
                || trimmed.eq_ignore_ascii_case("true")
                || trimmed.eq_ignore_ascii_case("t")
                || trimmed.eq_ignore_ascii_case("yes")
        }
        _ => false,
    }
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
    if let Ok(f) = trimmed.parse::<f64>()
        && f.is_finite()
        && f > 0.0
    {
        if f < 10_000_000_000.0 {
            return normalize_epoch_ms((f * 1000.0).round() as i64);
        }
        return normalize_epoch_ms(f.round() as i64);
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        let ms = dt.timestamp_millis();
        return (ms > 0).then_some(ms);
    }
    if trimmed.len() >= 19 && trimmed.as_bytes().get(10) == Some(&b' ') {
        let mut iso = String::with_capacity(trimmed.len());
        iso.push_str(&trimmed[..10]);
        iso.push('T');
        iso.push_str(&trimmed[11..]);
        if let Ok(dt) = DateTime::parse_from_rfc3339(&iso) {
            let ms = dt.timestamp_millis();
            return (ms > 0).then_some(ms);
        }
    }
    for fmt in ["%Y-%m-%d %H:%M:%S%.f %z", "%Y-%m-%d %H:%M:%S %z"] {
        if let Ok(dt) = DateTime::parse_from_str(trimmed, fmt) {
            let ms = dt.timestamp_millis();
            return (ms > 0).then_some(ms);
        }
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S",
    ] {
        if let Ok(dt) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            let ms = dt.and_utc().timestamp_millis();
            return (ms > 0).then_some(ms);
        }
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

fn resolve_canonical_with_ancestors(path_str: &str) -> Option<PathBuf> {
    if let Ok(resolved) = fs::canonicalize(path_str) {
        return Some(resolved);
    }
    let orig = Path::new(path_str);
    let mut cur = orig;
    let mut tail_parts: Vec<&std::ffi::OsStr> = Vec::new();
    while let Some(parent) = cur.parent() {
        if let Some(name) = cur.file_name() {
            tail_parts.push(name);
        }
        if let Ok(mut base) = fs::canonicalize(parent) {
            for seg in tail_parts.into_iter().rev() {
                base.push(seg);
            }
            return Some(base);
        }
        if parent == cur {
            break;
        }
        cur = parent;
    }
    None
}

pub(crate) fn canonicalize_cached(path_str: &str) -> Option<PathBuf> {
    if let Ok(guard) = discovery_cache().lock()
        && let Some(Some(cached)) = guard.canon_paths.get(path_str)
    {
        return Some(cached.clone());
    }
    let resolved = resolve_canonical_with_ancestors(path_str);
    if resolved.is_some()
        && let Ok(mut guard) = discovery_cache().lock()
    {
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

fn normalized_path_within(candidate: &str, root: &str) -> bool {
    if candidate == root {
        return true;
    }
    if root == "/" {
        return candidate.starts_with('/');
    }
    candidate
        .strip_prefix(root)
        .is_some_and(|rest| rest.starts_with('/'))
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
    if normalized_path_within(&norm_a, &norm_b) {
        return true;
    }
    let raw_a = session_cwd.trim().trim_end_matches(['/', '\\']);
    let raw_b = target.trim().trim_end_matches(['/', '\\']);
    let canon_arg_a = if raw_a.is_empty() { "/" } else { raw_a };
    let canon_arg_b = if raw_b.is_empty() { "/" } else { raw_b };
    if let (Some(ra), Some(rb)) = (canonicalize_cached(canon_arg_a), canonicalize_cached(canon_arg_b)) {
        return ra == rb || ra.starts_with(&rb);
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
    let mut skip_next_json_blob = false;
    for raw_line in base.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if skip_next_json_blob && line.starts_with('{') && line.ends_with('}') {
            skip_next_json_blob = false;
            continue;
        }
        skip_next_json_blob = false;
        if line.starts_with('<') && line.ends_with('>') && !line.contains(' ') {
            continue;
        }
        if line.starts_with("<!--") && line.ends_with("-->") {
            continue;
        }
        if line.starts_with("ticket_id:") || line.starts_with("has_detail_ref:") {
            continue;
        }
        let is_aexus_meta = line.starts_with("[Aexus ")
            || line.starts_with("[AEXUS_");
        let is_harness_prefix = line.starts_with("[系统提示词")
            || line.starts_with("[System Prompt")
            || line.starts_with("[SYSTEM")
            || is_aexus_meta
            || line.starts_with("The following is a <SYSTEM_MESSAGE>");
        if is_harness_prefix {
            if let Some(close_idx) = line.find(']') {
                let rest = line[close_idx + 1..].trim();
                if !rest.is_empty() {
                    line = rest;
                } else {
                    if is_aexus_meta {
                        skip_next_json_blob = true;
                    }
                    continue;
                }
            } else {
                continue;
            }
        }
        if let Some(goal_rest) = line.strip_prefix("/goal ").map(str::trim).filter(|s| !s.is_empty()) {
            line = goal_rest;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_space_rfc3339_fractional_and_rejects_sentinel_zero_timestamps() {
        let agy_ts = parse_timestamp_str_ms("2026-12-03 00:24:50.081565+00:00")
            .expect("space-separated microsecond offset timestamp must parse");
        let rfc_ts = parse_timestamp_str_ms("2026-12-03T00:24:50.081565Z")
            .expect("standard RFC3339 timestamp must parse");
        assert_eq!(agy_ts, rfc_ts);

        assert_eq!(
            parse_timestamp_str_ms("0001-01-01 00:00:00+00:00"),
            None,
            "sentinel zero timestamp must be rejected"
        );
        assert_eq!(
            parse_timestamp_str_ms("1733185490.25"),
            Some(1_733_185_490_250)
        );
    }

    #[test]
    fn cwd_filter_matches_subdirectories_without_sibling_prefix_collision() {
        assert!(cwd_matches_filter("/repo/app/crates/ui", Some("/repo/app")));
        assert!(cwd_matches_filter("/repo/app/", Some("/repo/app")));
        assert!(!cwd_matches_filter("/repo/app-other", Some("/repo/app")));
        assert!(!cwd_matches_filter("/repo", Some("/repo/app")));
    }

    #[test]
    fn immutable_ro_uri_encodes_special_chars_and_opens_wal_db_without_shm() {
        let uri = sqlite_file_uri_immutable_ro(Path::new("/tmp/dir with space/a#b?c%d.db"));
        assert_eq!(
            uri,
            "file:/tmp/dir%20with%20space/a%23b%3fc%25d.db?mode=ro&immutable=1"
        );

        let dir = crate::discovery::local::test_temp_dir("wal-immutable-ro");
        let db_path = dir.join("summary.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE t (id INTEGER PRIMARY KEY, flag NUMERIC);
                 INSERT INTO t VALUES (1, 'true'), (2, 0);",
            )
            .unwrap();
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
        let _ = fs::remove_file(dir.join("summary.db-wal"));
        let _ = fs::remove_file(dir.join("summary.db-shm"));

        let ro = open_sqlite_readonly(&db_path).expect("must open checkpointed WAL DB read-only");
        let flag1 = ro
            .query_row("SELECT flag FROM t WHERE id = 1", [], |r| {
                Ok(sqlite_value_is_truthy(r.get_ref(0).ok()))
            })
            .unwrap();
        let flag2 = ro
            .query_row("SELECT flag FROM t WHERE id = 2", [], |r| {
                Ok(sqlite_value_is_truthy(r.get_ref(0).ok()))
            })
            .unwrap();
        assert!(flag1);
        assert!(!flag2);

        let _ = fs::remove_dir_all(&dir);
    }
}
