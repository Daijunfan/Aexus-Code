use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read as _};
use std::path::{Path, PathBuf};

use aexus_contract::EngineKind;
use anyhow::{Context, Result};
use rusqlite::OptionalExtension;
use serde_json::Value;

use super::{
    CachedDbSessions, DiscoveredHistoryMessage, DiscoveredSession, HistoryRole,
    MAX_ANTIGRAVITY_ROWS, MAX_DB_CACHE_ROWS, MAX_TITLE_CHARS, MIN_VALID_EPOCH_MS,
    cwd_matches_filter, default_home_cwd, discovery_cache, extract_text_from_content_value,
    file_timestamps_ms, first_line_truncated, make_db_stamp, now_ms, open_sqlite_readonly,
    parse_json_timestamp_ms, percent_decode, short_id, sqlite_value_is_truthy,
    sqlite_value_to_ts_ms, unwrap_tag,
};

const THINKING_ACTIVE_WINDOW_MS: i64 = 600_000;
const RESTART_RECENT_WINDOW_MS: i64 = 180_000;
const CONV_STEPS_ACTIVE_WINDOW_MS: i64 = 300_000;
const WAL_FRESH_WINDOW_MS: i64 = 20_000;
const BRAIN_FRESH_WINDOW_MS: i64 = 15_000;
const SUMMARY_SETTLE_SLACK_MS: i64 = 1_500;
const MAX_GEMINI_CLI_JSON_BYTES: u64 = 16 * 1024 * 1024;
const NONEMPTY_SQLITE_PAGE_FLOOR_BYTES: u64 = 4_096;

fn normalize_antigravity_ts_ms(ts_opt: Option<i64>) -> Option<i64> {
    let mut ts = ts_opt?;
    // Antigravity `conversations_fts` and protobuf metadata occasionally store 19-digit Unix
    // nanoseconds (`~1.79e18`), where a single `/ 1000` leaves microseconds (`~1.79e15`).
    while ts > 10_000_000_000_000 {
        ts /= 1_000;
    }
    (ts > MIN_VALID_EPOCH_MS).then_some(ts)
}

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
        if db_stamp.db_len == 0 && db_stamp.wal_len == 0 {
            continue;
        }

        let (cached_exact, cached_stale) = match discovery_cache().lock() {
            Ok(g) => match g.dbs.get(&db_path).cloned() {
                Some(entry) if entry.stamp == db_stamp => (Some(entry.sessions), None),
                Some(entry) => (None, Some(entry.sessions)),
                None => (None, None),
            },
            Err(_) => (None, None),
        };

        let all_for_home = match cached_exact {
            Some(hit) => hit,
            None => match query_antigravity_db_unfiltered(home, &db_path) {
                Some(queried) => {
                    let should_cache = !(db_stamp.db_len >= NONEMPTY_SQLITE_PAGE_FLOOR_BYTES
                        && queried.is_empty()
                        && cached_stale.as_ref().is_some_and(|prev| !prev.is_empty())
                        && !antigravity_summary_table_has_zero_live_roots(&db_path));
                    if should_cache {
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
                    } else {
                        cached_stale.unwrap_or(queried)
                    }
                }
                // Never overwrite `discovery_cache().dbs` with empty `Vec::new()` when a non-empty
                // `conversation_summaries.db` (`len >= 4096`) fails to open, prepare, or step!
                None => cached_stale.unwrap_or_default(),
            },
        };

        // Filter by `project_cwd` BEFORE capping at `MAX_ANTIGRAVITY_ROWS` so project sessions
        // are never dropped behind newer sessions from unrelated projects.
        for session in all_for_home {
            if cwd_matches_filter(&session.cwd, project_cwd) {
                let id = session.external_session_id.clone();
                if unique
                    .get(&id)
                    .is_none_or(|existing| session.updated_at_ms > existing.updated_at_ms)
                {
                    unique.insert(id, session);
                }
            }
        }
    }

    for session in discover_gemini_cli_sessions_for_homes(homes, project_cwd) {
        let id = session.external_session_id.clone();
        if unique
            .get(&id)
            .is_none_or(|existing| session.updated_at_ms > existing.updated_at_ms)
        {
            unique.insert(id, session);
        }
    }

    let mut sessions: Vec<_> = unique.into_values().collect();
    sessions.sort_unstable_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    sessions.truncate(MAX_ANTIGRAVITY_ROWS);
    sessions
}

fn resolve_antigravity_source_and_mtime(
    home: &Path,
    conv_id: &str,
) -> (PathBuf, bool, Option<i64>) {
    let logs_dir = home
        .join("brain")
        .join(conv_id)
        .join(".system_generated")
        .join("logs");
    let full_path = logs_dir.join("transcript_full.jsonl");
    let compact_path = logs_dir.join("transcript.jsonl");
    let conv_db_path = home.join("conversations").join(format!("{conv_id}.db"));
    let conv_wal_path = home.join("conversations").join(format!("{conv_id}.db-wal"));

    let full_exists = full_path.is_file();
    let compact_exists = compact_path.is_file();
    let conv_db_exists = conv_db_path.is_file();

    let mut latest_file_mtime: Option<i64> = None;
    let mut bump_meta = |p: &Path| {
        if let Ok(meta) = fs::metadata(p) {
            let mtime = file_timestamps_ms(&meta).1;
            if mtime > MIN_VALID_EPOCH_MS {
                latest_file_mtime = Some(latest_file_mtime.map_or(mtime, |cur| cur.max(mtime)));
            }
        }
    };

    if full_exists {
        bump_meta(&full_path);
    } else if compact_exists {
        bump_meta(&compact_path);
    }
    if conv_db_exists {
        bump_meta(&conv_db_path);
    }
    if let Ok(wal_meta) = fs::metadata(&conv_wal_path)
        && wal_meta.is_file()
        && wal_meta.len() > 0
    {
        let mtime = file_timestamps_ms(&wal_meta).1;
        if mtime > MIN_VALID_EPOCH_MS {
            latest_file_mtime = Some(latest_file_mtime.map_or(mtime, |cur| cur.max(mtime)));
        }
    }

    let chosen_source = if full_exists {
        full_path
    } else if compact_exists {
        compact_path
    } else if conv_db_exists {
        conv_db_path
    } else {
        compact_path
    };

    (
        chosen_source,
        full_exists || compact_exists || conv_db_exists,
        latest_file_mtime,
    )
}

fn antigravity_summary_table_has_zero_live_roots(db_path: &Path) -> bool {
    let Ok(conn) = open_sqlite_readonly(db_path) else {
        return false;
    };
    conn.query_row(
        "SELECT COUNT(1) FROM conversation_summaries WHERE parent_conversation_id = '' AND killed = 0",
        [],
        |r| r.get::<_, i64>(0),
    )
    .is_ok_and(|cnt| cnt == 0)
}

fn query_antigravity_db_unfiltered(home: &Path, db_path: &Path) -> Option<Vec<DiscoveredSession>> {
    let conn = open_sqlite_readonly(db_path).ok()?;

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
    let mut stmt = conn
        .prepare(sql_with_steps)
        .or_else(|_| conn.prepare(sql_fallback))
        .ok()?;
    let rows = stmt
        .query_map([MAX_DB_CACHE_ROWS as i64], |row| {
            let conv_id: String = row.get(0)?;
            let title: Option<String> = row.get(1).ok();
            let preview: Option<String> = row.get(2).ok();
            let last_modified = normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(row.get_ref(3).ok()));
            let workspace_uris: Option<String> = row.get(4).ok();
            let last_user_input =
                normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(row.get_ref(5).ok()));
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
        })
        .ok()?;

    let mut out = Vec::new();
    for row_res in rows {
        let row = match row_res {
            Ok(r) => r,
            // If SQLite fails on `sqlite3_step` before yielding any row, return `None` so callers
            // preserve any existing cache instead of overwriting it with an empty `Vec::new()`.
            Err(_) if out.is_empty() => return None,
            Err(_) => break,
        };
        let (conv_id, title_raw, preview_raw, last_mod, ws_uris, last_user, step_count) = row;
        if conv_id.trim().is_empty() {
            continue;
        }

        let (source_path, has_backing_file, file_mtime) =
            resolve_antigravity_source_and_mtime(home, &conv_id);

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
            && !has_backing_file
            && step_count <= 0
        {
            continue;
        }

        let valid_mod = last_mod.filter(|&t| t > MIN_VALID_EPOCH_MS);
        let valid_user = last_user.filter(|&t| t > MIN_VALID_EPOCH_MS);

        let updated_at_ms = match [valid_mod, valid_user, file_mtime]
            .into_iter()
            .flatten()
            .max()
        {
            Some(ts) => ts,
            // Drop sentinel-timestamp (`0001-01-01`) zero-step phantom rows even when a
            // placeholder title/preview was pre-populated in SQLite.
            None if step_count <= 0 => continue,
            None => {
                let brain_dir = home.join("brain").join(&conv_id);
                fs::metadata(&brain_dir)
                    .ok()
                    .or_else(|| fs::metadata(db_path).ok())
                    .map(|m| file_timestamps_ms(&m).1)
                    .filter(|&t| t > MIN_VALID_EPOCH_MS)
                    .unwrap_or(MIN_VALID_EPOCH_MS + 1)
            }
        };

        let cwd = ws_uris
            .as_deref()
            .and_then(parse_antigravity_workspace_cwd)
            .unwrap_or_else(default_home_cwd);

        let title_candidate = cleaned_title
            .or(cleaned_preview)
            .unwrap_or_else(|| format!("Antigravity Session {}", short_id(&conv_id)));

        out.push(DiscoveredSession {
            engine: EngineKind::Antigravity,
            external_session_id: conv_id,
            title: title_candidate,
            cwd,
            created_at_ms: updated_at_ms,
            updated_at_ms,
            source_path: Some(source_path),
        });
    }
    Some(out)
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
        let path_part = no_host.split(['?', '#']).next().unwrap_or(no_host);
        let mut decoded = percent_decode(path_part);
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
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
        } else if comps[i] == "conversations" {
            let raw_name = comps[i + 1].to_str()?.trim();
            let conv_id = raw_name
                .strip_suffix(".db-wal")
                .or_else(|| raw_name.strip_suffix(".db-shm"))
                .or_else(|| raw_name.strip_suffix(".db"))
                .or_else(|| raw_name.strip_suffix(".pb"))
                .unwrap_or(raw_name)
                .trim();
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

#[derive(Clone, Copy)]
enum ProtoField<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed64,
    Fixed32,
}

fn read_proto_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut val = 0u64;
    let mut shift = 0u32;
    while *pos < buf.len() {
        let byte = buf[*pos];
        *pos += 1;
        val |= u64::from(byte & 0x7f) << shift;
        if (byte & 0x80) == 0 {
            return Some(val);
        }
        shift += 7;
        if shift >= 64 {
            return None;
        }
    }
    None
}

fn next_proto_field<'a>(buf: &'a [u8], pos: &mut usize) -> Option<(u32, ProtoField<'a>)> {
    if *pos >= buf.len() {
        return None;
    }
    let tag = read_proto_varint(buf, pos)?;
    let field_no = u32::try_from(tag >> 3).ok()?;
    if field_no == 0 {
        return None;
    }
    match tag & 0x07 {
        0 => Some((field_no, ProtoField::Varint(read_proto_varint(buf, pos)?))),
        1 => {
            let end = pos.checked_add(8)?;
            if end > buf.len() {
                return None;
            }
            *pos = end;
            Some((field_no, ProtoField::Fixed64))
        }
        2 => {
            let len = usize::try_from(read_proto_varint(buf, pos)?).ok()?;
            let end = pos.checked_add(len)?;
            if end > buf.len() {
                return None;
            }
            let slice = &buf[*pos..end];
            *pos = end;
            Some((field_no, ProtoField::Bytes(slice)))
        }
        5 => {
            let end = pos.checked_add(4)?;
            if end > buf.len() {
                return None;
            }
            *pos = end;
            Some((field_no, ProtoField::Fixed32))
        }
        _ => None,
    }
}

fn parse_proto_timestamp_ms(buf: &[u8]) -> Option<i64> {
    let mut pos = 0usize;
    let mut secs: Option<u64> = None;
    let mut nanos: u64 = 0;
    while let Some((field_no, val)) = next_proto_field(buf, &mut pos) {
        match (field_no, val) {
            (1, ProtoField::Varint(v)) => secs = Some(v),
            (2, ProtoField::Varint(v)) => nanos = v,
            _ => {}
        }
    }
    let secs_i64 = i64::try_from(secs?).ok()?;
    let ms = secs_i64
        .saturating_mul(1_000)
        .saturating_add((nanos / 1_000_000) as i64);
    normalize_antigravity_ts_ms(Some(ms))
}

fn parse_proto_step_metadata_ts_ms(buf: &[u8]) -> Option<i64> {
    let mut pos = 0usize;
    let mut best: Option<i64> = None;
    while let Some((field_no, val)) = next_proto_field(buf, &mut pos) {
        if matches!(field_no, 1 | 6 | 7 | 8 | 32)
            && let ProtoField::Bytes(sub) = val
            && let Some(ts) = parse_proto_timestamp_ms(sub)
        {
            best = Some(best.map_or(ts, |cur| cur.max(ts)));
        }
    }
    best
}

fn format_tool_step_summary(tool_label: &str, detail: Option<&str>) -> String {
    let label = tool_label.trim();
    let clean_label = if label.is_empty() { "step" } else { label };
    if let Some(d) = detail {
        let single_line = d
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .trim_start_matches('-')
            .trim();
        if !single_line.is_empty() {
            let capped: String = single_line.chars().take(180).collect();
            return format!("[Tool: {clean_label}] {capped}");
        }
    }
    format!("[Tool: {clean_label}]")
}

