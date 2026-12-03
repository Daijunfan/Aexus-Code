use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Cursor, Read as _};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use aexus_contract::EngineKind;
use anyhow::{Context, Result, anyhow};
use serde_json::Value;

use super::{
    DiscoveredHistoryMessage, DiscoveredSession, HistoryRole, MAX_DSH_FILES, MAX_TITLE_CHARS,
    collect_ext_dir_cached, cwd_matches_filter, default_home_cwd, extract_text_from_content_value,
    first_line_truncated, now_ms, parse_json_timestamp_ms, refresh_top_file_stamps,
    resolve_cached_file_sessions, short_id,
};

const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];

pub(crate) fn has_zstd_magic(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && bytes[..4] == ZSTD_MAGIC
}

fn is_zstd_transcript_file(path: &Path) -> bool {
    if path
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|n| n.ends_with(".zstd") || n.ends_with(".zst"))
    {
        return true;
    }
    if let Ok(mut f) = File::open(path) {
        let mut hdr = [0u8; 4];
        if f.read_exact(&mut hdr).is_ok() {
            return hdr == ZSTD_MAGIC;
        }
    }
    false
}

fn decompress_zstd_file(path: &Path) -> Result<Vec<u8>> {
    let zstd_bin = crate::discovery::resolve_binary("zstd")
        .ok_or_else(|| anyhow!("`zstd` binary not found in augmented PATH to read {}", path.display()))?;
    let output = Command::new(zstd_bin)
        .args(["-dc", "--"])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .with_context(|| format!("run zstd -dc on {}", path.display()))?;
    if !output.status.success() && output.stdout.is_empty() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!(
            "zstd decompression failed for {}: {}",
            path.display(),
            err.trim()
        ));
    }
    Ok(output.stdout)
}

pub fn discover_dsh_sessions_in(
    dsh_home: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let cache_dir = dsh_home
        .join("storages")
        .join("session_projcache")
        .join("sessions");
    if !cache_dir.is_dir() {
        return Vec::new();
    }

    let mut files = collect_ext_dir_cached(&cache_dir, "json", None, false);
    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    refresh_top_file_stamps(&mut files, 16);
    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    if project_cwd.is_none() {
        files.truncate(MAX_DSH_FILES);
    }

    let mut dsh_jsonl_index: Option<HashMap<String, PathBuf>> = None;
    let items = files
        .into_iter()
        .map(|(path, btime, mtime, stamp)| (path, stamp, (btime, mtime)))
        .collect();
    let mut out: Vec<DiscoveredSession> =
        resolve_cached_file_sessions(items, |path, _stamp, (btime, mtime)| {
            let idx = dsh_jsonl_index.get_or_insert_with(|| build_dsh_jsonl_index(dsh_home));
            parse_dsh_session_file(path, btime, mtime, idx)
        })
        .into_iter()
        .filter(|s| cwd_matches_filter(&s.cwd, project_cwd))
        .collect();

    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out.truncate(MAX_DSH_FILES);
    out
}

