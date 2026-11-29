use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aexus_contract::{EngineKind, SessionId};
use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

const MAX_CLAUDE_FILES: usize = 200;
const MAX_CODEX_FILES: usize = 200;
const MAX_ANTIGRAVITY_ROWS: usize = 200;
const MAX_OPENCODE_ROWS: usize = 200;
const MAX_PI_FILES: usize = 250;
const MAX_METADATA_LINES: usize = 120;
const MAX_TITLE_CHARS: usize = 100;
const MIN_VALID_EPOCH_MS: i64 = 946_684_800_000; // 2000-01-01T00:00:00Z
const KILO_CLI_TIMEOUT: Duration = Duration::from_secs(3);

/// A real local CLI session discovered from on-disk storage for any of the 8 engines.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredSession {
    pub engine: EngineKind,
    pub external_session_id: String,
    pub title: String,
    pub cwd: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub source_path: Option<PathBuf>,
}

/// Role of a message extracted from an external session transcript.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryRole {
    User,
    Assistant,
}

/// A single chronological message parsed from an external session's on-disk history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredHistoryMessage {
    pub id: Option<String>,
    pub role: HistoryRole,
    pub text: String,
    pub timestamp_ms: i64,
}

/// Deterministic `SessionId` for an externally discovered session so repeated scans merge cleanly.
pub fn discovered_session_id(engine: EngineKind, external_session_id: &str) -> SessionId {
    SessionId::new(format!("ext:{}:{external_session_id}", engine.as_str()))
}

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

/// Discovers real local sessions across all 8 BYO-CLI engines from their on-disk stores.
///
/// Designed to run inside `tokio::task::spawn_blocking`. Never panics; missing or unreadable
/// engine directories/DBs are silently skipped.
pub fn discover_all_local_sessions(project_cwd: Option<&str>) -> Vec<DiscoveredSession> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };

    let mut all = Vec::new();

    // 1. Claude Code
    let claude_dir = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".claude"));
    all.extend(discover_claude_sessions_in(&claude_dir, project_cwd));

    // 2. Codex
    let codex_home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    all.extend(discover_codex_sessions_in(&codex_home, project_cwd));

    // 3. Antigravity
    let agy_homes = vec![
        home.join(".gemini").join("antigravity"),
        home.join(".gemini").join("antigravity-cli"),
    ];
    all.extend(discover_antigravity_sessions_in(&agy_homes, project_cwd));

    // 4. OpenCode
    let xdg_data = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("share"));
    let opencode_db = xdg_data.join("opencode").join("opencode.db");
    all.extend(discover_opencode_sessions_in(&opencode_db, project_cwd));

    // 5. Kilo Code
    let kilo_db = xdg_data.join("kilo").join("kilo.db");
    all.extend(discover_kilo_sessions_in(&kilo_db, project_cwd, true));

    // 6. DSH
    let dsh_home = std::env::var_os("DSH_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".dsh"));
    all.extend(discover_dsh_sessions_in(&dsh_home, project_cwd));

    // 7. Cline
    let cline_data_dir = std::env::var_os("CLINE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".cline"))
        .join("data");
    all.extend(discover_cline_sessions_in(&cline_data_dir, project_cwd));

    // 8. Pi
    let pi_sessions_dir = std::env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".pi").join("agent"))
        .join("sessions");
    all.extend(discover_pi_sessions_in(&pi_sessions_dir, project_cwd));

    // Deduplicate by (engine, external_session_id), keeping newest updated_at_ms
    let mut deduped: HashMap<(EngineKind, String), DiscoveredSession> = HashMap::new();
    for session in all {
        let key = (session.engine, session.external_session_id.clone());
        match deduped.get(&key) {
            Some(existing) if existing.updated_at_ms >= session.updated_at_ms => {}
            _ => {
                deduped.insert(key, session);
            }
        }
    }

    let mut out: Vec<DiscoveredSession> = deduped.into_values().collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

/// Loads the chronological transcript history for a previously discovered external session.
pub fn load_discovered_history(
    engine: EngineKind,
    external_session_id: &str,
    source_path: Option<&Path>,
) -> Result<Vec<DiscoveredHistoryMessage>> {
    let Some(path) = source_path else {
        return Ok(Vec::new());
    };
    if !path.exists() {
        return Ok(Vec::new());
    }

    match engine {
        EngineKind::Claude => load_claude_history(path),
        EngineKind::Codex => load_codex_history(path),
        EngineKind::Antigravity => load_antigravity_history(path),
        EngineKind::Opencode | EngineKind::Kilo => {
            load_opencode_like_history(path, external_session_id)
        }
        EngineKind::Dsh => load_dsh_history(path),
        EngineKind::Cline => load_cline_history(path),
        EngineKind::Pi => load_pi_history(path),
    }
}