fn extract_json_tool_detail(args_val: &Value) -> Option<String> {
    for key in [
        "toolSummary",
        "CommandLine",
        "command",
        "Path",
        "TargetFile",
        "AbsolutePath",
        "path",
        "Query",
        "query",
        "Url",
        "url",
    ] {
        if let Some(s) = args_val.get(key).and_then(Value::as_str)
            && !s.trim().is_empty()
        {
            return Some(s.trim().to_owned());
        }
    }
    None
}

fn parse_proto_user_input_text(buf: &[u8]) -> Option<String> {
    let mut pos = 0usize;
    let mut direct_2: Option<String> = None;
    let mut direct_1: Option<String> = None;
    let mut item_chunks: Vec<String> = Vec::new();

    while let Some((field_no, val)) = next_proto_field(buf, &mut pos) {
        match (field_no, val) {
            (2, ProtoField::Bytes(b)) => {
                if let Ok(s) = std::str::from_utf8(b)
                    && !s.trim().is_empty()
                {
                    direct_2 = Some(s.to_owned());
                }
            }
            (1, ProtoField::Bytes(b)) => {
                if let Ok(s) = std::str::from_utf8(b)
                    && !s.trim().is_empty()
                {
                    direct_1 = Some(s.to_owned());
                }
            }
            (3, ProtoField::Bytes(item_buf)) => {
                let mut sub_pos = 0usize;
                while let Some((sub_fn, sub_val)) = next_proto_field(item_buf, &mut sub_pos) {
                    if sub_fn == 1
                        && let ProtoField::Bytes(tb) = sub_val
                        && let Ok(s) = std::str::from_utf8(tb)
                    {
                        item_chunks.push(s.to_owned());
                    }
                }
            }
            _ => {}
        }
    }

    let raw = direct_2
        .or(direct_1)
        .or_else(|| (!item_chunks.is_empty()).then(|| item_chunks.concat()))?;
    let unwrapped = unwrap_tag(&raw, "USER_REQUEST").unwrap_or(&raw).trim();
    (!unwrapped.is_empty()).then(|| unwrapped.to_owned())
}

