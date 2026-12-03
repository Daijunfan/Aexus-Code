use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Cursor, Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use aexus_contract::EngineKind;
use anyhow::{Context, Result, anyhow};
use serde_json::Value;

use super::{
    DiscoveredHistoryMessage, DiscoveredSession, HistoryRole, MAX_DSH_FILES, MAX_TITLE_CHARS,
    collect_ext_dir_cached, default_home_cwd, extract_text_from_content_value, file_timestamps_ms,
    first_line_truncated, now_ms, parse_json_timestamp_ms, refresh_top_file_stamps,
    resolve_cached_file_sessions, short_id,
};
use crate::discovery::cwd_matches_project;

const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];
const ZSTD_DECOMPRESS_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_DSH_TRANSCRIPT_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DSH_PROJCACHE_BYTES: u64 = 4 * 1024 * 1024;
const DSH_TAIL_SCAN_BYTES: u64 = 256 * 1024;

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

fn kill_zstd_child_group(child: &mut std::process::Child) {
    #[cfg(unix)]
    if let Ok(pid_i32) = libc::pid_t::try_from(child.id())
        && pid_i32 > 1
    {
        // SAFETY: `process_group(0)` made `pid_i32` the process-group leader (`> 1`).
        unsafe {
            let rc = libc::kill(-pid_i32, libc::SIGKILL);
            if rc != 0 {
                libc::kill(pid_i32, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn decompress_zstd_file(path: &Path) -> Result<Vec<u8>> {
    let zstd_bin = crate::discovery::resolve_binary("zstd").ok_or_else(|| {
        anyhow!(
            "`zstd` binary not found in augmented PATH to read {}",
            path.display()
        )
    })?;

    let mut cmd = Command::new(zstd_bin);
    cmd.args(["-dc", "--"])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PATH", crate::discovery::augmented_path_env())
        .env("CI", "1")
        .env("NO_COLOR", "1")
        .env("TERM", "dumb");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .with_context(|| format!("spawn zstd -dc on {}", path.display()))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let (stdout_tx, stdout_rx) = mpsc::sync_channel::<Vec<u8>>(1);
    let (stderr_tx, stderr_rx) = mpsc::sync_channel::<Vec<u8>>(1);

    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(out) = stdout_pipe {
            let _ = out.take(MAX_DSH_TRANSCRIPT_BYTES).read_to_end(&mut buf);
        }
        let _ = stdout_tx.send(buf);
    });
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(err) = stderr_pipe {
            let _ = err.take(64 * 1024).read_to_end(&mut buf);
        }
        let _ = stderr_tx.send(buf);
    });

    let deadline = Instant::now() + ZSTD_DECOMPRESS_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    kill_zstd_child_group(&mut child);
                    return Err(anyhow!(
                        "zstd decompression timed out after {}s for {}",
                        ZSTD_DECOMPRESS_TIMEOUT.as_secs(),
                        path.display()
                    ));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => {
                kill_zstd_child_group(&mut child);
                return Err(anyhow!("wait zstd -dc on {} failed: {e}", path.display()));
            }
        }
    };

    let stdout = stdout_rx
        .recv_timeout(Duration::from_millis(500))
        .unwrap_or_default();
    let stderr = stderr_rx
        .recv_timeout(Duration::from_millis(250))
        .unwrap_or_default();

    if !status.success() && stdout.is_empty() {
        let err = String::from_utf8_lossy(&stderr);
        return Err(anyhow!(
            "zstd decompression failed for {}: {}",
            path.display(),
            err.trim()
        ));
    }
    Ok(stdout)
}

fn read_projcache_json(path: &Path) -> Option<Value> {
    let file = File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(MAX_DSH_PROJCACHE_BYTES)
        .read_to_end(&mut buf)
        .ok()?;
    if buf.is_empty() {
        return None;
    }
    serde_json::from_slice::<Value>(&buf).ok()
}