// =============================================================================
// 1. Claude Code
// =============================================================================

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

    let mut files: Vec<(PathBuf, i64, i64)> = Vec::new();
    for dir in candidate_dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if !meta.is_file() {
                    continue;
                }
                let (btime, mtime) = file_timestamps_ms(&meta);
                files.push((path, btime, mtime));
            }
        }
    }

    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    files.truncate(MAX_CLAUDE_FILES);

    let fallback_cwd = project_cwd
        .map(ToOwned::to_owned)
        .unwrap_or_else(default_home_cwd);

    files
        .into_iter()
        .filter_map(|(path, btime, mtime)| {
            parse_claude_session_file(&path, btime, mtime, &fallback_cwd)
        })
        .collect()
}

fn parse_claude_session_file(
    path: &Path,
    btime_ms: i64,
    mtime_ms: i64,
    fallback_cwd: &str,
) -> Option<DiscoveredSession> {
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file);

    let mut session_id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut custom_title: Option<String> = None;
    let mut agent_name: Option<String> = None;
    let mut first_user_label: Option<String> = None;

    for (idx, line_res) in reader.lines().enumerate() {
        let Ok(line) = line_res else {
            break;
        };
        let has_title_marker =
            line.contains("\"custom-title\"") || line.contains("\"agent-name\"");
        if idx >= MAX_METADATA_LINES && !has_title_marker {
            continue;
        }
        if idx < MAX_METADATA_LINES
            && session_id.is_some()
            && cwd.is_some()
            && first_user_label.is_some()
            && !has_title_marker
        {
            continue;
        }

        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            continue;
        };

        if session_id.is_none()
            && let Some(sid) = ev.get("sessionId").and_then(Value::as_str)
            && !sid.trim().is_empty()
        {
            session_id = Some(sid.trim().to_owned());
        }
        if cwd.is_none()
            && let Some(c) = ev.get("cwd").and_then(Value::as_str)
            && !c.trim().is_empty()
        {
            cwd = Some(c.trim().to_owned());
        }

        match ev.get("type").and_then(Value::as_str) {
            Some("custom-title") => {
                if let Some(t) = ev.get("customTitle").and_then(Value::as_str) {
                    let trimmed = first_line_truncated(t, MAX_TITLE_CHARS);
                    if !trimmed.is_empty() {
                        custom_title = Some(trimmed);
                    }
                }
            }
            Some("agent-name") => {
                if let Some(t) = ev.get("agentName").and_then(Value::as_str) {
                    let trimmed = first_line_truncated(t, MAX_TITLE_CHARS);
                    if !trimmed.is_empty() {
                        agent_name = Some(trimmed);
                    }
                }
            }
            Some("user") if first_user_label.is_none() => {
                let is_meta = ev.get("isMeta").and_then(Value::as_bool).unwrap_or(false);
                if !is_meta
                    && let Some(text) = extract_claude_message_text(&ev)
                    && let Some(label) = extract_claude_user_label(&text)
                {
                    first_user_label = Some(label);
                }
            }
            _ => {}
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
    let file = File::open(path).with_context(|| format!("open claude transcript {}", path.display()))?;
    let reader = BufReader::new(file);
    let mut messages = Vec::new();

    for line_res in reader.lines() {
        let Ok(line) = line_res else {
            break;
        };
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
        let Some(text) = extract_claude_message_text(&ev) else {
            continue;
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let ts = ev
            .get("timestamp")
            .and_then(parse_json_timestamp_ms)
            .unwrap_or_else(now_ms);
        let id = ev
            .get("uuid")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        messages.push(DiscoveredHistoryMessage {
            id,
            role,
            text: trimmed.to_owned(),
            timestamp_ms: ts,
        });
    }

    Ok(messages)
}

// =============================================================================
// 2. Codex
// =============================================================================

struct CodexIndexEntry {
    thread_name: Option<String>,
    updated_at_ms: Option<i64>,
}

pub fn discover_codex_sessions_in(
    codex_home: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let index = load_codex_session_index(&codex_home.join("session_index.jsonl"));
    let sessions_dir = codex_home.join("sessions");
    if !sessions_dir.is_dir() {
        return Vec::new();
    }

    let mut rollout_files: Vec<(PathBuf, i64, i64)> = Vec::new();
    collect_codex_rollout_files(&sessions_dir, &mut rollout_files);
    rollout_files.sort_by_key(|f| std::cmp::Reverse(f.2));
    rollout_files.truncate(MAX_CODEX_FILES);

    let mut results = Vec::new();
    for (path, btime, mtime) in rollout_files {
        if let Some(session) = parse_codex_rollout_file(&path, btime, mtime, &index)
            && cwd_matches_filter(&session.cwd, project_cwd)
        {
            results.push(session);
        }
    }
    results
}

fn load_codex_session_index(path: &Path) -> HashMap<String, CodexIndexEntry> {
    let mut map = HashMap::new();
    let Ok(file) = File::open(path) else {
        return map;
    };
    let reader = BufReader::new(file);
    for line in reader.lines().map_while(Result::ok) {
        let Ok(val) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(id) = val.get("id").and_then(Value::as_str) else {
            continue;
        };
        let thread_name = val
            .get("thread_name")
            .and_then(Value::as_str)
            .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
            .filter(|s| !s.is_empty());
        let updated_at_ms = val.get("updated_at").and_then(parse_json_timestamp_ms);
        map.insert(
            id.to_owned(),
            CodexIndexEntry {
                thread_name,
                updated_at_ms,
            },
        );
    }
    map
}

fn collect_codex_rollout_files(dir: &Path, out: &mut Vec<(PathBuf, i64, i64)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            collect_codex_rollout_files(&path, out);
        } else if meta.is_file()
            && let Some(name) = path.file_name().and_then(|s| s.to_str())
            && name.starts_with("rollout-")
            && name.ends_with(".jsonl")
        {
            let (btime, mtime) = file_timestamps_ms(&meta);
            out.push((path, btime, mtime));
        }
    }
}