fn parse_proto_planner_response(buf: &[u8]) -> (Option<String>, Vec<String>) {
    let mut pos = 0usize;
    let mut resp_1: Option<String> = None;
    let mut resp_8: Option<String> = None;
    let mut tool_summaries: Vec<String> = Vec::new();

    while let Some((field_no, val)) = next_proto_field(buf, &mut pos) {
        match (field_no, val) {
            (1, ProtoField::Bytes(b)) => {
                if let Ok(s) = std::str::from_utf8(b)
                    && !s.trim().is_empty()
                {
                    resp_1 = Some(s.trim().to_owned());
                }
            }
            (8, ProtoField::Bytes(b)) => {
                if let Ok(s) = std::str::from_utf8(b)
                    && !s.trim().is_empty()
                {
                    resp_8 = Some(s.trim().to_owned());
                }
            }
            (7, ProtoField::Bytes(tc_buf)) => {
                let mut sub_pos = 0usize;
                let mut tool_name: Option<String> = None;
                let mut args_detail: Option<String> = None;
                while let Some((sub_fn, sub_val)) = next_proto_field(tc_buf, &mut sub_pos) {
                    match (sub_fn, sub_val) {
                        (2, ProtoField::Bytes(nb)) => {
                            if let Ok(s) = std::str::from_utf8(nb)
                                && !s.trim().is_empty()
                            {
                                tool_name = Some(s.trim().to_owned());
                            }
                        }
                        (3, ProtoField::Bytes(ab)) => {
                            if let Ok(v) = serde_json::from_slice::<Value>(ab) {
                                args_detail = extract_json_tool_detail(&v);
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(name) = tool_name {
                    tool_summaries.push(format_tool_step_summary(&name, args_detail.as_deref()));
                }
            }
            _ => {}
        }
    }

    (resp_8.or(resp_1), tool_summaries)
}

fn is_printable_utf8_text(s: &str) -> bool {
    !s.trim().is_empty()
        && s.chars()
            .all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
}

fn parse_proto_agency_tool_step(buf: &[u8]) -> Option<String> {
    let mut pos = 0usize;
    let mut kv_summary: Option<String> = None;
    let mut kv_path: Option<String> = None;
    let mut kv_cmd: Option<String> = None;
    let mut kv_tool_name: Option<String> = None;
    let mut render_verb: Option<String> = None;
    let mut render_cat: Option<String> = None;
    let mut render_detail: Option<String> = None;
    let mut any_type_name: Option<String> = None;

    while let Some((field_no, val)) = next_proto_field(buf, &mut pos) {
        match (field_no, val) {
            (1, ProtoField::Bytes(kv_buf)) => {
                let mut sub_pos = 0usize;
                let mut k_opt: Option<&str> = None;
                let mut v_opt: Option<&str> = None;
                while let Some((sub_fn, sub_val)) = next_proto_field(kv_buf, &mut sub_pos) {
                    match (sub_fn, sub_val) {
                        (1, ProtoField::Bytes(kb)) => k_opt = std::str::from_utf8(kb).ok(),
                        (2, ProtoField::Bytes(vb)) => v_opt = std::str::from_utf8(vb).ok(),
                        _ => {}
                    }
                }
                if let (Some(k), Some(v)) = (k_opt.map(str::trim), v_opt.map(str::trim))
                    && !v.is_empty()
                {
                    match k {
                        "toolSummary" | "summary" => kv_summary = Some(v.to_owned()),
                        "Path" | "TargetFile" | "AbsolutePath" | "path" => {
                            kv_path = Some(v.to_owned())
                        }
                        "CommandLine" | "command" => kv_cmd = Some(v.to_owned()),
                        "ToolName" | "tool_name" | "name" => kv_tool_name = Some(v.to_owned()),
                        _ => {}
                    }
                }
            }
            (2, ProtoField::Bytes(res_buf)) => {
                let mut r_pos = 0usize;
                while let Some((r_fn, r_val)) = next_proto_field(res_buf, &mut r_pos) {
                    match (r_fn, r_val) {
                        (3, ProtoField::Bytes(ri_buf)) => {
                            let mut ri_pos = 0usize;
                            while let Some((ri_fn, ri_val)) = next_proto_field(ri_buf, &mut ri_pos)
                            {
                                match (ri_fn, ri_val) {
                                    (5, ProtoField::Bytes(b)) => {
                                        if let Ok(s) = std::str::from_utf8(b)
                                            && is_printable_utf8_text(s)
                                        {
                                            render_verb = Some(s.trim().to_owned());
                                        }
                                    }
                                    (6, ProtoField::Bytes(b)) => {
                                        if let Ok(s) = std::str::from_utf8(b)
                                            && is_printable_utf8_text(s)
                                        {
                                            render_cat = Some(s.trim().to_owned());
                                        }
                                    }
                                    (9, ProtoField::Bytes(b)) => {
                                        if render_detail.is_none()
                                            && let Ok(s) = std::str::from_utf8(b)
                                            && is_printable_utf8_text(s)
                                        {
                                            render_detail = Some(s.trim().to_owned());
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        (6, ProtoField::Bytes(any_buf)) => {
                            let mut a_pos = 0usize;
                            while let Some((a_fn, a_val)) = next_proto_field(any_buf, &mut a_pos) {
                                if a_fn == 1
                                    && let ProtoField::Bytes(tb) = a_val
                                    && let Ok(url) = std::str::from_utf8(tb)
                                    && let Some(short) = url.rsplit(['.', '/']).next()
                                    && !short.trim().is_empty()
                                {
                                    any_type_name = Some(short.trim().to_owned());
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    let label = kv_tool_name
        .or(any_type_name)
        .or(render_verb)
        .or(render_cat)?;
    let detail = kv_summary.or(kv_path).or(kv_cmd).or(render_detail);
    Some(format_tool_step_summary(&label, detail.as_deref()))
}

enum ParsedConvStep {
    User(String),
    Assistant {
        text: Option<String>,
        inline_tools: Vec<String>,
    },
    Tool(String),
}

fn parse_json_conv_step(step_type: i64, doc: &Value) -> (Option<i64>, Option<ParsedConvStep>) {
    let ts = doc
        .get("created_at")
        .or_else(|| doc.get("timestamp"))
        .and_then(parse_json_timestamp_ms)
        .and_then(|t| normalize_antigravity_ts_ms(Some(t)));

    let str_type = doc
        .get("type")
        .or_else(|| doc.get("step_type"))
        .or_else(|| doc.get("role"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();

    if step_type == 14 || matches!(str_type.as_str(), "USER_INPUT" | "USER") {
        let raw = doc
            .get("content")
            .and_then(extract_text_from_content_value)
            .or_else(|| doc.get("text").and_then(Value::as_str).map(ToOwned::to_owned))
            .or_else(|| {
                doc.pointer("/user_input/user_response")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            });
        if let Some(r) = raw {
            let cleaned = unwrap_tag(&r, "USER_REQUEST").unwrap_or(&r).trim();
            if !cleaned.is_empty() {
                return (ts, Some(ParsedConvStep::User(cleaned.to_owned())));
            }
        }
        return (ts, None);
    }

    if step_type == 15
        || matches!(
            str_type.as_str(),
            "PLANNER_RESPONSE" | "ASSISTANT" | "MODEL" | "GEMINI"
        )
    {
        let text = doc
            .get("content")
            .and_then(extract_text_from_content_value)
            .or_else(|| doc.get("text").and_then(Value::as_str).map(ToOwned::to_owned))
            .or_else(|| {
                doc.pointer("/planner_response/modified_response")
                    .or_else(|| doc.pointer("/planner_response/response"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let mut inline_tools = Vec::new();
        if let Some(tcs) = doc
            .get("tool_calls")
            .or_else(|| doc.get("toolCalls"))
            .and_then(Value::as_array)
        {
            for tc in tcs {
                if let Some(name) = tc
                    .get("name")
                    .or_else(|| tc.get("tool_name"))
                    .and_then(Value::as_str)
                {
                    let detail = tc.get("args").and_then(extract_json_tool_detail);
                    inline_tools.push(format_tool_step_summary(name, detail.as_deref()));
                }
            }
        }
        if text.is_some() || !inline_tools.is_empty() {
            return (ts, Some(ParsedConvStep::Assistant { text, inline_tools }));
        }
        return (ts, None);
    }

    let tool_name = doc
        .get("tool_name")
        .or_else(|| doc.get("tool"))
        .or_else(|| doc.get("name"))
        .and_then(Value::as_str)
        .or_else(|| {
            matches!(
                str_type.as_str(),
                "TOOL_CALL" | "AGENCY_TOOL_CALL" | "RUN_COMMAND" | "MCP_TOOL"
            )
            .then_some(str_type.as_str())
        })
        .or((step_type == 132).then_some("tool"));
    if let Some(name) = tool_name {
        let detail = extract_json_tool_detail(doc)
            .or_else(|| doc.get("summary").and_then(Value::as_str).map(ToOwned::to_owned));
        return (
            ts,
            Some(ParsedConvStep::Tool(format_tool_step_summary(
                name,
                detail.as_deref(),
            ))),
        );
    }

    (ts, None)
}

fn parse_raw_conv_step(
    step_type: i64,
    step_format: i64,
    payload: &[u8],
    metadata_blob: Option<&[u8]>,
    render_info_raw: Option<&[u8]>,
) -> (Option<i64>, Option<ParsedConvStep>) {
    let trimmed_ascii = {
        let mut s = payload;
        while let Some((&b, rest)) = s.split_first() {
            if b.is_ascii_whitespace() {
                s = rest;
            } else {
                break;
            }
        }
        s
    };
    if (step_format == 1 || trimmed_ascii.first() == Some(&b'{'))
        && let Ok(doc) = serde_json::from_slice::<Value>(trimmed_ascii)
    {
        return parse_json_conv_step(step_type, &doc);
    }

    let mut pos = 0usize;
    let mut ts_ms: Option<i64> = metadata_blob.and_then(parse_proto_step_metadata_ts_ms);
    let mut user_text: Option<String> = None;
    let mut planner_text: Option<String> = None;
    let mut planner_tools: Vec<String> = Vec::new();
    let mut agency_tool: Option<String> = None;

    while let Some((field_no, val)) = next_proto_field(payload, &mut pos) {
        match (field_no, val) {
            (5, ProtoField::Bytes(meta_buf)) => {
                if let Some(mts) = parse_proto_step_metadata_ts_ms(meta_buf) {
                    ts_ms = Some(ts_ms.map_or(mts, |cur| cur.max(mts)));
                }
            }
            (19, ProtoField::Bytes(u_buf)) => {
                user_text = parse_proto_user_input_text(u_buf);
            }
            (20, ProtoField::Bytes(p_buf)) => {
                let (txt, tools) = parse_proto_planner_response(p_buf);
                planner_text = txt;
                planner_tools = tools;
            }
            (140, ProtoField::Bytes(t_buf)) => {
                agency_tool = parse_proto_agency_tool_step(t_buf);
            }
            _ => {}
        }
    }

    if let Some(u) = user_text {
        return (ts_ms, Some(ParsedConvStep::User(u)));
    }
    if planner_text.is_some() || !planner_tools.is_empty() {
        return (
            ts_ms,
            Some(ParsedConvStep::Assistant {
                text: planner_text,
                inline_tools: planner_tools,
            }),
        );
    }
    if let Some(t) = agency_tool {
        return (ts_ms, Some(ParsedConvStep::Tool(t)));
    }
    if step_type == 132
        && let Some(ri) = render_info_raw
        && let Ok(ri_json) = serde_json::from_slice::<Value>(ri)
    {
        return parse_json_conv_step(step_type, &ri_json);
    }

    (ts_ms, None)
}

fn sqlite_blob_or_text_bytes(val: Option<rusqlite::types::ValueRef<'_>>) -> Vec<u8> {
    match val {
        Some(rusqlite::types::ValueRef::Blob(b)) => b.to_vec(),
        Some(rusqlite::types::ValueRef::Text(b)) => b.to_vec(),
        _ => Vec::new(),
    }
}

fn load_antigravity_history_from_conv_db(
    home: &Path,
    conv_id: &str,
) -> Vec<DiscoveredHistoryMessage> {
    let conv_db_path = home.join("conversations").join(format!("{conv_id}.db"));
    let Ok(meta) = fs::metadata(&conv_db_path) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() == 0 {
        return Vec::new();
    }
    let fallback_db_ts = {
        let mtime = file_timestamps_ms(&meta).1;
        if mtime > MIN_VALID_EPOCH_MS { mtime } else { 0 }
    };
    let Ok(conn) = open_sqlite_readonly(&conv_db_path) else {
        return Vec::new();
    };

    let cols: HashSet<String> = match conn
        .prepare("SELECT name FROM pragma_table_info('steps')")
        .and_then(|mut s| {
            let mapped = s.query_map([], |r| r.get::<_, String>(0))?;
            Ok(mapped.filter_map(Result::ok).collect::<HashSet<_>>())
        }) {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };
    if !cols.contains("step_payload") {
        return Vec::new();
    }

    let type_expr = if cols.contains("step_type") {
        "COALESCE(step_type, 0)"
    } else {
        "0"
    };
    let fmt_expr = if cols.contains("step_format") {
        "COALESCE(step_format, 0)"
    } else {
        "0"
    };
    let meta_expr = if cols.contains("metadata") {
        "metadata"
    } else {
        "NULL"
    };
    let ri_expr = if cols.contains("render_info") {
        "render_info"
    } else {
        "NULL"
    };
    let order_expr = if cols.contains("idx") { "idx" } else { "rowid" };

    let sql = format!(
        "SELECT {order_expr}, {type_expr}, {fmt_expr}, step_payload, {meta_expr}, {ri_expr} FROM steps ORDER BY {order_expr} ASC"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |row| {
        let idx: i64 = row.get(0).unwrap_or(0);
        let step_type: i64 = row.get(1).unwrap_or(0);
        let step_format: i64 = row.get(2).unwrap_or(0);
        let payload = sqlite_blob_or_text_bytes(row.get_ref(3).ok());
        let meta_bytes = sqlite_blob_or_text_bytes(row.get_ref(4).ok());
        let ri_bytes = sqlite_blob_or_text_bytes(row.get_ref(5).ok());
        Ok((idx, step_type, step_format, payload, meta_bytes, ri_bytes))
    }) else {
        return Vec::new();
    };

    let mut decoded_steps: Vec<(i64, i64, ParsedConvStep)> = Vec::new();
    let mut has_dedicated_tool_rows = false;
    let mut running_ts = fallback_db_ts;

    for (idx, step_type, step_format, payload, meta_bytes, ri_bytes) in rows.flatten() {
        let (ts_opt, parsed_opt) = parse_raw_conv_step(
            step_type,
            step_format,
            &payload,
            (!meta_bytes.is_empty()).then_some(meta_bytes.as_slice()),
            (!ri_bytes.is_empty()).then_some(ri_bytes.as_slice()),
        );
        if let Some(ts) = ts_opt {
            running_ts = ts;
        }
        if let Some(parsed) = parsed_opt {
            if matches!(parsed, ParsedConvStep::Tool(_)) {
                has_dedicated_tool_rows = true;
            }
            decoded_steps.push((idx, running_ts, parsed));
        }
    }

    let mut messages = Vec::with_capacity(decoded_steps.len());
    for (idx, ts, step) in decoded_steps {
        match step {
            ParsedConvStep::User(text) => {
                messages.push(DiscoveredHistoryMessage {
                    id: Some(format!("step-{idx}")),
                    role: HistoryRole::User,
                    text,
                    timestamp_ms: ts,
                });
            }
            ParsedConvStep::Assistant { text, inline_tools } => {
                if let Some(reply) = text {
                    messages.push(DiscoveredHistoryMessage {
                        id: Some(format!("step-{idx}")),
                        role: HistoryRole::Assistant,
                        text: reply,
                        timestamp_ms: ts,
                    });
                }
                if !has_dedicated_tool_rows {
                    for (t_i, tool_line) in inline_tools.into_iter().enumerate() {
                        messages.push(DiscoveredHistoryMessage {
                            id: Some(format!("step-{idx}-tc-{t_i}")),
                            role: HistoryRole::Assistant,
                            text: tool_line,
                            timestamp_ms: ts,
                        });
                    }
                }
            }
            ParsedConvStep::Tool(tool_line) => {
                messages.push(DiscoveredHistoryMessage {
                    id: Some(format!("step-{idx}-tool")),
                    role: HistoryRole::Assistant,
                    text: tool_line,
                    timestamp_ms: ts,
                });
            }
        }
    }

    messages
}

fn load_antigravity_history_from_sqlite(
    home: &Path,
    conv_id: &str,
) -> Vec<DiscoveredHistoryMessage> {
    let db_path = home.join("conversation_summaries.db");
    let Ok(conn) = open_sqlite_readonly(&db_path) else {
        return Vec::new();
    };

    let summary_ts: i64 = conn
        .query_row(
            "SELECT last_modified_time FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1",
            [conv_id],
            |row| Ok(normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(row.get_ref(0).ok())).unwrap_or(0)),
        )
        .unwrap_or(0);

    let mut messages = Vec::new();
    let mut header_ts = summary_ts;
    if let Ok(mut stmt) = conn.prepare(
        "SELECT chunk_index, user_body, agent_body, last_modified_time FROM conversations_fts WHERE conversation_id = ?1 ORDER BY chunk_index ASC",
    ) && let Ok(rows) = stmt.query_map([conv_id], |row| {
        let chunk_idx: i64 = row.get(0).unwrap_or(0);
        let user_body: String = row.get(1).unwrap_or_default();
        let agent_body: String = row.get(2).unwrap_or_default();
        let ts = normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(row.get_ref(3).ok())).unwrap_or(0);
        Ok((chunk_idx, user_body, agent_body, ts))
    }) {
        for (chunk_idx, user_body, agent_body, row_ts) in rows.flatten() {
            if row_ts > header_ts {
                header_ts = row_ts;
            }
            let ts = if row_ts > 0 { row_ts } else { header_ts };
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
        let ts = normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(row.get_ref(1).ok())).unwrap_or(0);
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

fn load_antigravity_jsonl_transcript(file_path: &Path) -> Option<Vec<DiscoveredHistoryMessage>> {
    let mut messages = Vec::new();
    if let Ok(file) = File::open(file_path) {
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
    } else {
        return None;
    }

    Some(messages)
}

fn load_antigravity_history_in_home(home: &Path, conv_id: &str) -> Vec<DiscoveredHistoryMessage> {
    let logs_dir = home
        .join("brain")
        .join(conv_id)
        .join(".system_generated")
        .join("logs");
    for transcript_name in ["transcript_full.jsonl", "transcript.jsonl"] {
        let p = logs_dir.join(transcript_name);
        if p.is_file()
            && let Some(msgs) = load_antigravity_jsonl_transcript(&p)
            && !msgs.is_empty()
        {
            return msgs;
        }
    }

    let conv_db_msgs = load_antigravity_history_from_conv_db(home, conv_id);
    if !conv_db_msgs.is_empty() {
        return conv_db_msgs;
    }

    load_antigravity_history_from_sqlite(home, conv_id)
}

fn candidate_antigravity_homes_for_fallback(primary_home: Option<&Path>) -> Vec<PathBuf> {
    let mut homes = Vec::with_capacity(8);
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && !homes.contains(&p) {
            homes.push(p);
        }
    };

    if let Some(h) = primary_home {
        push_unique(h.to_path_buf());
        if let Some(parent) = h.parent() {
            for sub in ["antigravity", "antigravity-cli", "antigravity-ide", "gemini"] {
                push_unique(parent.join(sub));
            }
            if parent.file_name().and_then(|s| s.to_str()) == Some(".gemini")
                && let Some(user_root) = parent.parent()
            {
                let devspace = user_root
                    .join(".local")
                    .join("share")
                    .join("devspace")
                    .join("agy-home");
                if fs::metadata(devspace.join("conversation_summaries.db"))
                    .is_ok_and(|m| m.is_file() && m.len() > 0)
                {
                    push_unique(devspace);
                }
            }
        }
    }

    if let Some(user_home) = dirs::home_dir() {
        for h in super::default_antigravity_homes(&user_home) {
            push_unique(h);
        }
    }

    homes
}

pub(crate) fn load_antigravity_history_with_fallback(
    external_session_id: &str,
    source_path: Option<&Path>,
) -> Result<Vec<DiscoveredHistoryMessage>> {
    let extracted = source_path.and_then(extract_antigravity_home_and_conv_id);
    let trimmed_ext = external_session_id.trim();
    if let Some(path) = source_path
        && (trimmed_ext.is_empty()
            || extracted
                .as_ref()
                .is_none_or(|(_, p_cid)| p_cid == trimmed_ext))
        && let Ok(msgs) = load_antigravity_history(path)
        && !msgs.is_empty()
    {
        return Ok(msgs);
    }

    let conv_id = if !trimmed_ext.is_empty() {
        Some(trimmed_ext.to_owned())
    } else {
        extracted.as_ref().map(|(_, cid)| cid.clone())
    };

    let Some(cid) = conv_id else {
        return Ok(Vec::new());
    };

    let cand_homes =
        candidate_antigravity_homes_for_fallback(extracted.as_ref().map(|(h, _)| h.as_path()));
    for cand_home in &cand_homes {
        let msgs = load_antigravity_history_in_home(cand_home, &cid);
        if !msgs.is_empty() {
            return Ok(msgs);
        }
    }

    // Also allow resolving a Gemini CLI session by `external_session_id` when `source_path` was omitted.
    for sess in discover_gemini_cli_sessions_for_homes(&cand_homes, None) {
        if sess.external_session_id == cid
            && let Some(ref chat_path) = sess.source_path
            && chat_path.is_file()
        {
            return load_gemini_cli_history_file(chat_path);
        }
    }

    Ok(Vec::new())
}

pub fn load_antigravity_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    if path.extension().and_then(|s| s.to_str()) == Some("json") && path.is_file() {
        return load_gemini_cli_history_file(path);
    }

    let is_sqlite_conv_file = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| matches!(ext, "db" | "db-wal" | "db-shm" | "pb"));

    let mut messages = Vec::new();
    let direct_jsonl = if !is_sqlite_conv_file && path.is_file() {
        Some(path.to_path_buf())
    } else if !is_sqlite_conv_file
        && let Some(parent) = path.parent()
    {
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

    if let Some(ref jsonl_path) = direct_jsonl
        && let Some(parsed) = load_antigravity_jsonl_transcript(jsonl_path)
    {
        messages = parsed;
    }

    let extracted = extract_antigravity_home_and_conv_id(path);
    if messages.is_empty()
        && let Some((ref home, ref conv_id)) = extracted
    {
        for cand_home in candidate_antigravity_homes_for_fallback(Some(home.as_path())) {
            let fallback_msgs = load_antigravity_history_in_home(&cand_home, conv_id);
            if !fallback_msgs.is_empty() {
                messages = fallback_msgs;
                break;
            }
        }
    }

    if messages.is_empty() && direct_jsonl.is_none() {
        if is_sqlite_conv_file && path.is_file() {
            return Ok(messages);
        }
        if let Some((ref home, ref conv_id)) = extracted {
            let any_backing_store = candidate_antigravity_homes_for_fallback(Some(home.as_path()))
                .into_iter()
                .any(|cand| {
                    cand.join("conversation_summaries.db").is_file()
                        || cand
                            .join("conversations")
                            .join(format!("{conv_id}.db"))
                            .is_file()
                });
            if any_backing_store {
                return Ok(messages);
            }
        }
        let _ = File::open(path)
            .with_context(|| format!("open antigravity transcript {}", path.display()))?;
    }

    Ok(messages)
}

pub(crate) fn read_antigravity_daemon_pids(homes: &[PathBuf]) -> Vec<u32> {
    let mut pids = Vec::new();
    for home in homes {
        let Ok(entries) = fs::read_dir(home.join("daemon")) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            if let Ok(val) = serde_json::from_str::<Value>(&raw)
                && let Some(pid_u64) = val.get("pid").and_then(Value::as_u64)
                && let Ok(pid) = u32::try_from(pid_u64)
                && pid > 1
                && !pids.contains(&pid)
            {
                pids.push(pid);
            }
        }
    }
    pids
}

pub(crate) fn is_antigravity_active_status(raw: &str) -> bool {
    let s = raw.trim().to_ascii_uppercase();
    if s.is_empty() {
        return false;
    }
    if matches!(
        s.as_str(),
        "CASCADE_RUN_STATUS_RUNNING"
            | "CASCADE_RUN_STATUS_BUSY"
            | "CASCADE_RUN_STATUS_CANCELING"
            | "CASCADE_RUN_STATUS_CANCELLING"
            | "CASCADE_RUN_STATUS_PENDING"
            | "CASCADE_RUN_STATUS_QUEUED"
            | "CASCADE_RUN_STATUS_COMPACTING"
            | "CASCADE_RUN_STATUS_IN_PROGRESS"
            | "CASCADE_RUN_STATUS_EXECUTING"
            | "CASCADE_RUN_STATUS_STREAMING"
            | "RUNNING"
            | "BUSY"
            | "CANCELING"
            | "CANCELLING"
            | "IN_PROGRESS"
            | "PENDING"
            | "QUEUED"
            | "COMPACTING"
            | "EXECUTING"
            | "STREAMING"
    ) {
        return true;
    }
    if s.ends_with("IDLE")
        || s.ends_with("DONE")
        || s.ends_with("COMPLETED")
        || s.ends_with("COMPLETE")
        || s.ends_with("CANCELED")
        || s.ends_with("CANCELLED")
        || s.contains("ERROR")
        || s.contains("FAIL")
        || s.contains("STOP")
        || s.ends_with("PAUSED")
        || s.contains("ABORT")
        || s.contains("KILLED")
        || s.ends_with("UNSPECIFIED")
        || s.ends_with("UNKNOWN")
    {
        return false;
    }
    s.starts_with("CASCADE_RUN_STATUS_")
}

fn resolve_root_conversation_id<'a>(
    conv_id: &'a str,
    parent_map: &'a HashMap<String, String>,
) -> &'a str {
    let mut cur = conv_id;
    let mut visited: HashSet<&'a str> = HashSet::new();
    for _ in 0..64 {
        if !visited.insert(cur) {
            break;
        }
        match parent_map.get(cur) {
            Some(parent) if !parent.trim().is_empty() => {
                cur = parent.as_str();
            }
            _ => break,
        }
    }
    cur
}

fn recent_antigravity_brain_activity_ms(home: &Path, conv_id: &str) -> Option<i64> {
    let sys_dir = home.join("brain").join(conv_id).join(".system_generated");
    if !sys_dir.is_dir() {
        return None;
    }

    let mut latest_ms: Option<i64> = None;
    let mut bump = |path: &Path| {
        if let Ok(meta) = fs::metadata(path) {
            let mtime = file_timestamps_ms(&meta).1;
            if mtime > MIN_VALID_EPOCH_MS {
                latest_ms = Some(latest_ms.map_or(mtime, |cur| cur.max(mtime)));
            }
        }
    };

    let logs_dir = sys_dir.join("logs");
    bump(&logs_dir);
    bump(&logs_dir.join("transcript_full.jsonl"));
    bump(&logs_dir.join("transcript.jsonl"));

    let messages_dir = sys_dir.join("messages");
    if messages_dir.is_dir() {
        bump(&messages_dir);
        if let Ok(entries) = fs::read_dir(&messages_dir) {
            for entry in entries.flatten().take(16) {
                bump(&entry.path());
            }
        }
    }

    let steps_dir = sys_dir.join("steps");
    bump(&steps_dir);
    if let Ok(entries) = fs::read_dir(&steps_dir) {
        let mut top_numeric: [(u64, PathBuf); 2] = [(0, PathBuf::new()), (0, PathBuf::new())];
        let mut non_numeric_checked = 0usize;
        for entry in entries.flatten() {
            let fname = entry.file_name();
            if let Some(s) = fname.to_str()
                && let Ok(step_no) = s.parse::<u64>()
            {
                let p = entry.path();
                if step_no >= top_numeric[0].0 {
                    top_numeric[1] = std::mem::replace(&mut top_numeric[0], (step_no, p));
                } else if step_no > top_numeric[1].0 {
                    top_numeric[1] = (step_no, p);
                }
            } else if non_numeric_checked < 4 {
                non_numeric_checked += 1;
                bump(&entry.path());
            }
        }
        for (_, step_path) in top_numeric {
            if !step_path.as_os_str().is_empty() {
                bump(&step_path);
                bump(&step_path.join("output.txt"));
            }
        }
    }

    latest_ms
}

#[derive(Clone, Copy, Default)]
struct ConvDbActivity {
    db_mtime_ms: Option<i64>,
    wal_mtime_ms: Option<i64>,
    wal_len: u64,
    latest_step_status: Option<i64>,
}

impl ConvDbActivity {
    fn latest_file_ts(&self) -> Option<i64> {
        [self.db_mtime_ms, self.wal_mtime_ms]
            .into_iter()
            .flatten()
            .max()
    }
}

fn probe_conv_db_activity(home: &Path, conv_id: &str, now: i64) -> ConvDbActivity {
    let conv_dir = home.join("conversations");
    let db_path = conv_dir.join(format!("{conv_id}.db"));
    let wal_path = conv_dir.join(format!("{conv_id}.db-wal"));

    // IMPORTANT: Only stat `.db` and `.db-wal` BEFORE opening SQLite read-only! Never stat `.db-shm`
    // because opening a WAL DB read-only touches `.db-shm` mtime and would cause self-excited loops.
    let db_mtime_ms = fs::metadata(&db_path)
        .ok()
        .filter(|m| m.is_file())
        .map(|m| file_timestamps_ms(&m).1)
        .filter(|&t| t > MIN_VALID_EPOCH_MS);

    let (wal_mtime_ms, wal_len) = match fs::metadata(&wal_path) {
        Ok(m) if m.is_file() => {
            let mtime = file_timestamps_ms(&m).1;
            (
                (mtime > MIN_VALID_EPOCH_MS && m.len() > 0).then_some(mtime),
                m.len(),
            )
        }
        _ => (None, 0),
    };

    let latest_ts = [db_mtime_ms, wal_mtime_ms].into_iter().flatten().max();
    let latest_step_status = if db_mtime_ms.is_some()
        && latest_ts.is_some_and(|ts| ts >= now.saturating_sub(THINKING_ACTIVE_WINDOW_MS))
    {
        query_latest_conv_step_status(&db_path)
    } else {
        None
    };

    ConvDbActivity {
        db_mtime_ms,
        wal_mtime_ms,
        wal_len,
        latest_step_status,
    }
}

fn query_latest_conv_step_status(conv_db_path: &Path) -> Option<i64> {
    let conn = open_sqlite_readonly(conv_db_path).ok()?;
    if let Ok(mut stmt) =
        conn.prepare("SELECT COALESCE(step_type, -1), status FROM steps ORDER BY idx DESC LIMIT 8")
        && let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0).unwrap_or(-1), row.get::<_, i64>(1)?))
        })
    {
        let tail: Vec<(i64, i64)> = rows.flatten().collect();
        if let Some(&(top_type, top_status)) = tail.first() {
            if matches!(top_status, 1 | 2 | 4) {
                return Some(top_status);
            }
            // When Antigravity dispatches parallel tool calls, one fast sibling tool step (`idx = N`)
            // may reach `status = 3` (DONE) while a slower sibling tool step (`idx = N - 1`) in the
            // same batch is still `status IN (1, 2, 4)`! Scan trailing tool rows up to the latest
            // user/planner boundary (`14` / `15`) or terminal cancellation/error (`6` / `7`).
            if !matches!(top_type, 14 | 15) && !matches!(top_status, 6 | 7) {
                for &(st_type, st_status) in &tail[1..] {
                    if matches!(st_type, 14 | 15) || matches!(st_status, 6 | 7) {
                        break;
                    }
                    if matches!(st_status, 1 | 2 | 4) {
                        return Some(st_status);
                    }
                }
            }
            return Some(top_status);
        }
        return None;
    }

    conn.query_row(
        "SELECT status FROM steps ORDER BY idx DESC LIMIT 1",
        [],
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .ok()
    .flatten()
}

fn load_antigravity_parent_map(conn: &rusqlite::Connection) -> HashMap<String, String> {
    let mut parent_map = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT conversation_id, parent_conversation_id \
         FROM conversation_summaries \
         WHERE parent_conversation_id IS NOT NULL AND parent_conversation_id != ''",
    ) && let Ok(rows) = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) {
        for (cid, pid) in rows.flatten() {
            if !cid.trim().is_empty() && !pid.trim().is_empty() {
                parent_map.insert(cid, pid);
            }
        }
    }

    if let Ok(mut stmt) = conn.prepare(
        "SELECT conversation_id, parent_id \
         FROM conversation_parents \
         WHERE parent_id IS NOT NULL AND parent_id != ''",
    ) && let Ok(rows) = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) {
        for (cid, pid) in rows.flatten() {
            if !cid.trim().is_empty() && !pid.trim().is_empty() {
                parent_map.entry(cid).or_insert(pid);
            }
        }
    }
    parent_map
}

#[derive(Clone)]
struct SummaryCandidateRow {
    conv_id: String,
    title_raw: Option<String>,
    preview_raw: Option<String>,
    last_mod: Option<i64>,
    ws_uris: Option<String>,
    last_user: Option<i64>,
    step_count: i64,
    status: String,
    not_fully_idle: i64,
}

fn collect_recent_fs_candidate_ids(home: &Path, now: i64) -> HashSet<String> {
    let mut ids = HashSet::new();

    if let Ok(entries) = fs::read_dir(home.join("conversations")) {
        let cutoff = now.saturating_sub(CONV_STEPS_ACTIVE_WINDOW_MS);
        for entry in entries.flatten() {
            let fname_os = entry.file_name();
            let Some(fname) = fname_os.to_str() else {
                continue;
            };
            let Some(conv_id) = fname
                .strip_suffix(".db-wal")
                .or_else(|| fname.strip_suffix(".db"))
            else {
                continue;
            };
            if conv_id.trim().is_empty() {
                continue;
            }
            if let Ok(meta) = entry.metadata()
                && meta.is_file()
            {
                if fname.ends_with(".db-wal") && meta.len() == 0 {
                    continue;
                }
                let mtime = file_timestamps_ms(&meta).1;
                if mtime >= cutoff {
                    ids.insert(conv_id.to_owned());
                }
            }
        }
    }

    if let Ok(entries) = fs::read_dir(home.join("brain")) {
        let cutoff = now.saturating_sub(BRAIN_FRESH_WINDOW_MS);
        for entry in entries.flatten() {
            let fname_os = entry.file_name();
            let Some(conv_id) = fname_os.to_str().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            if recent_antigravity_brain_activity_ms(home, conv_id)
                .is_some_and(|bts| bts >= cutoff)
            {
                ids.insert(conv_id.to_owned());
            }
        }
    }

    ids
}

/// Queries Antigravity SQLite + WAL + per-conversation `conversations/<id>.db` + `brain/` stores
/// for top-level non-killed conversations that currently have an in-flight turn:
/// 1. Multi-hop subagent rollup via both `conversation_summaries.parent_conversation_id` and
///    `conversation_parents` (`nesting_depth >= 1`).
/// 2. Complete active status enum (`CASCADE_RUN_STATUS_{RUNNING,PENDING,QUEUED,COMPACTING}`, etc.)
///    and 10-minute long-thinking retention (`not_fully_idle != 0`) plus 180s mid-session
///    `language_server` restart resilience.
/// 3. Zero-latency `conversations/<id>.db-wal` (`mtime > summary_last_modified_ms + 1_500`),
///    `brain/<id>/.system_generated/{steps,logs,messages}` ahead-of-summary writes, and
///    `conversations/<id>.db` `steps.status IN (1, 2)` inspection — while cleanly returning idle
///    when `CASCADE_RUN_STATUS_IDLE`, `not_fully_idle == 0`, `wal_mtime <= summary + 1_500`, and
///    latest step `status NOT IN (1, 2)`.
pub(crate) fn running_antigravity_sessions_in(
    homes: &[PathBuf],
    min_started_at_ms: i64,
) -> Vec<DiscoveredSession> {
    let now = now_ms();
    let mut unique: HashMap<String, DiscoveredSession> = HashMap::new();

    let passes_lifetime = |ts: i64| -> bool {
        ts > MIN_VALID_EPOCH_MS
            && (ts >= min_started_at_ms || ts >= now.saturating_sub(RESTART_RECENT_WINDOW_MS))
    };
    let passes_active_status_lifetime = |ts: i64| -> bool {
        ts > MIN_VALID_EPOCH_MS
            && (ts >= min_started_at_ms || ts >= now.saturating_sub(THINKING_ACTIVE_WINDOW_MS))
    };

    for home in homes {
        let db_path = home.join("conversation_summaries.db");
        let fs_cand_ids = collect_recent_fs_candidate_ids(home, now);

        let conn_opt = if db_path.is_file()
            && fs::metadata(&db_path).is_ok_and(|m| m.len() > 0)
        {
            open_sqlite_readonly(&db_path).ok()
        } else {
            None
        };

        let Some(conn) = conn_opt else {
            // Even without `conversation_summaries.db`, check if a brand-new `conversations/<id>.db`
            // has `steps.status IN (1, 2, 4)` right now.
            for cid in fs_cand_ids {
                let probe = probe_conv_db_activity(home, &cid, now);
                if let Some(conv_ts) = probe.latest_file_ts()
                    && conv_ts >= now.saturating_sub(CONV_STEPS_ACTIVE_WINDOW_MS)
                    && passes_lifetime(conv_ts)
                    && matches!(probe.latest_step_status, Some(1 | 2 | 4))
                {
                    let (source_path, _, _) = resolve_antigravity_source_and_mtime(home, &cid);
                    unique.insert(
                        cid.clone(),
                        DiscoveredSession {
                            engine: EngineKind::Antigravity,
                            external_session_id: cid.clone(),
                            title: format!("Antigravity Session {}", short_id(&cid)),
                            cwd: default_home_cwd(),
                            created_at_ms: conv_ts,
                            updated_at_ms: conv_ts,
                            source_path: Some(source_path),
                        },
                    );
                }
            }
            continue;
        };

        let columns: HashSet<String> = match conn
            .prepare("SELECT name FROM pragma_table_info('conversation_summaries')")
            .and_then(|mut s| {
                let mapped = s.query_map([], |row| row.get::<_, String>(0))?;
                Ok(mapped.filter_map(Result::ok).collect::<HashSet<_>>())
            }) {
            Ok(cols) => cols,
            Err(_) => continue,
        };
        if !columns.contains("status") {
            continue;
        }

        let has_not_fully_idle = columns.contains("not_fully_idle");
        let step_expr = if columns.contains("step_count") {
            "step_count"
        } else {
            "-1"
        };
        let nfi_col_expr = if has_not_fully_idle {
            "not_fully_idle"
        } else {
            "0"
        };
        let nfi_truthy_pred = if has_not_fully_idle {
            "(COALESCE(not_fully_idle, 0) != 0 OR lower(CAST(not_fully_idle AS TEXT)) = 'true')"
        } else {
            "0 != 0"
        };

        let parent_map = load_antigravity_parent_map(&conn);

        // 1. Roll up any running descendant subagent (at arbitrary depth >= 1) to its top-level root.
        let mut running_root_child_ts: HashMap<String, i64> = HashMap::new();
        let child_sql = format!(
            "SELECT conversation_id, parent_conversation_id, last_modified_time, \
                    last_user_input_time, status, {nfi_col_expr} \
             FROM conversation_summaries \
             WHERE killed = 0 \
               AND (parent_conversation_id != '' \
                    OR status != 'CASCADE_RUN_STATUS_IDLE' \
                    OR {nfi_truthy_pred})"
        );
        if let Ok(mut child_stmt) = conn.prepare(&child_sql)
            && let Ok(rows) = child_stmt.query_map([], |row| {
                let cid: String = row.get(0)?;
                let pid: String = row.get(1).unwrap_or_default();
                let last_mod = normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(row.get_ref(2).ok()));
                let last_user = normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(row.get_ref(3).ok()));
                let status: String = row.get(4).unwrap_or_default();
                let nfi = i64::from(sqlite_value_is_truthy(row.get_ref(5).ok()));
                Ok((cid, pid, last_mod, last_user, status, nfi))
            })
        {
            for (cid, pid, last_mod, last_user, status, nfi) in rows.flatten() {
                if cid.trim().is_empty() {
                    continue;
                }
                let is_sub = !pid.trim().is_empty() || parent_map.contains_key(&cid);
                if !is_sub {
                    continue;
                }
                let root_id = resolve_root_conversation_id(&cid, &parent_map);
                if root_id == cid || root_id.trim().is_empty() {
                    continue;
                }

                let valid_mod = last_mod.filter(|&t| t > MIN_VALID_EPOCH_MS);
                let valid_user = last_user.filter(|&t| t > MIN_VALID_EPOCH_MS);
                let status_active = is_antigravity_active_status(&status);
                let brain_ts = if status_active || nfi != 0 || fs_cand_ids.contains(&cid) {
                    recent_antigravity_brain_activity_ms(home, &cid)
                } else {
                    None
                };
                let probe = if fs_cand_ids.contains(&cid) || nfi != 0 {
                    probe_conv_db_activity(home, &cid, now)
                } else {
                    ConvDbActivity::default()
                };
                let conv_ts = probe.latest_file_ts();
                let best_ts = [valid_mod, valid_user, brain_ts, conv_ts]
                    .into_iter()
                    .flatten()
                    .max();

                let summary_mod = valid_mod.unwrap_or(0);
                let child_active = (status_active
                    && best_ts.is_some_and(passes_active_status_lifetime))
                    || (nfi != 0
                        && best_ts.is_some_and(|ts| {
                            passes_lifetime(ts)
                                && ts >= now.saturating_sub(THINKING_ACTIVE_WINDOW_MS)
                        }))
                    || (conv_ts.is_some_and(|ts| {
                        ts >= now.saturating_sub(CONV_STEPS_ACTIVE_WINDOW_MS)
                            && passes_lifetime(ts)
                    }) && matches!(probe.latest_step_status, Some(1 | 2 | 4)))
                    || (probe.wal_len > 0
                        && probe.wal_mtime_ms.is_some_and(|wm| {
                            wm >= now.saturating_sub(WAL_FRESH_WINDOW_MS)
                                && passes_lifetime(wm)
                                && wm > summary_mod.saturating_add(SUMMARY_SETTLE_SLACK_MS)
                        }));

                if child_active && let Some(ts) = best_ts {
                    running_root_child_ts
                        .entry(root_id.to_owned())
                        .and_modify(|cur| *cur = (*cur).max(ts))
                        .or_insert(ts);
                }
            }
        }

        // Also check filesystem-active subagents that may still appear completely idle in SQLite.
        for fs_id in &fs_cand_ids {
            let root_id = resolve_root_conversation_id(fs_id, &parent_map);
            if root_id != fs_id && !root_id.trim().is_empty() {
                let probe = probe_conv_db_activity(home, fs_id, now);
                let brain_ts = recent_antigravity_brain_activity_ms(home, fs_id);
                let conv_ts = probe.latest_file_ts();
                if matches!(probe.latest_step_status, Some(1 | 2 | 4))
                    && let Some(ts) = conv_ts
                    && ts >= now.saturating_sub(CONV_STEPS_ACTIVE_WINDOW_MS)
                    && passes_lifetime(ts)
                {
                    running_root_child_ts
                        .entry(root_id.to_owned())
                        .and_modify(|cur| *cur = (*cur).max(ts))
                        .or_insert(ts);
                } else if let Some(wm) = probe.wal_mtime_ms
                    && probe.wal_len > 0
                    && wm >= now.saturating_sub(WAL_FRESH_WINDOW_MS)
                    && passes_lifetime(wm)
                {
                    let sub_summary_mod: i64 = conn
                        .query_row(
                            "SELECT last_modified_time FROM conversation_summaries WHERE conversation_id = ?1",
                            [fs_id],
                            |r| {
                                Ok(normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(
                                    r.get_ref(0).ok(),
                                ))
                                .unwrap_or(0))
                            },
                        )
                        .unwrap_or(0);
                    if wm > sub_summary_mod.saturating_add(SUMMARY_SETTLE_SLACK_MS) {
                        running_root_child_ts
                            .entry(root_id.to_owned())
                            .and_modify(|cur| *cur = (*cur).max(wm))
                            .or_insert(wm);
                    }
                } else if let Some(bts) = brain_ts
                    && bts >= now.saturating_sub(BRAIN_FRESH_WINDOW_MS)
                    && passes_lifetime(bts)
                {
                    let sub_summary_mod: i64 = conn
                        .query_row(
                            "SELECT last_modified_time FROM conversation_summaries WHERE conversation_id = ?1",
                            [fs_id],
                            |r| {
                                Ok(normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(
                                    r.get_ref(0).ok(),
                                ))
                                .unwrap_or(0))
                            },
                        )
                        .unwrap_or(0);
                    if bts > sub_summary_mod.saturating_add(SUMMARY_SETTLE_SLACK_MS) {
                        running_root_child_ts
                            .entry(root_id.to_owned())
                            .and_modify(|cur| *cur = (*cur).max(bts))
                            .or_insert(bts);
                    }
                }
            }
        }

        // 2. Collect top-level candidate rows from SQLite + filesystem WAL/steps/brain candidates.
        let mut candidate_rows: HashMap<String, SummaryCandidateRow> = HashMap::new();
        let top_where = if has_not_fully_idle {
            format!("((status != 'CASCADE_RUN_STATUS_IDLE' AND status != '') OR {nfi_truthy_pred})")
        } else {
            "(status != 'CASCADE_RUN_STATUS_IDLE' AND status != '')".to_owned()
        };
        let top_sql = format!(
            "SELECT conversation_id, title, preview, last_modified_time, workspace_uris, \
                    last_user_input_time, {step_expr}, status, {nfi_col_expr} \
             FROM conversation_summaries \
             WHERE parent_conversation_id = '' AND killed = 0 AND {top_where} \
             ORDER BY last_modified_time DESC"
        );
        if let Ok(mut stmt) = conn.prepare(&top_sql)
            && let Ok(rows) = stmt.query_map([], |row| {
                Ok(SummaryCandidateRow {
                    conv_id: row.get(0)?,
                    title_raw: row.get(1).ok(),
                    preview_raw: row.get(2).ok(),
                    last_mod: normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(row.get_ref(3).ok())),
                    ws_uris: row.get(4).ok(),
                    last_user: normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(row.get_ref(5).ok())),
                    step_count: row.get(6).unwrap_or(-1),
                    status: row.get(7).unwrap_or_default(),
                    not_fully_idle: i64::from(sqlite_value_is_truthy(row.get_ref(8).ok())),
                })
            })
        {
            for r in rows.flatten() {
                if !r.conv_id.trim().is_empty() && !parent_map.contains_key(&r.conv_id) {
                    candidate_rows.insert(r.conv_id.clone(), r);
                }
            }
        }

        // Pull summary metadata for any top-level conversation triggered by child subagents or
        // fresh WAL / conv-db / brain activity even if its summary row currently says IDLE.
        let mut extra_root_ids: HashSet<String> = running_root_child_ts.keys().cloned().collect();
        for fs_id in &fs_cand_ids {
            let root_id = resolve_root_conversation_id(fs_id, &parent_map);
            if !root_id.trim().is_empty() {
                extra_root_ids.insert(root_id.to_owned());
            }
        }

        let single_sql = format!(
            "SELECT conversation_id, title, preview, last_modified_time, workspace_uris, \
                    last_user_input_time, {step_expr}, status, {nfi_col_expr}, killed, parent_conversation_id \
             FROM conversation_summaries \
             WHERE conversation_id = ?1 LIMIT 1"
        );
        let mut single_stmt_opt = conn.prepare(&single_sql).ok();
        for root_id in extra_root_ids {
            if candidate_rows.contains_key(&root_id) {
                continue;
            }
            let queried_opt = single_stmt_opt.as_mut().and_then(|s_stmt| {
                s_stmt
                    .query_row([&root_id], |row| {
                        let item = SummaryCandidateRow {
                            conv_id: row.get(0)?,
                            title_raw: row.get(1).ok(),
                            preview_raw: row.get(2).ok(),
                            last_mod: normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(
                                row.get_ref(3).ok(),
                            )),
                            ws_uris: row.get(4).ok(),
                            last_user: normalize_antigravity_ts_ms(sqlite_value_to_ts_ms(
                                row.get_ref(5).ok(),
                            )),
                            step_count: row.get(6).unwrap_or(-1),
                            status: row.get(7).unwrap_or_default(),
                            not_fully_idle: i64::from(sqlite_value_is_truthy(row.get_ref(8).ok())),
                        };
                        let killed: i64 = row.get(9).unwrap_or(0);
                        let parent_cid: String = row.get(10).unwrap_or_default();
                        Ok((item, killed, parent_cid))
                    })
                    .optional()
                    .ok()
            });
            if let Some(Some((row_item, killed, parent_cid))) = queried_opt {
                if killed == 0 && parent_cid.trim().is_empty() && !parent_map.contains_key(&root_id)
                {
                    candidate_rows.insert(root_id, row_item);
                }
            } else if !parent_map.contains_key(&root_id) {
                // Brand-new conversation written to `conversations/<id>.db` before summary insertion.
                candidate_rows.insert(
                    root_id.clone(),
                    SummaryCandidateRow {
                        conv_id: root_id,
                        title_raw: None,
                        preview_raw: None,
                        last_mod: None,
                        ws_uris: None,
                        last_user: None,
                        step_count: 1,
                        status: String::new(),
                        not_fully_idle: 0,
                    },
                );
            }
        }

        // 3. Evaluate the 3-layer running predicate on each top-level candidate.
        for cand in candidate_rows.into_values() {
            let conv_id = cand.conv_id;
            if conv_id.trim().is_empty() {
                continue;
            }
            let valid_mod = cand.last_mod.filter(|&t| t > MIN_VALID_EPOCH_MS);
            let valid_user = cand.last_user.filter(|&t| t > MIN_VALID_EPOCH_MS);
            let summary_mod_ms = valid_mod.unwrap_or(0);

            let status_active = is_antigravity_active_status(&cand.status);
            let child_ts = running_root_child_ts.get(&conv_id).copied();
            let brain_ts = if cand.not_fully_idle != 0
                || status_active
                || fs_cand_ids.contains(&conv_id)
            {
                recent_antigravity_brain_activity_ms(home, &conv_id)
            } else {
                None
            };
            let probe = if cand.not_fully_idle != 0
                || status_active
                || fs_cand_ids.contains(&conv_id)
            {
                probe_conv_db_activity(home, &conv_id, now)
            } else {
                ConvDbActivity::default()
            };
            let conv_ts = probe.latest_file_ts();

            let top_ts = [valid_mod, valid_user, brain_ts, conv_ts]
                .into_iter()
                .flatten()
                .max();

            // Layer A: Explicit active run status (RUNNING / PENDING / QUEUED / COMPACTING / IN_PROGRESS).
            let direct_running =
                status_active && top_ts.is_some_and(passes_active_status_lifetime);

            // Layer B: Multi-hop child/descendant subagent running, OR `not_fully_idle != 0` within
            // the 10-minute deep-thinking window (preventing 30-180s silent model thinking drops!).
            let child_running = child_ts.is_some();
            let thinking_running = cand.not_fully_idle != 0
                && top_ts.is_some_and(|ts| {
                    passes_lifetime(ts) && ts >= now.saturating_sub(THINKING_ACTIVE_WINDOW_MS)
                });

            // Layer C: Zero-latency per-conversation `conversations/<id>.db-wal` / `steps.status IN (1, 2, 4)`
            // / `brain/` ahead-of-summary detection.
            let step_running = conv_ts.is_some_and(|ts| {
                ts >= now.saturating_sub(CONV_STEPS_ACTIVE_WINDOW_MS) && passes_lifetime(ts)
            }) && matches!(probe.latest_step_status, Some(1 | 2 | 4));

            let wal_ahead = probe.wal_len > 0
                && probe.wal_mtime_ms.is_some_and(|wm| {
                    wm >= now.saturating_sub(WAL_FRESH_WINDOW_MS)
                        && passes_lifetime(wm)
                        && wm > summary_mod_ms.saturating_add(SUMMARY_SETTLE_SLACK_MS)
                });

            let brain_ahead = brain_ts.is_some_and(|bts| {
                bts >= now.saturating_sub(BRAIN_FRESH_WINDOW_MS)
                    && passes_lifetime(bts)
                    && bts > summary_mod_ms.saturating_add(SUMMARY_SETTLE_SLACK_MS)
            });

            if !direct_running
                && !child_running
                && !thinking_running
                && !step_running
                && !wal_ahead
                && !brain_ahead
            {
                continue;
            }

            let Some(effective_ts) = [top_ts, child_ts].into_iter().flatten().max() else {
                continue;
            };

            let (source_path, has_backing_file, _) =
                resolve_antigravity_source_and_mtime(home, &conv_id);

            let cleaned_title = cand
                .title_raw
                .as_deref()
                .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
                .filter(|s| !s.is_empty());
            let cleaned_preview = cand
                .preview_raw
                .as_deref()
                .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
                .filter(|s| !s.is_empty());
            if cleaned_title.is_none()
                && cleaned_preview.is_none()
                && !has_backing_file
                && cand.step_count <= 0
            {
                continue;
            }

            let cwd = cand
                .ws_uris
                .as_deref()
                .and_then(parse_antigravity_workspace_cwd)
                .unwrap_or_else(default_home_cwd);
            let title_candidate = cleaned_title
                .or(cleaned_preview)
                .unwrap_or_else(|| format!("Antigravity Session {}", short_id(&conv_id)));

            if unique
                .get(&conv_id)
                .is_none_or(|existing| effective_ts > existing.updated_at_ms)
            {
                unique.insert(
                    conv_id.clone(),
                    DiscoveredSession {
                        engine: EngineKind::Antigravity,
                        external_session_id: conv_id,
                        title: title_candidate,
                        cwd,
                        created_at_ms: top_ts.unwrap_or(effective_ts),
                        updated_at_ms: effective_ts,
                        source_path: Some(source_path),
                    },
                );
            }
        }
    }

    let mut out: Vec<_> = unique.into_values().collect();
    out.sort_unstable_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

// ============================================================================
// Gemini CLI (`~/.gemini/tmp/*/chats/session-*.json`) Discovery & Live Turn Gate
// ============================================================================

fn collect_gemini_cli_tmp_dirs(homes: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if p.is_dir() && !dirs.contains(&p) {
            dirs.push(p);
        }
    };

    if let Some(custom) = std::env::var_os("GEMINI_CLI_HOME").filter(|s| !s.is_empty()) {
        let base = PathBuf::from(custom);
        push_unique(base.join(".gemini").join("tmp"));
        push_unique(base.join("tmp"));
    }

    for home in homes {
        push_unique(home.join("tmp"));
        if let Some(parent) = home.parent()
            && parent.file_name().and_then(|s| s.to_str()) == Some(".gemini")
        {
            push_unique(parent.join("tmp"));
        }
    }
    dirs
}

fn read_gemini_projects_map(gemini_dot_dir: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let projects_file = gemini_dot_dir.join("projects.json");
    let Ok(file) = File::open(projects_file) else {
        return map;
    };
    let mut buf = Vec::new();
    if file.take(2 * 1024 * 1024).read_to_end(&mut buf).is_err() || buf.is_empty() {
        return map;
    }
    let Ok(doc) = serde_json::from_slice::<Value>(&buf) else {
        return map;
    };
    let obj_opt = doc
        .get("projects")
        .and_then(Value::as_object)
        .or_else(|| doc.as_object());
    if let Some(obj) = obj_opt {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                if k.starts_with('/') || (k.len() >= 2 && k.as_bytes()[1] == b':') {
                    // `{ "/path/to/project": "slug_or_hash" }`
                    map.insert(s.trim().to_owned(), k.trim().to_owned());
                } else if s.starts_with('/') || (s.len() >= 2 && s.as_bytes()[1] == b':') {
                    // `{ "slug_or_hash": "/path/to/project" }`
                    map.insert(k.trim().to_owned(), s.trim().to_owned());
                }
            }
        }
    }
    map
}

/// Pure-Rust SHA-256 hex digest (RFC 6234) so Gemini CLI `<sha256(project_cwd)>` folders under
/// `~/.gemini/tmp/` match `project_cwd` even when `.project_root` / `projects.json` is absent.
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in w.iter_mut().take(16).enumerate() {
            let off = i * 4;
            *word = u32::from_be_bytes([chunk[off], chunk[off + 1], chunk[off + 2], chunk[off + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for word in h {
        for byte in word.to_be_bytes() {
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

fn read_json_bounded(path: &Path, max_bytes: u64) -> Option<Value> {
    let file = File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(max_bytes).read_to_end(&mut buf).ok()?;
    if buf.is_empty() {
        return None;
    }
    serde_json::from_slice::<Value>(&buf).ok()
}

fn extract_gemini_cli_msg_text(msg: &Value) -> Option<String> {
    if let Some(content) = msg.get("content") {
        if let Some(txt) = extract_text_from_content_value(content) {
            return Some(txt);
        }
        if let Some(parts) = content.as_array() {
            let mut joined = Vec::new();
            for p in parts {
                if let Some(t) = p.get("text").and_then(Value::as_str)
                    && !t.trim().is_empty()
                {
                    joined.push(t.to_owned());
                }
            }
            if !joined.is_empty() {
                return Some(joined.join("\n"));
            }
        }
    }
    if let Some(parts) = msg.get("parts").and_then(Value::as_array) {
        let mut joined = Vec::new();
        for p in parts {
            if let Some(t) = p.get("text").and_then(Value::as_str)
                && !t.trim().is_empty()
            {
                joined.push(t.to_owned());
            }
        }
        if !joined.is_empty() {
            return Some(joined.join("\n"));
        }
    }
    msg.get("text")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(ToOwned::to_owned)
}

fn gemini_cli_msg_role(msg: &Value) -> Option<&str> {
    msg.get("type")
        .and_then(Value::as_str)
        .or_else(|| msg.get("role").and_then(Value::as_str))
}

fn parse_gemini_cli_session_file(
    path: &Path,
    fallback_cwd: Option<&str>,
) -> Option<(DiscoveredSession, bool)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let (btime_ms, mtime_ms) = file_timestamps_ms(&meta);
    let doc = read_json_bounded(path, MAX_GEMINI_CLI_JSON_BYTES)?;

    let ext_id = doc
        .get("sessionId")
        .or_else(|| doc.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            let stem = path.file_stem()?.to_str()?.trim();
            let stripped = stem.strip_prefix("session-").unwrap_or(stem);
            (!stripped.is_empty()).then(|| stripped.to_owned())
        })?;

    let messages = doc.get("messages").and_then(Value::as_array)?;
    if messages.is_empty() {
        return None;
    }

    let mut first_user_title: Option<String> = None;
    let mut latest_msg_ts: Option<i64> = None;
    let mut earliest_msg_ts: Option<i64> = None;

    for msg in messages {
        if let Some(ts) = msg.get("timestamp").and_then(parse_json_timestamp_ms) {
            earliest_msg_ts = Some(earliest_msg_ts.map_or(ts, |cur| cur.min(ts)));
            latest_msg_ts = Some(latest_msg_ts.map_or(ts, |cur| cur.max(ts)));
        }
        if first_user_title.is_none()
            && gemini_cli_msg_role(msg)
                .is_some_and(|r| r.eq_ignore_ascii_case("user"))
            && let Some(txt) = extract_gemini_cli_msg_text(msg)
        {
            let cleaned = first_line_truncated(&txt, MAX_TITLE_CHARS);
            if !cleaned.is_empty() {
                first_user_title = Some(cleaned);
            }
        }
    }

    let explicit_title = doc
        .get("title")
        .or_else(|| doc.get("summary"))
        .and_then(Value::as_str)
        .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
        .filter(|s| !s.is_empty());

    let title = explicit_title
        .or(first_user_title)
        .unwrap_or_else(|| format!("Gemini Session {}", short_id(&ext_id)));

    let cwd = doc
        .get("cwd")
        .or_else(|| doc.get("projectRoot"))
        .or_else(|| doc.get("workspaceRoot"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| fallback_cwd.map(ToOwned::to_owned))
        .unwrap_or_else(default_home_cwd);

    let created_at_ms = doc
        .get("startTime")
        .or_else(|| doc.get("createdAt"))
        .and_then(parse_json_timestamp_ms)
        .or(earliest_msg_ts)
        .unwrap_or(btime_ms);

    let updated_at_ms = [
        doc.get("lastUpdated")
            .or_else(|| doc.get("updatedAt"))
            .and_then(parse_json_timestamp_ms),
        latest_msg_ts,
        Some(mtime_ms),
    ]
    .into_iter()
    .flatten()
    .max()
    .unwrap_or(mtime_ms);

    let turn_open = evaluate_gemini_cli_messages_turn_open(messages);

    Some((
        DiscoveredSession {
            engine: EngineKind::Antigravity,
            external_session_id: ext_id,
            title,
            cwd,
            created_at_ms,
            updated_at_ms,
            source_path: Some(path.to_path_buf()),
        },
        turn_open,
    ))
}

fn evaluate_gemini_cli_messages_turn_open(messages: &[Value]) -> bool {
    let Some(last) = messages.iter().rev().find(|m| {
        m.is_object()
            && !gemini_cli_msg_role(m)
                .is_some_and(|r| r.eq_ignore_ascii_case("info"))
    }) else {
        return false;
    };

    let Some(role_raw) = gemini_cli_msg_role(last) else {
        return false;
    };
    let role = role_raw.trim().to_ascii_lowercase();

    match role.as_str() {
        "error" | "cancelled" | "canceled" | "aborted" => false,
        "user" | "tool" | "tool_result" | "toolresult" | "function" => {
            if let Some(txt) = extract_gemini_cli_msg_text(last) {
                let low = txt.to_ascii_lowercase();
                if low.contains("[request interrupted")
                    || low.contains("[cancelled")
                    || low.contains("[canceled")
                    || low.contains("[execution aborted")
                {
                    return false;
                }
            }
            true
        }
        "gemini" | "model" | "assistant" => {
            if last.get("error").is_some_and(|e| !e.is_null()) {
                return false;
            }
            if last.get("streaming").and_then(Value::as_bool) == Some(true)
                || last.get("partial").and_then(Value::as_bool) == Some(true)
            {
                return true;
            }
            if let Some(st) = last.get("status").and_then(Value::as_str) {
                let st_low = st.trim().to_ascii_lowercase();
                if matches!(
                    st_low.as_str(),
                    "running" | "streaming" | "in_progress" | "pending" | "executing"
                ) {
                    return true;
                }
                if matches!(
                    st_low.as_str(),
                    "completed" | "done" | "error" | "failed" | "cancelled" | "canceled" | "idle"
                ) {
                    return false;
                }
            }
            if let Some(tool_calls) = last.get("toolCalls").and_then(Value::as_array)
                && !tool_calls.is_empty()
            {
                let any_in_flight = tool_calls.iter().any(|tc| {
                    if let Some(st) = tc.get("status").and_then(Value::as_str) {
                        let st_low = st.trim().to_ascii_lowercase();
                        if matches!(
                            st_low.as_str(),
                            "executing" | "running" | "pending" | "scheduled" | "validating" | "in_progress"
                        ) {
                            return true;
                        }
                        if matches!(
                            st_low.as_str(),
                            "success"
                                | "completed"
                                | "done"
                                | "error"
                                | "failed"
                                | "cancelled"
                                | "canceled"
                                | "awaiting_approval"
                                | "confirming"
                        ) {
                            return false;
                        }
                    }
                    tc.get("result").is_none_or(Value::is_null)
                        && tc.get("resultDisplay").is_none_or(Value::is_null)
                });
                if any_in_flight {
                    return true;
                }
            }
            let check_parts = |parts: &[Value]| -> bool {
                parts.iter().any(|p| {
                    p.get("functionCall").is_some_and(|v| !v.is_null())
                        || matches!(
                            p.get("type").and_then(Value::as_str),
                            Some("tool_use" | "toolCall" | "tool_call")
                        )
                })
            };
            if last
                .get("content")
                .and_then(Value::as_array)
                .is_some_and(|arr| check_parts(arr))
                || last
                    .get("parts")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| check_parts(arr))
            {
                return true;
            }
            false
        }
        _ => false,
    }
}

pub(crate) fn is_gemini_cli_session_turn_open(path: &Path) -> bool {
    let Some(doc) = read_json_bounded(path, MAX_GEMINI_CLI_JSON_BYTES) else {
        return false;
    };
    doc.get("messages")
        .and_then(Value::as_array)
        .is_some_and(|msgs| evaluate_gemini_cli_messages_turn_open(msgs))
}

fn resolve_gemini_tmp_project_cwd(
    proj_dir: &Path,
    projects_map: &HashMap<String, String>,
    project_cwd_filter: Option<&str>,
) -> Option<String> {
    for marker in [".project_root", "project_root.txt"] {
        let p = proj_dir.join(marker);
        if let Ok(raw) = fs::read_to_string(&p) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    let dir_name = proj_dir.file_name().and_then(|s| s.to_str())?.trim();
    if let Some(mapped) = projects_map.get(dir_name) {
        return Some(mapped.clone());
    }
    if let Some(filter) = project_cwd_filter {
        let trimmed = filter.trim().trim_end_matches(['/', '\\']);
        let candidates = [
            filter.trim().to_owned(),
            trimmed.to_owned(),
            super::normalize_cwd_for_match(filter),
        ];
        for cand in candidates {
            if !cand.is_empty() && sha256_hex(cand.as_bytes()).eq_ignore_ascii_case(dir_name) {
                return Some(cand);
            }
        }
    }
    None
}

fn scan_gemini_cli_tmp_sessions(
    homes: &[PathBuf],
    project_cwd: Option<&str>,
    only_open_turns: bool,
) -> Vec<DiscoveredSession> {
    let mut deduped: HashMap<String, DiscoveredSession> = HashMap::new();

    for tmp_dir in collect_gemini_cli_tmp_dirs(homes) {
        let projects_map = tmp_dir
            .parent()
            .map(read_gemini_projects_map)
            .unwrap_or_default();
        let Ok(proj_entries) = fs::read_dir(&tmp_dir) else {
            continue;
        };
        for proj_entry in proj_entries.flatten() {
            let proj_dir = proj_entry.path();
            if !proj_dir.is_dir() {
                continue;
            }
            let chats_dir = proj_dir.join("chats");
            if !chats_dir.is_dir() {
                continue;
            }
            let resolved_cwd =
                resolve_gemini_tmp_project_cwd(&proj_dir, &projects_map, project_cwd);
            let Ok(chat_files) = fs::read_dir(&chats_dir) else {
                continue;
            };
            for file_entry in chat_files.flatten() {
                let file_path = file_entry.path();
                if file_path.extension().and_then(|s| s.to_str()) != Some("json") {
                    continue;
                }
                let Some((sess, turn_open)) =
                    parse_gemini_cli_session_file(&file_path, resolved_cwd.as_deref())
                else {
                    continue;
                };
                if only_open_turns && !turn_open {
                    continue;
                }
                if !cwd_matches_filter(&sess.cwd, project_cwd) {
                    continue;
                }
                match deduped.get(&sess.external_session_id) {
                    Some(existing) if existing.updated_at_ms >= sess.updated_at_ms => {}
                    _ => {
                        deduped.insert(sess.external_session_id.clone(), sess);
                    }
                }
            }
        }
    }

    let mut out: Vec<DiscoveredSession> = deduped.into_values().collect();
    out.sort_unstable_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

pub(crate) fn discover_gemini_cli_sessions_for_homes(
    homes: &[PathBuf],
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    scan_gemini_cli_tmp_sessions(homes, project_cwd, false)
}

pub(crate) fn discover_gemini_cli_open_turn_sessions(homes: &[PathBuf]) -> Vec<DiscoveredSession> {
    scan_gemini_cli_tmp_sessions(homes, None, true)
}

fn load_gemini_cli_history_file(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file = File::open(path)
        .with_context(|| format!("open gemini cli session {}", path.display()))?;
    let mut buf = Vec::new();
    file.take(MAX_GEMINI_CLI_JSON_BYTES).read_to_end(&mut buf)?;
    if buf.is_empty() {
        return Ok(Vec::new());
    }
    let doc: Value = serde_json::from_slice(&buf)
        .with_context(|| format!("parse gemini cli session {}", path.display()))?;
    let Some(messages) = doc.get("messages").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for (idx, msg) in messages.iter().enumerate() {
        let Some(role_raw) = gemini_cli_msg_role(msg) else {
            continue;
        };
        let role = if role_raw.eq_ignore_ascii_case("user") {
            HistoryRole::User
        } else if role_raw.eq_ignore_ascii_case("gemini")
            || role_raw.eq_ignore_ascii_case("model")
            || role_raw.eq_ignore_ascii_case("assistant")
        {
            HistoryRole::Assistant
        } else {
            continue;
        };
        let Some(text) = extract_gemini_cli_msg_text(msg) else {
            continue;
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let ts = msg
            .get("timestamp")
            .and_then(parse_json_timestamp_ms)
            .unwrap_or_else(now_ms);
        let id = msg
            .get("id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| Some(format!("gemini-msg-{idx}")));
        out.push(DiscoveredHistoryMessage {
            id,
            role,
            text: trimmed.to_owned(),
            timestamp_ms: ts,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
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
        let valid_lines = [
            r#"{"step_index":1,"type":"USER_INPUT","source":"USER_EXPLICIT","created_at":"2026-05-03T07:59:00Z","content":"prefix <USER_REQUEST>Build discovery</USER_REQUEST> suffix"}"#,
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","source":"MODEL","created_at":"2026-05-03T08:00:00Z","content":"All 8 engines implemented."}"#,
        ]
        .join("\n");
        fs::write(&transcript, valid_lines).unwrap();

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
        // Sentinel `0001-01-01` phantom with pre-populated title and 0 steps must NOT float to top!
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('f660c9cb-sentinel', 'Prefilled Ghost Title', '', 0, '0001-01-01 00:00:00+00:00', '[\"file:///tmp/ws\"]', '', 0, '')",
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

    #[test]
    fn antigravity_running_sessions_detect_direct_and_child_cascade_runs() {
        let root = test_temp_dir("agy-running");
        let db_path = root.join("conversation_summaries.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                preview TEXT,
                step_count INTEGER,
                last_modified_time TEXT,
                workspace_uris TEXT,
                status TEXT,
                parent_conversation_id TEXT,
                not_fully_idle INTEGER,
                killed INTEGER,
                last_user_input_time TEXT
            );",
        )
        .unwrap();

        // 1. Direct top-level running with space-separated microsecond offset
        conn.execute(
            r#"INSERT INTO conversation_summaries VALUES ('top-direct', 'Direct Run', '', 5, '2026-12-03 00:35:00.123456+00:00', '["file:///tmp/ws"]', 'CASCADE_RUN_STATUS_RUNNING', '', 1, 0, '')"#,
            [],
        )
        .unwrap();
        // 2. Top-level IDLE with not_fully_idle=1 and active child subagent
        conn.execute(
            r#"INSERT INTO conversation_summaries VALUES ('top-subagent', 'Parent Swarm', '', 12, '2026-12-03 00:22:00.000000+00:00', '["file:///tmp/ws"]', 'CASCADE_RUN_STATUS_IDLE', '', 1, 0, '')"#,
            [],
        )
        .unwrap();
        conn.execute(
            r#"INSERT INTO conversation_summaries VALUES ('child-sub-1', 'Worker 1', '', 3, '2026-12-03 00:35:05.500000+00:00', '[]', 'CASCADE_RUN_STATUS_RUNNING', 'top-subagent', 1, 0, '')"#,
            [],
        )
        .unwrap();
        // 3. Stale pre-daemon-start crashed row -> must be ignored
        conn.execute(
            r#"INSERT INTO conversation_summaries VALUES ('stale-crash', 'Old Crash', '', 2, '2026-12-01 00:00:00+00:00', '["file:///tmp/ws"]', 'CASCADE_RUN_STATUS_RUNNING', '', 1, 0, '')"#,
            [],
        )
        .unwrap();
        // 4. Sentinel 0001-01-01 row -> must be ignored
        conn.execute(
            r#"INSERT INTO conversation_summaries VALUES ('zero-ts', 'Zero TS', '', 2, '0001-01-01 00:00:00+00:00', '["file:///tmp/ws"]', 'CASCADE_RUN_STATUS_RUNNING', '', 1, 0, '')"#,
            [],
        )
        .unwrap();
        drop(conn);

        let daemon_start_ms =
            super::super::util::parse_timestamp_str_ms("2026-12-03T00:10:00Z").unwrap();
        let active = running_antigravity_sessions_in(std::slice::from_ref(&root), daemon_start_ms);
        assert_eq!(active.len(), 2);
        assert_eq!(active[0].external_session_id, "top-subagent");
        assert_eq!(active[1].external_session_id, "top-direct");

        // 5. Top-level IDLE with not_fully_idle=1 and fresh .system_generated/steps write -> running
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            r#"INSERT INTO conversation_summaries VALUES ('top-steps-live', 'Live Steps Run', '', 8, '2026-12-03 00:20:00.000000+00:00', '["file:///tmp/ws"]', 'CASCADE_RUN_STATUS_IDLE', '', 1, 0, '')"#,
            [],
        )
        .unwrap();
        drop(conn);
        let step_dir = root
            .join("brain")
            .join("top-steps-live")
            .join(".system_generated")
            .join("steps")
            .join("12");
        fs::create_dir_all(&step_dir).unwrap();
        fs::write(step_dir.join("output.txt"), "streaming tool output").unwrap();

        let active_with_steps =
            running_antigravity_sessions_in(std::slice::from_ref(&root), daemon_start_ms);
        assert!(
            active_with_steps
                .iter()
                .any(|s| s.external_session_id == "top-steps-live")
        );

        // 6. Cross-day resumed session: stale `last_modified_time` before daemon start, but fresh
        //    `last_user_input_time` after daemon start -> `.max(...)` ensures first-step detection!
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            r#"INSERT INTO conversation_summaries VALUES ('resumed-cross-day', 'Resumed Old Chat', '', 10, '2026-12-01 00:00:00+00:00', '["file:///tmp/ws"]', 'CASCADE_RUN_STATUS_RUNNING', '', 1, 0, '2026-12-03 00:40:00+00:00')"#,
            [],
        )
        .unwrap();
        drop(conn);
        let active_resumed =
            running_antigravity_sessions_in(std::slice::from_ref(&root), daemon_start_ms);
        assert!(
            active_resumed
                .iter()
                .any(|s| s.external_session_id == "resumed-cross-day")
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn antigravity_three_layer_long_thinking_multihop_wal_steps_and_settled_idle_gate() {
        let root = test_temp_dir("agy-3layer");
        let convs_dir = root.join("conversations");
        fs::create_dir_all(&convs_dir).unwrap();

        let now = now_ms();
        let ts_90s_ago = now - 90_000;
        let ts_60s_ago = now - 60_000;
        let ts_10s_ago = now - 10_000;

        let db_path = root.join("conversation_summaries.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                preview TEXT,
                step_count INTEGER,
                last_modified_time INTEGER,
                workspace_uris TEXT,
                status TEXT,
                parent_conversation_id TEXT,
                not_fully_idle INTEGER,
                killed INTEGER,
                last_user_input_time INTEGER
            );
            CREATE TABLE conversation_parents (
                conversation_id TEXT PRIMARY KEY,
                parent_id TEXT NOT NULL
            ) WITHOUT ROWID;",
        )
        .unwrap();

        // Case 1: 90s deep thinking (`not_fully_idle = 'true'` string literal!, `CASCADE_RUN_STATUS_IDLE`, zero brain files)
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('think-90s', 'Deep Thinking Turn', '', 6, ?1, '[\"file:///tmp/ws\"]', 'CASCADE_RUN_STATUS_IDLE', '', 'true', 0, ?1)",
            [ts_90s_ago],
        )
        .unwrap();

        // Case 1b: `CASCADE_RUN_STATUS_BUSY` and `CASCADE_RUN_STATUS_CANCELING` active statuses
        assert!(is_antigravity_active_status("CASCADE_RUN_STATUS_BUSY"));
        assert!(is_antigravity_active_status("CASCADE_RUN_STATUS_CANCELING"));
        assert!(!is_antigravity_active_status("CASCADE_RUN_STATUS_CANCELED"));
        assert!(!is_antigravity_active_status("CASCADE_RUN_STATUS_CANCELLED"));

        // Case 2: Multi-hop grandchild subagent (`nesting_depth = 2`) via `conversation_parents` + `CASCADE_RUN_STATUS_PENDING`
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('root-multihop', 'Swarm Root', '', 15, ?1, '[\"file:///tmp/ws\"]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, ?1)",
            [ts_90s_ago],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('mid-child', 'Mid Agent', '', 4, ?1, '[]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, ?1)",
            [ts_60s_ago],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('leaf-grandchild', 'Leaf Worker', '', 2, ?1, '[]', 'CASCADE_RUN_STATUS_PENDING', '', 1, 0, ?1)",
            [ts_10s_ago],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_parents VALUES ('mid-child', 'root-multihop')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_parents VALUES ('leaf-grandchild', 'mid-child')",
            [],
        )
        .unwrap();

        // Case 3: WAL ahead of summary (`status = CASCADE_RUN_STATUS_IDLE`, `not_fully_idle = 0`, summary at `now - 60s`, fresh `.db-wal` at `now`)
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('wal-ahead', 'Zero Latency WAL', '', 9, ?1, '[\"file:///tmp/ws\"]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, ?1)",
            [ts_60s_ago],
        )
        .unwrap();
        fs::write(convs_dir.join("wal-ahead.db-wal"), b"unflushed-wal-frames").unwrap();

        // Case 4: Single-conversation `conversations/<id>.db` `steps` table with `status = 2` (RUNNING)
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('steps-in-flight', 'Steps DB Active', '', 11, ?1, '[\"file:///tmp/ws\"]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, ?1)",
            [ts_60s_ago],
        )
        .unwrap();
        {
            let cdb = Connection::open(convs_dir.join("steps-in-flight.db")).unwrap();
            cdb.execute_batch(
                "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);",
            )
            .unwrap();
            cdb.execute("INSERT INTO steps VALUES (10, 15, 3)", [])
                .unwrap();
            cdb.execute("INSERT INTO steps VALUES (11, 132, 2)", [])
                .unwrap();
        }

        // Case 5: Just-finished turn with non-empty `.db-wal`, `CASCADE_RUN_STATUS_IDLE`, `not_fully_idle = 0`,
        // `summary_last_modified >= wal_mtime`, and latest step `status = 3` (DONE) -> MUST BE IDLE!
        {
            let cdb = Connection::open(convs_dir.join("settled-nonempty-wal.db")).unwrap();
            cdb.execute_batch(
                "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);",
            )
            .unwrap();
            cdb.execute("INSERT INTO steps VALUES (42, 15, 3)", [])
                .unwrap();
        }
        let settled_wal_path = convs_dir.join("settled-nonempty-wal.db-wal");
        fs::write(&settled_wal_path, vec![1u8; 4096]).unwrap();
        let settled_wal_mtime = file_timestamps_ms(&fs::metadata(&settled_wal_path).unwrap()).1;
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('settled-nonempty-wal', 'Finished Turn', '', 42, ?1, '[\"file:///tmp/ws\"]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, ?1)",
            [settled_wal_mtime],
        )
        .unwrap();
        drop(conn);

        // Simulate a mid-session `language_server` restart (`min_started_at_ms = now - 2_000`)!
        let restarted_daemon_ms = now - 2_000;
        let active =
            running_antigravity_sessions_in(std::slice::from_ref(&root), restarted_daemon_ms);
        let active_ids: HashSet<String> = active
            .iter()
            .map(|s| s.external_session_id.clone())
            .collect();

        assert!(
            active_ids.contains("think-90s"),
            "90s deep thinking with not_fully_idle=1 must stay running even across daemon restart"
        );
        assert!(
            active_ids.contains("root-multihop"),
            "multi-hop grandchild subagent via conversation_parents must mark root running"
        );
        assert!(
            active_ids.contains("wal-ahead"),
            "WAL write > summary + 1500ms must immediately mark conversation running"
        );
        assert!(
            active_ids.contains("steps-in-flight"),
            "conversations/<id>.db latest step status IN (1,2) must mark conversation running"
        );
        assert!(
            !active_ids.contains("settled-nonempty-wal"),
            "finished turn with non-empty WAL <= summary + 1500ms and step status=3 must be idle"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn gemini_cli_tmp_sessions_discovery_history_and_open_turn_detection() {
        let root = test_temp_dir("gemini-cli");
        let ws = "/tmp/gemini-proj";
        let proj_hash = sha256_hex(ws.as_bytes());
        let chats_dir = root.join("tmp").join(&proj_hash).join("chats");
        fs::create_dir_all(&chats_dir).unwrap();
        fs::write(root.join("tmp").join(&proj_hash).join(".project_root"), ws).unwrap();

        let running_chat = chats_dir.join("session-2026-12-03-run.json");
        fs::write(
            &running_chat,
            r#"{
                "sessionId": "gem-run-001",
                "startTime": "2026-12-03T10:00:00Z",
                "lastUpdated": "2026-12-03T10:02:00Z",
                "messages": [
                    {"id": "m1", "type": "user", "timestamp": "2026-12-03T10:00:00Z", "content": "Audit live detection"},
                    {"id": "m2", "type": "gemini", "timestamp": "2026-12-03T10:02:00Z", "content": "Checking files...", "toolCalls": [{"id": "tc1", "name": "read_file", "status": "executing"}]}
                ]
            }"#,
        )
        .unwrap();

        let idle_chat = chats_dir.join("session-2026-12-03-idle.json");
        fs::write(
            &idle_chat,
            r#"{
                "sessionId": "gem-idle-002",
                "startTime": "2026-12-03T09:00:00Z",
                "lastUpdated": "2026-12-03T09:05:00Z",
                "messages": [
                    {"id": "m1", "type": "user", "timestamp": "2026-12-03T09:00:00Z", "content": "Hello Gemini"},
                    {"id": "m2", "type": "gemini", "timestamp": "2026-12-03T09:05:00Z", "content": "All set!"}
                ]
            }"#,
        )
        .unwrap();

        let found = discover_antigravity_sessions_in(std::slice::from_ref(&root), Some(ws));
        assert_eq!(found.len(), 2);

        let open_turns = discover_gemini_cli_open_turn_sessions(std::slice::from_ref(&root));
        assert_eq!(open_turns.len(), 1);
        assert_eq!(open_turns[0].external_session_id, "gem-run-001");
        assert_eq!(open_turns[0].title, "Audit live detection");

        let hist = load_antigravity_history(&running_chat).unwrap();
        assert_eq!(hist.len(), 2);
        assert_eq!(hist[0].role, HistoryRole::User);
        assert_eq!(hist[1].role, HistoryRole::Assistant);

        let _ = fs::remove_dir_all(&root);
    }

    fn pb_push_varint(out: &mut Vec<u8>, mut val: u64) {
        loop {
            let mut b = (val & 0x7f) as u8;
            val >>= 7;
            if val != 0 {
                b |= 0x80;
            }
            out.push(b);
            if val == 0 {
                break;
            }
        }
    }

    fn pb_field_varint(field_no: u32, val: u64) -> Vec<u8> {
        let mut out = Vec::new();
        pb_push_varint(&mut out, u64::from(field_no << 3));
        pb_push_varint(&mut out, val);
        out
    }

    fn pb_field_bytes(field_no: u32, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        pb_push_varint(&mut out, u64::from((field_no << 3) | 2));
        pb_push_varint(&mut out, payload.len() as u64);
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn t15_conv_db_protobuf_steps_parallel_status4_shm_immunity_and_nonempty_cache_guard() {
        let root = test_temp_dir("agy-t15-convdb");
        let convs_dir = root.join("conversations");
        fs::create_dir_all(&convs_dir).unwrap();

        let cid = "6c5963a0-d442-4558-ac38-0679cf97f1fa";
        let conv_db = convs_dir.join(format!("{cid}.db"));
        {
            let conn = Connection::open(&conv_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE steps (
                    idx INTEGER PRIMARY KEY,
                    step_type INTEGER,
                    status INTEGER,
                    step_format INTEGER,
                    metadata BLOB,
                    render_info BLOB,
                    step_payload BLOB
                );",
            )
            .unwrap();

            // StepMetadata with Timestamp (1_733_200_010s, 500_000_000ns -> 1_733_200_010_500ms)
            let mut ts_msg = Vec::new();
            ts_msg.extend(pb_field_varint(1, 1_733_200_010));
            ts_msg.extend(pb_field_varint(2, 500_000_000));
            let meta_msg = pb_field_bytes(1, &ts_msg);

            // Step 0: USER_INPUT (`step_type = 14`, field `19` -> repeated `3` -> `1` text chunks)
            let item_a = pb_field_bytes(1, b"prefix <USER_REQUEST>Inspect ");
            let item_b = pb_field_bytes(1, b"live WAL handles</USER_REQUEST>");
            let mut user_msg = Vec::new();
            user_msg.extend(pb_field_bytes(3, &item_a));
            user_msg.extend(pb_field_bytes(3, &item_b));
            let mut step0 = Vec::new();
            step0.extend(pb_field_varint(1, 14));
            step0.extend(pb_field_varint(4, 3));
            step0.extend(pb_field_bytes(5, &meta_msg));
            step0.extend(pb_field_bytes(19, &user_msg));
            conn.execute(
                "INSERT INTO steps VALUES (0, 14, 3, 0, NULL, NULL, ?1)",
                [step0.as_slice()],
            )
            .unwrap();

            // Step 1: AGENCY_TOOL_CALL (`step_type = 132`, field `140` with KV + RenderInfo)
            let mut kv = Vec::new();
            kv.extend(pb_field_bytes(1, b"Path"));
            kv.extend(pb_field_bytes(2, b"/repo/live_activity.rs"));
            let mut ri = Vec::new();
            ri.extend(pb_field_bytes(5, b"Editing"));
            ri.extend(pb_field_bytes(6, b"edit"));
            let res_msg = pb_field_bytes(3, &ri);
            let mut agency = Vec::new();
            agency.extend(pb_field_bytes(1, &kv));
            agency.extend(pb_field_bytes(2, &res_msg));
            let mut step1 = Vec::new();
            step1.extend(pb_field_varint(1, 132));
            step1.extend(pb_field_varint(4, 2)); // RUNNING in parallel with step 2!
            step1.extend(pb_field_bytes(5, &meta_msg));
            step1.extend(pb_field_bytes(140, &agency));
            conn.execute(
                "INSERT INTO steps VALUES (1, 132, 2, 0, NULL, NULL, ?1)",
                [step1.as_slice()],
            )
            .unwrap();

            // Step 2: Fast sibling tool step already DONE (`status = 3`) while Step 1 is still `status = 2`!
            let mut kv2 = Vec::new();
            kv2.extend(pb_field_bytes(1, b"toolSummary"));
            kv2.extend(pb_field_bytes(2, b"Read symbol table"));
            let mut ri2 = Vec::new();
            ri2.extend(pb_field_bytes(5, b"Ran"));
            let mut agency2 = Vec::new();
            agency2.extend(pb_field_bytes(1, &kv2));
            agency2.extend(pb_field_bytes(2, &pb_field_bytes(3, &ri2)));
            let mut step2 = Vec::new();
            step2.extend(pb_field_varint(1, 132));
            step2.extend(pb_field_varint(4, 3));
            step2.extend(pb_field_bytes(5, &meta_msg));
            step2.extend(pb_field_bytes(140, &agency2));
            conn.execute(
                "INSERT INTO steps VALUES (2, 132, 3, 0, NULL, NULL, ?1)",
                [step2.as_slice()],
            )
            .unwrap();

            // Step 3: PLANNER_RESPONSE (`step_type = 15`, field `20` with opaque ID `15` + response `8`, `status = 4` GENERATING)
            let mut planner = Vec::new();
            planner.extend(pb_field_bytes(6, b"VToQa8fOD6GA2roPx-jPkAQ"));
            planner.extend(pb_field_bytes(8, b"All high-FD handles verified."));
            planner.extend(pb_field_bytes(15, b"VToQa8fOD6GA2roPx-jPkAQ"));
            let mut step3 = Vec::new();
            step3.extend(pb_field_varint(1, 15));
            step3.extend(pb_field_varint(4, 4));
            step3.extend(pb_field_bytes(5, &meta_msg));
            step3.extend(pb_field_bytes(20, &planner));
            conn.execute(
                "INSERT INTO steps VALUES (3, 15, 4, 0, NULL, NULL, ?1)",
                [step3.as_slice()],
            )
            .unwrap();
        }

        // Non-existent `transcript.jsonl` path MUST fall back to `conversations/<cid>.db`!
        let missing_transcript = root
            .join("brain")
            .join(cid)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let msgs = load_antigravity_history(&missing_transcript)
            .expect("missing transcript.jsonl must fall back to conversations/<cid>.db steps");
        assert_eq!(msgs.len(), 4);
        assert_eq!(msgs[0].role, HistoryRole::User);
        assert_eq!(msgs[0].text, "Inspect live WAL handles");
        assert_eq!(msgs[0].timestamp_ms, 1_733_200_010_500);
        assert_eq!(msgs[1].role, HistoryRole::Assistant);
        assert_eq!(msgs[1].text, "[Tool: Editing] /repo/live_activity.rs");
        assert_eq!(msgs[2].text, "[Tool: Ran] Read symbol table");
        assert_eq!(msgs[3].role, HistoryRole::Assistant);
        assert_eq!(msgs[3].text, "All high-FD handles verified.");

        // `status = 4` on step 3 marks session running; even if step 3 is deleted, parallel step 1 (`status = 2`)
        // behind finished sibling step 2 (`status = 3`) is STILL detected as running!
        let now = now_ms();
        let active_s4 = running_antigravity_sessions_in(std::slice::from_ref(&root), now - 30_000);
        assert!(active_s4.iter().any(|s| s.external_session_id == cid));
        {
            let conn = Connection::open(&conv_db).unwrap();
            conn.execute("DELETE FROM steps WHERE idx = 3", []).unwrap();
        }
        assert_eq!(query_latest_conv_step_status(&conv_db), Some(2));

        // Settled conversation + fresh `.db-shm` touch MUST NOT self-trigger as running!
        let summary_db = root.join("conversation_summaries.db");
        {
            let cdb = Connection::open(&conv_db).unwrap();
            cdb.execute("UPDATE steps SET status = 3", []).unwrap();
            let sconn = Connection::open(&summary_db).unwrap();
            sconn
                .execute_batch(
                    "CREATE TABLE conversation_summaries (
                        conversation_id TEXT PRIMARY KEY,
                        title TEXT,
                        preview TEXT,
                        step_count INTEGER,
                        last_modified_time INTEGER,
                        workspace_uris TEXT,
                        status TEXT,
                        parent_conversation_id TEXT,
                        not_fully_idle INTEGER,
                        killed INTEGER,
                        last_user_input_time INTEGER
                    );
                    CREATE TABLE conversations_fts (
                        conversation_id TEXT,
                        chunk_index INTEGER,
                        last_modified_time INTEGER,
                        user_body TEXT,
                        agent_body TEXT
                    );",
                )
                .unwrap();
            sconn
                .execute(
                    "INSERT INTO conversation_summaries VALUES (?1, 'Settled Session', 'prev', 3, ?2, '[\"file:///tmp/ws\"]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, ?2)",
                    rusqlite::params![cid, now],
                )
                .unwrap();
            // 19-digit Unix nanoseconds on `chunk_index = -1` header row + `0` on `chunk_index = 0`!
            sconn
                .execute(
                    "INSERT INTO conversations_fts VALUES ('fts-nano-id', -1, 1733200050123456000, '', '')",
                    [],
                )
                .unwrap();
            sconn
                .execute(
                    "INSERT INTO conversations_fts VALUES ('fts-nano-id', 0, 0, 'Nano user prompt', 'Nano agent reply')",
                    [],
                )
                .unwrap();
            sconn
                .execute(
                    "INSERT INTO conversation_summaries VALUES ('fts-nano-id', 'Nano FTS', '', 2, 1733200050123456000, '[\"file:///tmp/ws\"]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, 0)",
                    [],
                )
                .unwrap();
        }
        // Touch a fresh `.db-shm` file AFTER summary settle — must NEVER count as WAL write evidence!
        fs::write(convs_dir.join(format!("{cid}.db-shm")), vec![7u8; 32768]).unwrap();
        let after_shm = running_antigravity_sessions_in(std::slice::from_ref(&root), now - 30_000);
        assert!(
            !after_shm.iter().any(|s| s.external_session_id == cid),
            ".db-shm mtime must never trigger false-positive active detection"
        );

        let fts_hist = load_antigravity_history_with_fallback("fts-nano-id", Some(&missing_transcript))
            .unwrap();
        assert_eq!(fts_hist.len(), 2);
        assert_eq!(fts_hist[0].timestamp_ms, 1_733_200_050_123);
        assert_eq!(fts_hist[1].timestamp_ms, 1_733_200_050_123);

        // Populate discovery cache with valid sessions, then corrupt `conversation_summaries.db` (>= 4096 bytes)
        // and verify existing cached sessions are preserved rather than overwritten with empty Vec!
        let cached_before = discover_antigravity_sessions_in(std::slice::from_ref(&root), None);
        assert_eq!(cached_before.len(), 2);
        fs::write(&summary_db, vec![0xAAu8; 8192]).unwrap();
        let after_open_err = discover_antigravity_sessions_in(std::slice::from_ref(&root), None);
        assert_eq!(
            after_open_err.len(),
            2,
            "transient open/step failure on >=4096B DB must preserve cached sessions"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