fn is_dsh_subagent_record(root: &Value) -> bool {
    let origin = root
        .pointer("/identity/origin")
        .or_else(|| root.get("origin"))
        .and_then(Value::as_str);
    let parent_id = root
        .pointer("/identity/parentId")
        .or_else(|| root.get("parentId"))
        .or_else(|| root.pointer("/rows/subagent/val/parentId"))
        .and_then(Value::as_str);
    origin == Some("subagent") || parent_id.is_some_and(|p| !p.trim().is_empty())
}

/// Evaluates whether a DSH `session_projcache` JSON document (or inner `record`) indicates an
/// actively open turn (`approvalState.val.turnOpen`, `turnBoundary.val.openTurnStartSeq`, or
/// `plan.val.running`), while excluding paused approval prompts and subagent records.
#[allow(dead_code)]
pub(crate) fn is_dsh_record_turn_open(val: &Value) -> bool {
    let root = val.get("record").unwrap_or(val);
    if is_dsh_subagent_record(root) {
        return false;
    }
    // If paused awaiting explicit user tool/command approval, do not mark as actively executing.
    if root
        .pointer("/rows/approvalState/val/awaitingApproval")
        .and_then(Value::as_bool)
        == Some(true)
        || root
            .pointer("/rows/approvalState/val/pendingRequest")
            .is_some_and(|v| !v.is_null())
    {
        return false;
    }
    let approval_turn_open = root
        .pointer("/rows/approvalState/val/turnOpen")
        .and_then(Value::as_bool)
        == Some(true);
    let boundary_open = root
        .pointer("/rows/turnBoundary/val/openTurnStartSeq")
        .and_then(Value::as_i64)
        .is_some_and(|seq| seq >= 0);
    let plan_running = root
        .pointer("/rows/plan/val/running")
        .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false));
    approval_turn_open || boundary_open || plan_running
}

#[allow(dead_code)]
pub(crate) fn dsh_plain_jsonl_turn_open(path: &Path) -> bool {
    if is_zstd_transcript_file(path) {
        return false;
    }
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    let len = meta.len();
    if len == 0 {
        return false;
    }
    let seek_offset = len.saturating_sub(DSH_TAIL_SCAN_BYTES);
    if seek_offset > 0 && file.seek(SeekFrom::Start(seek_offset)).is_err() {
        return false;
    }
    let mut reader = BufReader::new(file);
    let mut raw_line = Vec::new();
    if seek_offset > 0 {
        let _ = reader.read_until(b'\n', &mut raw_line);
        raw_line.clear();
    }
    let mut turn_open = false;
    while reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
        let line = String::from_utf8_lossy(&raw_line);
        if let Ok(ev) = serde_json::from_str::<Value>(&line) {
            match ev.get("type").and_then(Value::as_str) {
                Some("turn/start" | "tool/start" | "assistant/delta") => turn_open = true,
                Some("user/message")
                    if ev.pointer("/data/source/kind").and_then(Value::as_str) == Some("user") =>
                {
                    turn_open = true;
                }
                Some(
                    "turn/end"
                    | "turn/complete"
                    | "turn/abort"
                    | "turn/interrupted"
                    | "turn/error",
                ) => {
                    turn_open = false;
                }
                Some("assistant/message") => {
                    let has_tool = ev
                        .pointer("/data/message/content")
                        .and_then(Value::as_array)
                        .is_some_and(|arr| {
                            arr.iter().any(|b| {
                                matches!(
                                    b.get("type").and_then(Value::as_str),
                                    Some("tool_use" | "toolCall" | "tool_call")
                                )
                            })
                        });
                    turn_open = has_tool;
                }
                _ => {}
            }
        }
        raw_line.clear();
    }
    turn_open
}

