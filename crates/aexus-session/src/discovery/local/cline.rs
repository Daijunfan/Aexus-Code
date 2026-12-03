use std::fs::{self, File};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use aexus_contract::EngineKind;
use anyhow::{Context, Result};
use serde_json::Value;

use super::{
    DiscoveredHistoryMessage, DiscoveredSession, FileStamp, HEAD_SCAN_MAX_BYTES, HistoryRole,
    MAX_CLINE_DIRS, MAX_TITLE_CHARS, cwd_matches_filter, default_home_cwd,
    extract_text_from_content_value, file_timestamps_ms, first_line_truncated, make_file_stamp,
    now_ms, parse_json_timestamp_ms, resolve_cached_file_sessions, short_id, strip_tag_block,
    unwrap_tag,
};

pub(crate) fn native_session_for_process_group(group_id: u32, started_at: SystemTime) -> Option<String> {
    let home = std::env::var_os("CLINE_DIR").map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".cline")))?;
    for entry in fs::read_dir(home.join("data/sessions")).ok()?.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str() else { continue };
        let metadata = entry.path().join(format!("{id}.json"));
        if !fs::metadata(&metadata).and_then(|m| m.modified()).is_ok_and(|time| time >= started_at) {
            continue;
        }
        if let Ok(raw) = fs::read(&metadata)
            && let Ok(record) = serde_json::from_slice::<Value>(&raw)
            && record.get("pid").and_then(Value::as_u64)
                .and_then(|pid| i32::try_from(pid).ok())
                .is_some_and(|pid| belongs_to_process_group(pid, group_id))
        {
            return Some(id.to_owned());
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

pub fn discover_cline_sessions_in(
    cline_data_dir: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let mut candidate_dirs: Vec<(PathBuf, String, i64, i64, FileStamp)> = Vec::new();
    for sub in ["sessions", "tasks"] {
        let dir = cline_data_dir.join(sub);
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() {
                continue;
            }
            let path = entry.path();
            let Some(ext_id) = path
                .file_name()
                .and_then(|s| s.to_str())
                .map(ToOwned::to_owned)
            else {
                continue;
            };
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let (btime, mtime) = file_timestamps_ms(&meta);
            candidate_dirs.push((path, ext_id, btime, mtime, make_file_stamp(&meta)));
        }
    }
    candidate_dirs.sort_by_key(|c| std::cmp::Reverse(c.3));
    if project_cwd.is_none() {
        candidate_dirs.truncate(MAX_CLINE_DIRS);
    }

    let mut batch_items = Vec::with_capacity(candidate_dirs.len());
    for (path, ext_id, btime, mut mtime, dir_stamp) in candidate_dirs {
        let mut msg_path: Option<PathBuf> = None;
        let mut combined_stamp = dir_stamp;
        for candidate in [
            path.join(format!("{ext_id}.messages.json")),
            path.join("api_conversation_history.json"),
            path.join("ui_messages.json"),
        ] {
            if let Ok(m) = fs::metadata(&candidate)
                && m.is_file()
            {
                let (_, msg_mtime) = file_timestamps_ms(&m);
                mtime = mtime.max(msg_mtime);
                let ms = make_file_stamp(&m);
                combined_stamp.mtime_ns = combined_stamp.mtime_ns.max(ms.mtime_ns);
                combined_stamp.len = ms.len;
                msg_path = Some(candidate);
                break;
            }
        }
        let session_meta_name = format!("{ext_id}.json");
        for meta_name in [session_meta_name.as_str(), "metadata.json", "task_metadata.json"] {
            if let Ok(mm) = fs::metadata(path.join(meta_name)) {
                let ms = make_file_stamp(&mm);
                combined_stamp.mtime_ns = combined_stamp.mtime_ns.max(ms.mtime_ns);
                combined_stamp.len = combined_stamp.len.wrapping_add(ms.len);
                break;
            }
        }
        batch_items.push((path, combined_stamp, (ext_id, btime, mtime, msg_path)));
    }

    let mut out: Vec<DiscoveredSession> =
        resolve_cached_file_sessions(batch_items, |path, _stamp, (ext_id, btime, mtime, msg_path)| {
            parse_cline_session_dir(path, &ext_id, btime, mtime, msg_path)
        })
        .into_iter()
        .filter(|s| cwd_matches_filter(&s.cwd, project_cwd))
        .collect();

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
) -> Option<DiscoveredSession> {
    let meta_val = [
        path.join(format!("{ext_id}.json")),
        path.join("metadata.json"),
        path.join("task_metadata.json"),
    ]
    .into_iter()
    .find(|p| p.is_file())
    .and_then(|p| fs::read_to_string(p).ok())
    .and_then(|s| serde_json::from_str::<Value>(&s).ok());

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
                .and_then(Value::as_str)
        })
        .filter(|s| !s.trim().is_empty())
        .map(ToOwned::to_owned);

    let mut title = meta_val
        .as_ref()
        .and_then(|v| {
            v.get("title")
                .or_else(|| v.pointer("/metadata/title"))
                .and_then(Value::as_str)
                .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
                .or_else(|| {
                    v.get("prompt")
                        .and_then(Value::as_str)
                        .map(|p| first_line_truncated(&unwrap_cline_user_input(p), MAX_TITLE_CHARS))
                })
        })
        .filter(|s| !s.is_empty());

    if (title.is_none() || cwd_opt.is_none())
        && let Some(ref mp) = msg_path
        && let Ok(meta) = fs::metadata(mp)
    {
        if let Ok(file) = File::open(mp) {
            let mut raw_buf = Vec::new();
            if file.take(HEAD_SCAN_MAX_BYTES).read_to_end(&mut raw_buf).is_ok() {
                let head = String::from_utf8_lossy(&raw_buf);
                if cwd_opt.is_none()
                    && let Some(found_cwd) = extract_cline_env_cwd(&head)
                {
                    cwd_opt = Some(found_cwd);
                }
                if title.is_none()
                    && let Some(raw_req) = unwrap_tag(&head, "user_input")
                        .or_else(|| unwrap_tag(&head, "task"))
                {
                    let cleaned = strip_tag_block(raw_req, "environment_details");
                    let candidate = first_line_truncated(cleaned.trim(), MAX_TITLE_CHARS);
                    if !candidate.is_empty() {
                        title = Some(candidate);
                    }
                }
            }
        }
        if title.is_none()
            && meta.len() <= 128 * 1024
            && let Ok(msgs) = load_cline_history(mp)
            && let Some(first_user) = msgs.into_iter().find(|m| m.role == HistoryRole::User)
        {
            let candidate = first_line_truncated(&first_user.text, MAX_TITLE_CHARS);
            if !candidate.is_empty() {
                title = Some(candidate);
            }
        }
    }
    let cwd = cwd_opt.unwrap_or_else(default_home_cwd);

    let created = meta_val
        .as_ref()
        .and_then(|v| {
            v.get("startedAt")
                .or_else(|| v.get("started_at"))
                .and_then(parse_json_timestamp_ms)
        })
        .unwrap_or(btime);
    let updated = meta_val
        .as_ref()
        .and_then(|v| {
            v.get("updatedAt")
                .or_else(|| v.get("updated_at"))
                .or_else(|| v.get("endedAt"))
                .or_else(|| v.get("ended_at"))
                .and_then(parse_json_timestamp_ms)
        })
        .unwrap_or(mtime)
        .max(mtime);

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
    let raw = fs::read_to_string(path)
        .with_context(|| format!("read cline messages {}", path.display()))?;
    let val: Value = serde_json::from_str(&raw)?;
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
            .and_then(parse_json_timestamp_ms)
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

fn extract_cline_env_cwd(text: &str) -> Option<String> {
    const MARKER: &str = "Current Working Directory (";
    let start = text.find(MARKER)? + MARKER.len();
    let rest = &text[start..];
    let end = rest.find([')', '\n', '\r'])?;
    let raw = rest[..end].trim().replace("\\/", "/").replace("\\\\", "\\");
    if raw.is_empty() { None } else { Some(raw) }
}

fn unwrap_cline_user_input(raw: &str) -> String {
    let base = unwrap_tag(raw, "user_input")
        .or_else(|| unwrap_tag(raw, "task"))
        .unwrap_or(raw);
    strip_tag_block(base, "environment_details")
        .trim()
        .to_owned()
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

        let hist = load_cline_history(&ui_path).unwrap();
        assert_eq!(hist.len(), 2);
        assert_eq!(hist[0].role, HistoryRole::User);
        assert_eq!(hist[0].text, "Audit WebView RPC");
        assert_eq!(hist[1].role, HistoryRole::Assistant);
        assert_eq!(hist[1].text, "Completed WebView RPC audit.");

        let _ = fs::remove_dir_all(&root);
    }
}
