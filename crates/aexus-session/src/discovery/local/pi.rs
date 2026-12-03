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
    collect_jsonl_dir_cached, cwd_matches_filter, default_home_cwd, discovery_cache,
    extract_text_from_content_value, first_line_truncated, now_ms, parse_json_timestamp_ms,
    refresh_top_file_stamps, short_id,
};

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
    let Some(home) = dirs::home_dir() else {
        return trimmed.to_owned();
    };
    let sessions_dir = super::pi_sessions_dir(&home);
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

pub fn discover_pi_sessions_in(
    sessions_dir: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    if !sessions_dir.is_dir() {
        return Vec::new();
    }

    let candidate_dirs: Vec<PathBuf> = if let Some(cwd) = project_cwd {
        let mut slugs = HashSet::new();
        slugs.insert(encode_pi_project_slug(cwd));
        if let Ok(real) = fs::canonicalize(cwd) {
            slugs.insert(encode_pi_project_slug(&real.to_string_lossy()));
        }
        slugs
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

    let force_stat_scoped = project_cwd.is_some();
    let mut files: Vec<(PathBuf, i64, i64, FileStamp)> = Vec::new();
    for dir in candidate_dirs {
        files.extend(collect_jsonl_dir_cached(&dir, None, force_stat_scoped));
    }

    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    refresh_top_file_stamps(&mut files, 16);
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
            && cwd_matches_filter(&s.cwd, project_cwd)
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
        let reader = BufReader::new((&file).take(HEAD_SCAN_MAX_BYTES));
        for (idx, line_res) in reader.lines().enumerate() {
            let Ok(line) = line_res else {
                break;
            };
            let has_info_marker = line.contains("\"session_info\"");
            let have_core = id.is_some() && cwd.is_some() && first_user_text.is_some();
            if (idx >= MAX_METADATA_LINES || have_core) && !has_info_marker {
                if file_len > HEAD_SCAN_MAX_BYTES && have_core {
                    break;
                }
                continue;
            }
            let Ok(entry) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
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
            .map(ToOwned::to_owned)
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

pub fn load_pi_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file =
        File::open(path).with_context(|| format!("open pi transcript {}", path.display()))?;
    let mut reader = BufReader::new(file);

    struct PiEntry {
        id: String,
        parent_id: Option<String>,
        role: Option<HistoryRole>,
        text: Option<String>,
        timestamp_ms: i64,
    }

    let mut entries_by_id: HashMap<String, PiEntry> = HashMap::new();
    let mut last_message_id: Option<String> = None;
    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let Ok(val) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(id) = val.get("id").and_then(Value::as_str).map(ToOwned::to_owned) else {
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

    let mut chain = Vec::new();
    let mut visited = HashSet::new();
    let mut cursor = last_message_id;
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
            r#"{"id":"m2-abandoned","parentId":"m1","type":"message","timestamp":"2026-05-04T09:01:10Z","message":{"role":"assistant","content":"Old branch reply"}}"#,
            r#"{"id":"m2-active","parentId":"m1","type":"message","timestamp":"2026-05-04T09:02:00Z","message":{"role":"assistant","content":"Active branch reply"}}"#,
        ]
        .join("\n");
        fs::write(&jsonl, lines).unwrap();

        let found = discover_pi_sessions_in(&root, Some(cwd));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].engine, EngineKind::Pi);
        assert_eq!(found[0].title, "Pi Branch Test");

        let history = load_pi_history(&jsonl).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, HistoryRole::User);
        assert_eq!(history[0].text, "Hello Pi");
        assert_eq!(history[1].role, HistoryRole::Assistant);
        assert_eq!(history[1].text, "Active branch reply");

        let _ = fs::remove_dir_all(&root);
    }
}