/// Checks whether a specific DSH `session_id` under `dsh_home` currently has an open turn in
/// `storages/session_projcache/sessions/<session_id>.json` (falling back to plain `.jsonl` tail).
#[allow(dead_code)]
pub(crate) fn dsh_session_turn_open(dsh_home: &Path, session_id: &str) -> bool {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return false;
    }
    let path = dsh_home
        .join("storages")
        .join("session_projcache")
        .join("sessions")
        .join(format!("{trimmed}.json"));
    if let Some(val) = read_projcache_json(&path) {
        return is_dsh_record_turn_open(&val);
    }
    let idx = build_dsh_jsonl_index(dsh_home);
    idx.get(trimmed)
        .is_some_and(|transcript| dsh_plain_jsonl_turn_open(transcript))
}

/// Discovers all top-level DSH sessions in `dsh_home` whose `session_projcache` turn state is
/// currently open (caller must pair with live DSH OS process evidence).
#[allow(dead_code)]
pub(crate) fn discover_dsh_open_turn_sessions(dsh_home: &Path) -> Vec<DiscoveredSession> {
    let cache_dir = dsh_home
        .join("storages")
        .join("session_projcache")
        .join("sessions");
    let Ok(entries) = fs::read_dir(&cache_dir) else {
        return Vec::new();
    };

    let mut dsh_jsonl_index: Option<HashMap<String, PathBuf>> = None;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Some(val) = read_projcache_json(&path) else {
            continue;
        };
        if !is_dsh_record_turn_open(&val) {
            continue;
        }
        let (btime, mtime) = file_timestamps_ms(&meta);
        let idx = dsh_jsonl_index.get_or_insert_with(|| build_dsh_jsonl_index(dsh_home));
        if let Some(session) = parse_dsh_session_value(&val, &path, btime, mtime, idx) {
            out.push(session);
        }
    }

    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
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

    let mut files = collect_ext_dir_cached(&cache_dir, "json", None, true);
    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    refresh_top_file_stamps(&mut files, 64);
    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    if project_cwd.is_none() {
        files.truncate(MAX_DSH_FILES.saturating_mul(3));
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
        .filter(|s| cwd_matches_project(&s.cwd, project_cwd))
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
    let val = read_projcache_json(path)?;
    parse_dsh_session_value(&val, path, btime, mtime, jsonl_index)
}