fn parse_dsh_session_file(
    path: &Path,
    btime: i64,
    mtime: i64,
    jsonl_index: &HashMap<String, PathBuf>,
) -> Option<DiscoveredSession> {
    let raw = fs::read_to_string(path).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    // Real DSH projcache v7 wraps fields under `{"version": 7, "record": { "identity": ..., "rows": ... }}`.
    let root = val.get("record").unwrap_or(&val);

    // Skip subagents
    let origin = root
        .pointer("/identity/origin")
        .or_else(|| root.get("origin"))
        .and_then(Value::as_str);
    let parent_id = root
        .pointer("/identity/parentId")
        .or_else(|| root.get("parentId"))
        .or_else(|| root.pointer("/rows/subagent/val/parentId"))
        .and_then(Value::as_str);
    if origin == Some("subagent") || parent_id.is_some_and(|p| !p.trim().is_empty()) {
        return None;
    }

    let ext_id = root
        .pointer("/identity/id")
        .or_else(|| root.get("id"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .or_else(|| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .map(ToOwned::to_owned)
        })?;

    let cwd = root
        .pointer("/rows/workingDirectory/val")
        .or_else(|| root.pointer("/identity/cwd"))
        .or_else(|| root.get("cwd"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(default_home_cwd);

    let title = root
        .pointer("/rows/title/val")
        .or_else(|| root.pointer("/proj/title"))
        .or_else(|| root.get("title"))
        .and_then(Value::as_str)
        .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("DSH Session {}", short_id(&ext_id)));

    let created = root
        .pointer("/identity/createdAt")
        .and_then(parse_json_timestamp_ms)
        .unwrap_or(btime);
    let last_prompt = root
        .pointer("/rows/sessionListMetadata/val/lastPromptAt")
        .and_then(parse_json_timestamp_ms)
        .unwrap_or(0);
    let proj_updated = root
        .pointer("/proj/updatedAt")
        .or_else(|| root.get("updatedAt"))
        .and_then(parse_json_timestamp_ms)
        .unwrap_or(0);
    let updated = mtime.max(last_prompt).max(proj_updated);
    let source_path = jsonl_index.get(&ext_id).cloned();

    Some(DiscoveredSession {
        engine: EngineKind::Dsh,
        external_session_id: ext_id,
        title,
        cwd,
        created_at_ms: created,
        updated_at_ms: updated,
        source_path,
    })
}

fn build_dsh_jsonl_index(dsh_home: &Path) -> HashMap<String, PathBuf> {
    let mut map = HashMap::new();
    let sessions_root = dsh_home.join("sessions");
    let Ok(entries) = fs::read_dir(sessions_root) else {
        return map;
    };
    for ws in entries.flatten() {
        let Ok(sub_entries) = fs::read_dir(ws.path()) else {
            continue;
        };
        for sess_entry in sub_entries.flatten() {
            let sess_dir = sess_entry.path();
            if !sess_dir.is_dir() {
                continue;
            }
            let Some(sid) = sess_dir
                .file_name()
                .and_then(|s| s.to_str())
                .map(ToOwned::to_owned)
            else {
                continue;
            };
            if let Ok(files) = fs::read_dir(&sess_dir) {
                let mut best_zstd: Option<PathBuf> = None;
                let mut best_plain: Option<PathBuf> = None;
                for f in files.flatten() {
                    let p = f.path();
                    let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    if name.ends_with(".jsonl.zstd") || name.ends_with(".jsonl.zst") {
                        best_zstd = Some(p);
                    } else if name.ends_with(".jsonl") {
                        best_plain = Some(p);
                    }
                }
                if let Some(chosen) = best_zstd.or(best_plain) {
                    map.insert(sid, chosen);
                }
            }
        }
    }
    map
}

pub fn load_dsh_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    if is_zstd_transcript_file(path) {
        let decompressed = decompress_zstd_file(path)?;
        return parse_dsh_jsonl_reader(BufReader::new(Cursor::new(decompressed)));
    }
    let file = File::open(path).with_context(|| format!("open dsh log {}", path.display()))?;
    parse_dsh_jsonl_reader(BufReader::new(file))
}

fn parse_dsh_jsonl_reader<R: BufRead>(mut reader: R) -> Result<Vec<DiscoveredHistoryMessage>> {
    let mut out = Vec::new();
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let role = match ev.get("type").and_then(Value::as_str) {
            Some("user/message")
                if ev.pointer("/data/source/kind").and_then(Value::as_str) == Some("user") =>
            {
                HistoryRole::User
            }
            Some("assistant/message") => HistoryRole::Assistant,
            _ => continue,
        };
        // Real DSH v4 stores assistant content at `/data/message/content` (and user content at `/data/content`).
        let content = ev
            .pointer("/data/message/content")
            .or_else(|| ev.pointer("/data/content"))
            .or_else(|| ev.get("content"))
            .unwrap_or(&Value::Null);
        let Some(text) = extract_text_from_content_value(content) else {
            continue;
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let ts = ev
            .get("time")
            .or_else(|| ev.get("timestamp"))
            .and_then(parse_json_timestamp_ms)
            .unwrap_or_else(now_ms);
        let id = ev
            .pointer("/data/id")
            .or_else(|| ev.get("id"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| ev.get("seq").and_then(Value::as_u64).map(|s| format!("seq-{s}")));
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
    use std::io::Write as _;

    use super::*;
    use crate::discovery::local::{parse_discovered_history_from_bytes, test_temp_dir};

    #[test]
    fn dsh_v7_projcache_and_zstd_transcript_discovery_and_history() {
        let Some(zstd_bin) = crate::discovery::resolve_binary("zstd") else {
            return;
        };

        let root = test_temp_dir("dsh-zstd");
        let projcache = root
            .join("storages")
            .join("session_projcache")
            .join("sessions");
        fs::create_dir_all(&projcache).unwrap();

        let ext_id = "session-1d6dc1f8-fee7-455d-a6dc-6f7d8364edea";
        let projcache_json = serde_json::json!({
            "version": 7,
            "record": {
                "identity": {
                    "formatVersion": 4,
                    "createdAt": 1794061926684_i64,
                    "cwd": "/tmp/dsh-proj"
                },
                "rows": {
                    "title": { "ver": 1, "seq": 27, "val": "Read acceptance.txt only" },
                    "workingDirectory": { "ver": 1, "seq": 27, "val": "/tmp/dsh-proj" },
                    "sessionListMetadata": { "ver": 1, "seq": 27, "val": { "lastPromptAt": 1794061926738_i64 } }
                }
            }
        });
        fs::write(
            projcache.join(format!("{ext_id}.json")),
            serde_json::to_string(&projcache_json).unwrap(),
        )
        .unwrap();

        // Also add a subagent entry that must be filtered out
        let sub_json = serde_json::json!({
            "version": 7,
            "record": {
                "identity": { "origin": "subagent", "parentId": ext_id, "cwd": "/tmp/dsh-proj" },
                "rows": { "title": { "val": "Subagent Task" } }
            }
        });
        fs::write(
            projcache.join("subagent-001.json"),
            serde_json::to_string(&sub_json).unwrap(),
        )
        .unwrap();

        let sess_dir = root.join("sessions").join("--tmp-dsh-proj--").join(ext_id);
        fs::create_dir_all(&sess_dir).unwrap();
        let zstd_path = sess_dir.join("session.v4.jsonl.zstd");

        let raw_jsonl = [
            r#"{"type":"session","version":4,"id":"session-1d6dc1f8-fee7-455d-a6dc-6f7d8364edea","createdAt":1794061926684,"cwd":"/tmp/dsh-proj"}"#,
            r#"{"type":"user/message","seq":16,"time":1794061926700,"data":{"content":[{"type":"text","text":"system approval"}],"source":{"kind":"user-approval"},"role":"user","id":"skip-1"}}"#,
            r#"{"type":"user/message","seq":17,"time":1794061926738,"data":{"content":[{"type":"text","text":"Inspect the repo structure"}],"source":{"kind":"user"},"role":"user","id":"u-1"}}"#,
            r#"{"type":"assistant/message","seq":29,"time":1794061929000,"data":{"turn":1,"step":1,"message":{"role":"assistant","content":[{"type":"reasoning","text":"Internal thought"},{"type":"text","text":"Here is the repository overview."}]}}}"#,
        ]
        .join("\n");

        let mut child = Command::new(zstd_bin)
            .args(["-q", "-f", "-o"])
            .arg(&zstd_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn zstd compressor");
        child
            .stdin
            .take()
            .unwrap()
            .write_all(raw_jsonl.as_bytes())
            .unwrap();
        let status = child.wait().unwrap();
        assert!(status.success(), "zstd compression failed");

        let found = discover_dsh_sessions_in(&root, Some("/tmp/dsh-proj"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].engine, EngineKind::Dsh);
        assert_eq!(found[0].external_session_id, ext_id);
        assert_eq!(found[0].title, "Read acceptance.txt only");
        assert_eq!(found[0].cwd, "/tmp/dsh-proj");
        assert_eq!(found[0].source_path.as_deref(), Some(zstd_path.as_path()));

        let history = load_dsh_history(&zstd_path).expect("load zstd dsh history");
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, HistoryRole::User);
        assert_eq!(history[0].text, "Inspect the repo structure");
        assert_eq!(history[0].id.as_deref(), Some("u-1"));
        assert_eq!(history[1].role, HistoryRole::Assistant);
        assert_eq!(history[1].text, "Here is the repository overview.");

        // Remote bytes path also handles raw zstd bytes seamlessly
        let raw_zstd_bytes = fs::read(&zstd_path).unwrap();
        let remote_hist =
            parse_discovered_history_from_bytes(EngineKind::Dsh, ext_id, &raw_zstd_bytes)
                .expect("parse compressed remote dsh bytes");
        assert_eq!(remote_hist.len(), 2);
        assert_eq!(remote_hist[1].text, "Here is the repository overview.");

        let _ = fs::remove_dir_all(&root);
    }
}