fn parse_codex_rollout_file(
    path: &Path,
    btime_ms: i64,
    mtime_ms: i64,
    index: &HashMap<String, CodexIndexEntry>,
) -> Option<DiscoveredSession> {
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file);

    let mut id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut agent_nickname: Option<String> = None;
    let mut first_user_msg: Option<String> = None;
    let mut created_ms: Option<i64> = None;

    for line in reader.lines().map_while(Result::ok) {
        if !line.contains("\"event_msg\"") && !line.contains("\"session_meta\"") {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let ev_type = ev.get("type").and_then(Value::as_str);
        let payload = ev.get("payload").unwrap_or(&Value::Null);

        match ev_type {
            Some("session_meta") => {
                let parent_id = payload
                    .get("parent_thread_id")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        payload
                            .pointer("/source/subagent/thread_spawn/parent_thread_id")
                            .and_then(Value::as_str)
                    });
                if parent_id.is_some_and(|p| !p.trim().is_empty()) {
                    return None; // Skip subagent rollouts
                }

                if id.is_none() {
                    id = payload
                        .get("id")
                        .or_else(|| payload.get("session_id"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                }
                if cwd.is_none() {
                    cwd = payload
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                }
                if agent_nickname.is_none() {
                    agent_nickname = payload
                        .get("agent_nickname")
                        .and_then(Value::as_str)
                        .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
                        .filter(|s| !s.is_empty());
                }
                if created_ms.is_none() {
                    created_ms = payload
                        .get("timestamp")
                        .or_else(|| ev.get("timestamp"))
                        .and_then(parse_json_timestamp_ms);
                }
            }
            Some("event_msg") if first_user_msg.is_none() => {
                if let Some((HistoryRole::User, text, _)) = extract_codex_event_message(payload) {
                    let label = first_line_truncated(&text, MAX_TITLE_CHARS);
                    if !label.is_empty() {
                        first_user_msg = Some(label);
                    }
                }
            }
            _ => {}
        }

        if id.is_some() && cwd.is_some() && first_user_msg.is_some() {
            break;
        }
    }

    let ext_id = id.or_else(|| {
        path.file_stem()
            .and_then(|s| s.to_str())
            .map(ToOwned::to_owned)
    })?;
    let idx_entry = index.get(&ext_id);
    let title = idx_entry
        .and_then(|e| e.thread_name.clone())
        .or(agent_nickname)
        .or(first_user_msg)
        .unwrap_or_else(|| format!("Codex Session {}", short_id(&ext_id)));

    let updated_at_ms = idx_entry
        .and_then(|e| e.updated_at_ms)
        .unwrap_or(mtime_ms)
        .max(mtime_ms);

    Some(DiscoveredSession {
        engine: EngineKind::Codex,
        external_session_id: ext_id,
        title,
        cwd: cwd.unwrap_or_else(default_home_cwd),
        created_at_ms: created_ms.unwrap_or(btime_ms),
        updated_at_ms,
        source_path: Some(path.to_path_buf()),
    })
}

fn extract_codex_event_message(payload: &Value) -> Option<(HistoryRole, String, Option<String>)> {
    match payload.get("type").and_then(Value::as_str) {
        Some("item_completed") => {
            let item = payload.get("item")?;
            let role = match item.get("type").and_then(Value::as_str) {
                Some("UserMessage") => HistoryRole::User,
                Some("AgentMessage") => HistoryRole::Assistant,
                _ => return None,
            };
            let content = item.get("content")?;
            let text = extract_text_from_content_value(content)?;
            let item_id = item.get("id").and_then(Value::as_str).map(ToOwned::to_owned);
            Some((role, text, item_id))
        }
        Some("user_message") => {
            let text = payload.get("message").and_then(Value::as_str)?.to_owned();
            Some((HistoryRole::User, text, None))
        }
        Some("agent_message") => {
            let text = payload.get("message").and_then(Value::as_str)?.to_owned();
            Some((HistoryRole::Assistant, text, None))
        }
        _ => None,
    }
}