fn parse_dsh_session_value(
    val: &Value,
    path: &Path,
    btime: i64,
    mtime: i64,
    jsonl_index: &HashMap<String, PathBuf>,
) -> Option<DiscoveredSession> {
    // Real DSH projcache v7 wraps fields under `{"version": 7, "record": { "identity": ..., "rows": ... }}`.
    let root = val.get("record").unwrap_or(val);

    // Skip subagents
    if is_dsh_subagent_record(root) {
        return None;
    }

    let ext_id = root
        .pointer("/identity/id")
        .or_else(|| root.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
        })?;

    let raw_title = root
        .pointer("/rows/title/val")
        .or_else(|| root.pointer("/proj/title"))
        .or_else(|| root.get("title"))
        .and_then(Value::as_str)
        .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
        .filter(|s| !s.is_empty());

    let last_prompt = root
        .pointer("/rows/sessionListMetadata/val/lastPromptAt")
        .and_then(parse_json_timestamp_ms)
        .unwrap_or(0);

    let source_path = jsonl_index.get(&ext_id).cloned();
    let turn_open = is_dsh_record_turn_open(val);

    // Filter untouched blank shell sessions created when launching `dsh` without submitting a prompt.
    let explicit_blank = root
        .pointer("/rows/sessionListMetadata/val/blank")
        .and_then(Value::as_bool)
        == Some(true);
    let boundary_uninitialized = root
        .pointer("/rows/turnBoundary/seq")
        .and_then(Value::as_i64)
        .is_some_and(|seq| seq < 0);
    let zero_tokens = root
        .pointer("/rows/tokenUsage/val/totals")
        .is_some_and(|t| {
            t.get("uncachedInputTokens").and_then(Value::as_u64) == Some(0)
                && t.get("outputTokens").and_then(Value::as_u64) == Some(0)
        });
    let zero_turn_shell = root
        .pointer("/rows/turnBoundary/val/lastTurn")
        .and_then(Value::as_i64)
        == Some(0)
        && raw_title.is_none()
        && last_prompt == 0
        && (source_path.is_none() || boundary_uninitialized || zero_tokens);
    if !turn_open && last_prompt == 0 && (explicit_blank || zero_turn_shell) {
        return None;
    }

    let cwd = root
        .pointer("/rows/workingDirectory/val")
        .or_else(|| root.pointer("/identity/cwd"))
        .or_else(|| root.get("cwd"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(default_home_cwd);

    let title = raw_title.unwrap_or_else(|| format!("DSH Session {}", short_id(&ext_id)));

    let created = root
        .pointer("/identity/createdAt")
        .and_then(parse_json_timestamp_ms)
        .unwrap_or(btime);
    let proj_updated = root
        .pointer("/proj/updatedAt")
        .or_else(|| root.get("updatedAt"))
        .and_then(parse_json_timestamp_ms)
        .unwrap_or(0);
    let src_mtime = source_path
        .as_deref()
        .and_then(|sp| fs::metadata(sp).ok())
        .map(|m| file_timestamps_ms(&m).1)
        .unwrap_or(0);
    let updated = mtime.max(last_prompt).max(proj_updated).max(src_mtime);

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
                let mut best: Option<(i64, bool, PathBuf)> = None;
                for f in files.flatten() {
                    let p = f.path();
                    let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    let is_zstd = name.ends_with(".jsonl.zstd") || name.ends_with(".jsonl.zst");
                    let is_plain = name.ends_with(".jsonl");
                    if !is_zstd && !is_plain {
                        continue;
                    }
                    let mtime = f
                        .metadata()
                        .ok()
                        .map(|m| file_timestamps_ms(&m).1)
                        .unwrap_or(0);
                    let cand = (mtime, is_zstd, p);
                    if best
                        .as_ref()
                        .is_none_or(|prev| (cand.0, cand.1) >= (prev.0, prev.1))
                    {
                        best = Some(cand);
                    }
                }
                if let Some((_, _, chosen)) = best {
                    if let Some(bare) = sid.strip_prefix("session-") {
                        map.entry(bare.to_owned()).or_insert_with(|| chosen.clone());
                    } else {
                        map.entry(format!("session-{sid}"))
                            .or_insert_with(|| chosen.clone());
                    }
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
    parse_dsh_jsonl_reader(BufReader::new(file.take(MAX_DSH_TRANSCRIPT_BYTES)))
}

fn parse_dsh_jsonl_reader<R: BufRead>(mut reader: R) -> Result<Vec<DiscoveredHistoryMessage>> {
    let mut out = Vec::new();
    let mut raw_line = Vec::new();
    loop {
        raw_line.clear();
        match reader.read_until(b'\n', &mut raw_line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let line = String::from_utf8_lossy(&raw_line);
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
            .or_else(|| {
                ev.get("seq")
                    .and_then(Value::as_u64)
                    .map(|s| format!("seq-{s}"))
            });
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
                    "sessionListMetadata": { "ver": 1, "seq": 27, "val": { "lastPromptAt": 1794061926738_i64 } },
                    "approvalState": { "ver": 1, "seq": 29, "val": { "turnOpen": false } },
                    "turnBoundary": { "ver": 1, "seq": 29, "val": { "lastTurn": 1, "openTurnStartSeq": null } }
                }
            }
        });
        fs::write(
            projcache.join(format!("{ext_id}.json")),
            serde_json::to_string(&projcache_json).unwrap(),
        )
        .unwrap();

        // Also add a subagent entry and a blank untouched shell entry that must both be filtered out
        let sub_json = serde_json::json!({
            "version": 7,
            "record": {
                "identity": { "origin": "subagent", "parentId": ext_id, "cwd": "/tmp/dsh-proj" },
                "rows": {
                    "title": { "val": "Subagent Task" },
                    "approvalState": { "val": { "turnOpen": true } }
                }
            }
        });
        fs::write(
            projcache.join("subagent-001.json"),
            serde_json::to_string(&sub_json).unwrap(),
        )
        .unwrap();

        let blank_json = serde_json::json!({
            "version": 7,
            "record": {
                "identity": { "createdAt": 1794061920000_i64, "cwd": "/tmp/dsh-proj" },
                "rows": {
                    "title": { "val": "" },
                    "workingDirectory": { "val": "/tmp/dsh-proj" },
                    "sessionListMetadata": { "val": { "blank": true, "lastPromptAt": null } },
                    "approvalState": { "val": { "turnOpen": false } },
                    "turnBoundary": { "val": { "lastTurn": 0, "openTurnStartSeq": null } }
                }
            }
        });
        fs::write(
            projcache.join("blank-001.json"),
            serde_json::to_string(&blank_json).unwrap(),
        )
        .unwrap();

        // Paused awaiting user approval -> NOT open
        let approval_id = "session-awaiting-approval";
        let approval_json = serde_json::json!({
            "version": 7,
            "record": {
                "identity": { "id": approval_id, "createdAt": 1794061928000_i64, "cwd": "/tmp/dsh-proj" },
                "rows": {
                    "title": { "val": "Needs confirmation" },
                    "workingDirectory": { "val": "/tmp/dsh-proj" },
                    "sessionListMetadata": { "val": { "blank": false, "lastPromptAt": 1794061928100_i64 } },
                    "approvalState": { "val": { "turnOpen": true, "awaitingApproval": true } },
                    "turnBoundary": { "val": { "lastTurn": 0, "openTurnStartSeq": 4 } }
                }
            }
        });
        fs::write(
            projcache.join(format!("{approval_id}.json")),
            serde_json::to_string(&approval_json).unwrap(),
        )
        .unwrap();

        // Add an actively open first-turn session (lastTurn == 0, openTurnStartSeq == 4)
        let active_id = "session-active-open-turn";
        let active_json = serde_json::json!({
            "version": 7,
            "record": {
                "identity": { "id": active_id, "createdAt": 1794061930000_i64, "cwd": "/tmp/dsh-proj" },
                "rows": {
                    "title": { "val": "" },
                    "workingDirectory": { "val": "/tmp/dsh-proj" },
                    "sessionListMetadata": { "val": { "blank": false, "lastPromptAt": 1794061930100_i64 } },
                    "approvalState": { "val": { "turnOpen": true } },
                    "turnBoundary": { "val": { "lastTurn": 0, "openTurnStartSeq": 4 } }
                }
            }
        });
        fs::write(
            projcache.join(format!("{active_id}.json")),
            serde_json::to_string(&active_json).unwrap(),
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
        assert_eq!(found.len(), 3);
        let closed_sess = found
            .iter()
            .find(|s| s.external_session_id == ext_id)
            .expect("closed session discovered");
        assert_eq!(closed_sess.engine, EngineKind::Dsh);
        assert_eq!(closed_sess.title, "Read acceptance.txt only");
        assert_eq!(closed_sess.cwd, "/tmp/dsh-proj");
        assert_eq!(closed_sess.source_path.as_deref(), Some(zstd_path.as_path()));

        assert!(!dsh_session_turn_open(&root, ext_id));
        assert!(!dsh_session_turn_open(&root, "subagent-001"));
        assert!(!dsh_session_turn_open(&root, "blank-001"));
        assert!(!dsh_session_turn_open(&root, approval_id));
        assert!(dsh_session_turn_open(&root, active_id));

        let open_sessions = discover_dsh_open_turn_sessions(&root);
        assert_eq!(open_sessions.len(), 1);
        assert_eq!(open_sessions[0].external_session_id, active_id);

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