pub fn load_codex_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file = File::open(path).with_context(|| format!("open codex rollout {}", path.display()))?;
    let reader = BufReader::new(file);

    let mut ordered: Vec<DiscoveredHistoryMessage> = Vec::new();
    let mut id_to_idx: HashMap<String, usize> = HashMap::new();

    for line in reader.lines().map_while(Result::ok) {
        if !line.contains("\"event_msg\"") && !line.contains("\"session_meta\"") {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if ev.get("type").and_then(Value::as_str) != Some("event_msg") {
            continue;
        }
        let payload = ev.get("payload").unwrap_or(&Value::Null);
        let Some((role, text, item_id)) = extract_codex_event_message(payload) else {
            continue;
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let ts = ev
            .get("timestamp")
            .or_else(|| payload.get("timestamp"))
            .and_then(parse_json_timestamp_ms)
            .unwrap_or_else(now_ms);
        let msg = DiscoveredHistoryMessage {
            id: item_id.clone(),
            role,
            text: trimmed.to_owned(),
            timestamp_ms: ts,
        };
        if let Some(key) = item_id {
            if let Some(&pos) = id_to_idx.get(&key) {
                ordered[pos] = msg;
            } else {
                id_to_idx.insert(key, ordered.len());
                ordered.push(msg);
            }
        } else {
            ordered.push(msg);
        }
    }

    Ok(ordered)
}

// =============================================================================
// 3. Google Antigravity
// =============================================================================

pub fn discover_antigravity_sessions_in(
    homes: &[PathBuf],
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for home in homes {
        let db_path = home.join("conversation_summaries.db");
        if !db_path.is_file() {
            continue;
        }
        let Ok(conn) = open_sqlite_readonly(&db_path) else {
            continue;
        };

        let sql = "SELECT conversation_id, title, preview, last_modified_time, workspace_uris, last_user_input_time \
                   FROM conversation_summaries \
                   WHERE parent_conversation_id = '' AND killed = 0 \
                   ORDER BY last_modified_time DESC \
                   LIMIT ?1";
        let Ok(mut stmt) = conn.prepare(sql) else {
            continue;
        };
        let Ok(rows) = stmt.query_map([MAX_ANTIGRAVITY_ROWS as i64], |row| {
            let conv_id: String = row.get(0)?;
            let title: Option<String> = row.get(1).ok();
            let preview: Option<String> = row.get(2).ok();
            let last_modified = sqlite_value_to_ts_ms(row.get_ref(3).ok());
            let workspace_uris: Option<String> = row.get(4).ok();
            let last_user_input = sqlite_value_to_ts_ms(row.get_ref(5).ok());
            Ok((
                conv_id,
                title,
                preview,
                last_modified,
                workspace_uris,
                last_user_input,
            ))
        }) else {
            continue;
        };

        for row in rows.flatten() {
            let (conv_id, title_raw, preview_raw, last_mod, ws_uris, last_user) = row;
            if conv_id.trim().is_empty() || !seen.insert(conv_id.clone()) {
                continue;
            }

            let cwd = ws_uris
                .as_deref()
                .and_then(parse_antigravity_workspace_cwd)
                .unwrap_or_else(default_home_cwd);
            if !cwd_matches_filter(&cwd, project_cwd) {
                continue;
            }

            let title_candidate = title_raw
                .filter(|s| !s.trim().is_empty())
                .or_else(|| preview_raw.filter(|s| !s.trim().is_empty()))
                .map(|s| first_line_truncated(&s, MAX_TITLE_CHARS))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("Antigravity Session {}", short_id(&conv_id)));

            let updated_at_ms = last_mod
                .filter(|&t| t > MIN_VALID_EPOCH_MS)
                .or_else(|| last_user.filter(|&t| t > MIN_VALID_EPOCH_MS))
                .unwrap_or_else(now_ms);

            let logs_dir = home
                .join("brain")
                .join(&conv_id)
                .join(".system_generated")
                .join("logs");
            let full_path = logs_dir.join("transcript_full.jsonl");
            let compact_path = logs_dir.join("transcript.jsonl");
            let source_path = if full_path.is_file() {
                Some(full_path)
            } else {
                Some(compact_path)
            };

            out.push(DiscoveredSession {
                engine: EngineKind::Antigravity,
                external_session_id: conv_id,
                title: title_candidate,
                cwd,
                created_at_ms: updated_at_ms,
                updated_at_ms,
                source_path,
            });
        }
    }

    out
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
        let path_part = rest.strip_prefix("localhost").unwrap_or(rest);
        let decoded = percent_decode(path_part);
        if !decoded.is_empty() {
            return Some(decoded);
        }
    } else if trimmed.starts_with('/') {
        return Some(trimmed.to_owned());
    }
    None
}

pub fn load_antigravity_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file = File::open(path)
        .with_context(|| format!("open antigravity transcript {}", path.display()))?;
    let reader = BufReader::new(file);
    let mut messages = Vec::new();

    for line in reader.lines().map_while(Result::ok) {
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

    Ok(messages)
}

// =============================================================================
// 4. OpenCode & 5. Kilo Code
// =============================================================================

pub fn discover_opencode_sessions_in(
    db_path: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    discover_opencode_like_db(db_path, EngineKind::Opencode, project_cwd)
}

fn discover_opencode_like_db(
    db_path: &Path,
    engine: EngineKind,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    if !db_path.is_file() {
        return Vec::new();
    }
    let Ok(conn) = open_sqlite_readonly(db_path) else {
        return Vec::new();
    };
    let sql = "SELECT id, directory, title, time_created, time_updated \
               FROM session \
               WHERE time_archived IS NULL AND parent_id IS NULL \
               ORDER BY time_updated DESC \
               LIMIT ?1";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([MAX_OPENCODE_ROWS as i64], |row| {
        let id: String = row.get(0)?;
        let directory: Option<String> = row.get(1).ok();
        let title: Option<String> = row.get(2).ok();
        let created = sqlite_value_to_ts_ms(row.get_ref(3).ok());
        let updated = sqlite_value_to_ts_ms(row.get_ref(4).ok());
        Ok((id, directory, title, created, updated))
    }) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for (id, directory, title, created, updated) in rows.flatten() {
        if id.trim().is_empty() {
            continue;
        }
        let cwd = directory
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(default_home_cwd);
        if !cwd_matches_filter(&cwd, project_cwd) {
            continue;
        }
        let label = title
            .map(|t| first_line_truncated(&t, MAX_TITLE_CHARS))
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| format!("{} Session {}", engine.display_name(), short_id(&id)));
        let now = now_ms();
        let created_ms = created.unwrap_or(now);
        let updated_ms = updated.unwrap_or(created_ms);
        out.push(DiscoveredSession {
            engine,
            external_session_id: id,
            title: label,
            cwd,
            created_at_ms: created_ms,
            updated_at_ms: updated_ms,
            source_path: Some(db_path.to_path_buf()),
        });
    }
    out
}

pub fn discover_kilo_sessions_in(
    db_path: &Path,
    project_cwd: Option<&str>,
    allow_cli_fallback: bool,
) -> Vec<DiscoveredSession> {
    let from_db = discover_opencode_like_db(db_path, EngineKind::Kilo, project_cwd);
    if !from_db.is_empty() || !allow_cli_fallback {
        return from_db;
    }
    discover_kilo_via_cli(project_cwd)
}

fn discover_kilo_via_cli(project_cwd: Option<&str>) -> Vec<DiscoveredSession> {
    let Ok(mut child) = Command::new("kilo")
        .args(["session", "list", "--all", "--format", "json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return Vec::new();
    };

    let deadline = std::time::Instant::now() + KILO_CLI_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Vec::new();
                }
                let Ok(output) = child.wait_with_output() else {
                    return Vec::new();
                };
                let Ok(Value::Array(items)) = serde_json::from_slice::<Value>(&output.stdout)
                else {
                    return Vec::new();
                };
                let mut out = Vec::new();
                for item in items {
                    let Some(id) = item.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let cwd = item
                        .get("directory")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(default_home_cwd);
                    if !cwd_matches_filter(&cwd, project_cwd) {
                        continue;
                    }
                    let title = item
                        .get("title")
                        .and_then(Value::as_str)
                        .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("Kilo Session {}", short_id(id)));
                    let created = item
                        .get("created")
                        .and_then(parse_json_timestamp_ms)
                        .unwrap_or_else(now_ms);
                    let updated = item
                        .get("updated")
                        .and_then(parse_json_timestamp_ms)
                        .unwrap_or(created);
                    out.push(DiscoveredSession {
                        engine: EngineKind::Kilo,
                        external_session_id: id.to_owned(),
                        title,
                        cwd,
                        created_at_ms: created,
                        updated_at_ms: updated,
                        source_path: None,
                    });
                }
                return out;
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Vec::new();
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                return Vec::new();
            }
        }
    }
}

fn load_opencode_like_history(
    db_path: &Path,
    session_id: &str,
) -> Result<Vec<DiscoveredHistoryMessage>> {
    let conn = open_sqlite_readonly(db_path)?;
    // OpenCode / Kilo SQLite schema stores messages in `message` with JSON `data` and parts in `part`.
    let sql = "SELECT m.id, m.time_created, m.data, \
                      (SELECT group_concat(json_extract(p.data, '$.text'), char(10)) \
                       FROM part p WHERE p.message_id = m.id AND json_extract(p.data, '$.type') = 'text') \
               FROM message m \
               WHERE m.session_id = ?1 \
               ORDER BY m.time_created ASC";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Ok(Vec::new());
    };
    let Ok(rows) = stmt.query_map([session_id], |row| {
        let id: String = row.get(0)?;
        let created = sqlite_value_to_ts_ms(row.get_ref(1).ok());
        let data_str: Option<String> = row.get(2).ok();
        let text: Option<String> = row.get(3).ok();
        Ok((id, created, data_str, text))
    }) else {
        return Ok(Vec::new());
    };

    let mut out = Vec::new();
    for (id, created, data_str, text_opt) in rows.flatten() {
        let role = data_str
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .and_then(|v| {
                v.get("role")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            });
        let role = match role.as_deref() {
            Some("user") => HistoryRole::User,
            Some("assistant") => HistoryRole::Assistant,
            _ => continue,
        };
        let Some(text) = text_opt else {
            continue;
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        out.push(DiscoveredHistoryMessage {
            id: Some(id),
            role,
            text: trimmed.to_owned(),
            timestamp_ms: created.unwrap_or_else(now_ms),
        });
    }
    Ok(out)
}

// =============================================================================
// 6. DSH (DeepSeek Harness)
// =============================================================================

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

    let Ok(entries) = fs::read_dir(&cache_dir) else {
        return Vec::new();
    };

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
        let (btime, mtime) = file_timestamps_ms(&meta);
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };

        // Skip subagents
        let origin = val
            .pointer("/identity/origin")
            .or_else(|| val.get("origin"))
            .and_then(Value::as_str);
        let parent_id = val
            .pointer("/identity/parentId")
            .or_else(|| val.get("parentId"))
            .and_then(Value::as_str);
        if origin == Some("subagent") || parent_id.is_some_and(|p| !p.trim().is_empty()) {
            continue;
        }

        let Some(ext_id) = val
            .pointer("/identity/id")
            .or_else(|| val.get("id"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| {
                path.file_stem()
                    .and_then(|s| s.to_str())
                    .map(ToOwned::to_owned)
            })
        else {
            continue;
        };

        let cwd = val
            .pointer("/rows/workingDirectory/val")
            .or_else(|| val.pointer("/identity/cwd"))
            .or_else(|| val.get("cwd"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(default_home_cwd);
        if !cwd_matches_filter(&cwd, project_cwd) {
            continue;
        }

        let title = val
            .pointer("/rows/title/val")
            .or_else(|| val.pointer("/proj/title"))
            .or_else(|| val.get("title"))
            .and_then(Value::as_str)
            .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("DSH Session {}", short_id(&ext_id)));

        let created = val
            .pointer("/identity/createdAt")
            .and_then(parse_json_timestamp_ms)
            .unwrap_or(btime);
        let last_prompt = val
            .pointer("/rows/sessionListMetadata/val/lastPromptAt")
            .and_then(parse_json_timestamp_ms)
            .unwrap_or(0);
        let proj_updated = val
            .pointer("/proj/updatedAt")
            .or_else(|| val.get("updatedAt"))
            .and_then(parse_json_timestamp_ms)
            .unwrap_or(0);
        let updated = mtime.max(last_prompt).max(proj_updated);

        let source_path = find_dsh_plain_jsonl(dsh_home, &ext_id);

        out.push(DiscoveredSession {
            engine: EngineKind::Dsh,
            external_session_id: ext_id,
            title,
            cwd,
            created_at_ms: created,
            updated_at_ms: updated,
            source_path,
        });
    }

    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

fn find_dsh_plain_jsonl(dsh_home: &Path, session_id: &str) -> Option<PathBuf> {
    let sessions_root = dsh_home.join("sessions");
    let entries = fs::read_dir(sessions_root).ok()?;
    for ws in entries.flatten() {
        let candidate_dir = ws.path().join(session_id);
        if !candidate_dir.is_dir() {
            continue;
        }
        if let Ok(files) = fs::read_dir(&candidate_dir) {
            for f in files.flatten() {
                let p = f.path();
                if p.extension().and_then(|s| s.to_str()) == Some("jsonl") {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn load_dsh_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
    let file = File::open(path).with_context(|| format!("open dsh log {}", path.display()))?;
    let reader = BufReader::new(file);
    let mut out = Vec::new();
    for line in reader.lines().map_while(Result::ok) {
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
        let content = ev
            .pointer("/data/content")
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
            .get("timestamp")
            .and_then(parse_json_timestamp_ms)
            .unwrap_or_else(now_ms);
        out.push(DiscoveredHistoryMessage {
            id: ev.get("id").and_then(Value::as_str).map(ToOwned::to_owned),
            role,
            text: trimmed.to_owned(),
            timestamp_ms: ts,
        });
    }
    Ok(out)
}

// =============================================================================
// 7. Cline
// =============================================================================

pub fn discover_cline_sessions_in(
    cline_data_dir: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let mut out = Vec::new();
    for sub in ["sessions", "tasks"] {
        let dir = cline_data_dir.join(sub);
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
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
            let (btime, mut mtime) = file_timestamps_ms(&meta);

            let msg_path = [
                path.join(format!("{ext_id}.messages.json")),
                path.join("api_conversation_history.json"),
                path.join("ui_messages.json"),
            ]
            .into_iter()
            .find(|p| p.is_file());

            if let Some(ref mp) = msg_path
                && let Ok(m) = fs::metadata(mp)
            {
                let (_, msg_mtime) = file_timestamps_ms(&m);
                mtime = mtime.max(msg_mtime);
            }

            let meta_val = [path.join("metadata.json"), path.join("task_metadata.json")]
                .into_iter()
                .find(|p| p.is_file())
                .and_then(|p| fs::read_to_string(p).ok())
                .and_then(|s| serde_json::from_str::<Value>(&s).ok());

            if meta_val
                .as_ref()
                .and_then(|v| v.get("isSubagent"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                continue;
            }

            let cwd = meta_val
                .as_ref()
                .and_then(|v| {
                    v.get("cwd")
                        .or_else(|| v.get("workspaceRoot"))
                        .and_then(Value::as_str)
                })
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(default_home_cwd);
            if !cwd_matches_filter(&cwd, project_cwd) {
                continue;
            }

            let mut title = meta_val
                .as_ref()
                .and_then(|v| {
                    v.get("title")
                        .or_else(|| v.pointer("/metadata/title"))
                        .and_then(Value::as_str)
                })
                .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
                .filter(|s| !s.is_empty());

            if title.is_none()
                && let Some(ref mp) = msg_path
                && let Ok(msgs) = load_cline_history(mp)
                && let Some(first_user) = msgs.into_iter().find(|m| m.role == HistoryRole::User)
            {
                let candidate = first_line_truncated(&first_user.text, MAX_TITLE_CHARS);
                if !candidate.is_empty() {
                    title = Some(candidate);
                }
            }

            let created = meta_val
                .as_ref()
                .and_then(|v| v.get("startedAt"))
                .and_then(parse_json_timestamp_ms)
                .unwrap_or(btime);
            let updated = meta_val
                .as_ref()
                .and_then(|v| v.get("updatedAt").or_else(|| v.get("endedAt")))
                .and_then(parse_json_timestamp_ms)
                .unwrap_or(mtime)
                .max(mtime);

            out.push(DiscoveredSession {
                engine: EngineKind::Cline,
                external_session_id: ext_id.clone(),
                title: title.unwrap_or_else(|| format!("Cline Session {}", short_id(&ext_id))),
                cwd,
                created_at_ms: created,
                updated_at_ms: updated,
                source_path: msg_path,
            });
        }
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

fn load_cline_history(path: &Path) -> Result<Vec<DiscoveredHistoryMessage>> {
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
        let role = match item.get("role").and_then(Value::as_str) {
            Some("user") => HistoryRole::User,
            Some("assistant") => HistoryRole::Assistant,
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

fn unwrap_cline_user_input(raw: &str) -> String {
    let base = unwrap_tag(raw, "user_input").unwrap_or(raw);
    strip_tag_block(base, "environment_details")
        .trim()
        .to_owned()
}

// =============================================================================
// 8. Pi
// =============================================================================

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

    let mut files: Vec<(PathBuf, i64, i64)> = Vec::new();
    for dir in candidate_dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if !meta.is_file() {
                    continue;
                }
                let (btime, mtime) = file_timestamps_ms(&meta);
                files.push((path, btime, mtime));
            }
        }
    }

    files.sort_by_key(|f| std::cmp::Reverse(f.2));
    files.truncate(MAX_PI_FILES);

    let fallback_cwd = project_cwd
        .map(ToOwned::to_owned)
        .unwrap_or_else(default_home_cwd);

    files
        .into_iter()
        .filter_map(|(path, btime, mtime)| parse_pi_session_file(&path, btime, mtime, &fallback_cwd))
        .collect()
}

fn parse_pi_session_file(
    path: &Path,
    btime_ms: i64,
    mtime_ms: i64,
    fallback_cwd: &str,
) -> Option<DiscoveredSession> {
    let file = File::open(path).ok()?;
    let reader = BufReader::new(file);

    let mut id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut created_ms: Option<i64> = None;
    let mut session_name: Option<String> = None;
    let mut first_user_text: Option<String> = None;

    for (idx, line_res) in reader.lines().enumerate() {
        if idx >= MAX_METADATA_LINES {
            break;
        }
        let Ok(line) = line_res else {
            break;
        };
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
    let file = File::open(path).with_context(|| format!("open pi transcript {}", path.display()))?;
    let reader = BufReader::new(file);

    struct PiEntry {
        id: String,
        parent_id: Option<String>,
        role: Option<HistoryRole>,
        text: Option<String>,
        timestamp_ms: i64,
    }

    let mut entries_by_id: HashMap<String, PiEntry> = HashMap::new();
    let mut last_message_id: Option<String> = None;

    for line in reader.lines().map_while(Result::ok) {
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

    // Reconstruct active branch by walking backwards from the last message via `parentId`.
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

// =============================================================================
// Shared Helpers
// =============================================================================

fn open_sqlite_readonly(path: &Path) -> Result<Connection> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let _ = conn.busy_timeout(Duration::from_millis(500));
    Ok(conn)
}

fn sqlite_value_to_ts_ms(val: Option<rusqlite::types::ValueRef<'_>>) -> Option<i64> {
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

fn parse_json_timestamp_ms(val: &Value) -> Option<i64> {
    match val {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .and_then(normalize_epoch_ms),
        Value::String(s) => parse_timestamp_str_ms(s),
        _ => None,
    }
}

fn parse_timestamp_str_ms(s: &str) -> Option<i64> {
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

fn normalize_epoch_ms(raw: i64) -> Option<i64> {
    if raw <= 0 {
        return None;
    }
    if raw < 10_000_000_000 {
        // Seconds -> milliseconds
        Some(raw.saturating_mul(1000))
    } else if raw > 10_000_000_000_000 {
        // Microseconds -> milliseconds
        Some(raw / 1000)
    } else {
        Some(raw)
    }
}

fn extract_text_from_content_value(content: &Value) -> Option<String> {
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
                if part_type.eq_ignore_ascii_case("text")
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

fn unwrap_tag<'a>(raw: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = raw.find(&open)? + open.len();
    let rest = &raw[start..];
    let end = rest.find(&close)?;
    Some(&rest[..end])
}

fn strip_tag_block(raw: &str, tag: &str) -> String {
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

fn percent_decode(input: &str) -> String {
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

fn cwd_matches_filter(session_cwd: &str, filter: Option<&str>) -> bool {
    let Some(target) = filter else {
        return true;
    };
    let a = session_cwd.trim().trim_end_matches(['/', '\\']);
    let b = target.trim().trim_end_matches(['/', '\\']);
    if a == b {
        return true;
    }
    if let (Ok(ra), Ok(rb)) = (fs::canonicalize(a), fs::canonicalize(b)) {
        return ra == rb;
    }
    false
}

fn first_line_truncated(text: &str, max_chars: usize) -> String {
    let first_line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    first_line.chars().take(max_chars).collect()
}

fn short_id(id: &str) -> &str {
    let end = id
        .char_indices()
        .nth(8)
        .map(|(idx, _)| idx)
        .unwrap_or(id.len());
    &id[..end]
}

fn file_timestamps_ms(meta: &fs::Metadata) -> (i64, i64) {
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

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn default_home_cwd() -> String {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "aexus-session-disc-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn claude_slug_and_jsonl_discovery_and_history() {
        assert_eq!(
            encode_claude_project_slug("/Users/djf/develop/CS/Aexus-Code/"),
            "-Users-djf-develop-CS-Aexus-Code"
        );
        assert_eq!(encode_claude_project_slug("/"), "-");

        let root = temp_dir("claude");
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
    fn codex_index_and_rollout_discovery_and_history() {
        let root = temp_dir("codex");
        let index_line =
            r#"{"id":"codex-abc12345","thread_name":"Refactor Terminal Scrollback","updated_at":"2026-05-02T12:00:00Z"}"#;
        fs::write(root.join("session_index.jsonl"), format!("{index_line}\n")).unwrap();

        let day_dir = root.join("sessions").join("2026").join("05").join("02");
        fs::create_dir_all(&day_dir).unwrap();
        let rollout = day_dir.join("rollout-2026-05-02-codex-abc12345.jsonl");
        let lines = [
            r#"{"type":"session_meta","payload":{"id":"codex-abc12345","cwd":"/tmp/repo","timestamp":"2026-05-02T11:00:00Z"}}"#,
            r#"{"type":"event_msg","timestamp":"2026-05-02T11:01:00Z","payload":{"type":"item_completed","item":{"id":"m1","type":"UserMessage","content":[{"type":"text","text":"Add ring buffer"}]}}}"#,
            r#"{"type":"event_msg","timestamp":"2026-05-02T11:01:30Z","payload":{"type":"item_completed","item":{"id":"m2","type":"AgentMessage","content":[{"type":"text","text":"Implemented ring buffer."}]}}}"#,
        ]
        .join("\n");
        fs::write(&rollout, lines).unwrap();

        let found = discover_codex_sessions_in(&root, Some("/tmp/repo"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].engine, EngineKind::Codex);
        assert_eq!(found[0].external_session_id, "codex-abc12345");
        assert_eq!(found[0].title, "Refactor Terminal Scrollback");
        assert_eq!(found[0].cwd, "/tmp/repo");

        let history = load_codex_history(&rollout).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].role, HistoryRole::User);
        assert_eq!(history[0].text, "Add ring buffer");
        assert_eq!(history[1].role, HistoryRole::Assistant);
        assert_eq!(history[1].text, "Implemented ring buffer.");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn antigravity_sqlite_and_transcript_discovery() {
        let root = temp_dir("agy");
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
        // Subagent row should be filtered out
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
        let lines = [
            r#"{"step_index":1,"type":"USER_INPUT","source":"USER_EXPLICIT","created_at":"2026-05-03T07:59:00Z","content":"prefix <USER_REQUEST>Build discovery</USER_REQUEST> suffix"}"#,
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","source":"MODEL","created_at":"2026-05-03T08:00:00Z","content":"All 8 engines implemented."}"#,
        ]
        .join("\n");
        fs::write(&transcript, lines).unwrap();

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
    fn pi_slug_and_branch_history() {
        assert_eq!(
            encode_pi_project_slug("/Users/djf/develop/CS/Aexus-Code/"),
            "--Users-djf-develop-CS-Aexus-Code--"
        );

        let root = temp_dir("pi");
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
