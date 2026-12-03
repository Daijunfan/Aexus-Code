use std::io::Read as _;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use aexus_contract::EngineKind;
use serde_json::Value;

use super::opencode::discover_opencode_like_db;
use super::{
    CachedKiloCli, DiscoveredSession, KILO_CLI_CACHE_TTL, KILO_CLI_TIMEOUT, MAX_TITLE_CHARS,
    cwd_matches_filter, default_home_cwd, discovery_cache, first_line_truncated, now_ms,
    parse_json_timestamp_ms, short_id,
};

pub fn discover_kilo_sessions_in(
    db_path: &Path,
    project_cwd: Option<&str>,
    allow_cli_fallback: bool,
) -> Vec<DiscoveredSession> {
    if db_path.is_file() {
        return discover_opencode_like_db(db_path, EngineKind::Kilo, project_cwd);
    }
    if !allow_cli_fallback {
        return Vec::new();
    }
    discover_kilo_via_cli(project_cwd)
}

fn discover_kilo_via_cli(project_cwd: Option<&str>) -> Vec<DiscoveredSession> {
    if let Ok(guard) = discovery_cache().lock()
        && let Some(ref cached) = guard.kilo_cli
        && cached.fetched_at.elapsed() < KILO_CLI_CACHE_TTL
    {
        return cached
            .sessions
            .iter()
            .filter(|s| cwd_matches_filter(&s.cwd, project_cwd))
            .cloned()
            .collect();
    }

    let Some(kilo_bin) = crate::discovery::resolve_binary("kilo") else {
        if let Ok(mut guard) = discovery_cache().lock() {
            guard.kilo_cli = Some(CachedKiloCli {
                fetched_at: Instant::now(),
                sessions: Vec::new(),
            });
        }
        return Vec::new();
    };

    let Ok(mut child) = Command::new(kilo_bin)
        .args(["session", "list", "--all", "--format", "json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return Vec::new();
    };

    let stdout_pipe = child.stdout.take();
    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut out) = stdout_pipe {
            let _ = out.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + KILO_CLI_TIMEOUT;
    let exited_ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    if let Ok(mut guard) = discovery_cache().lock() {
                        guard.kilo_cli = Some(CachedKiloCli {
                            fetched_at: Instant::now(),
                            sessions: Vec::new(),
                        });
                    }
                    return Vec::new();
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = stdout_handle.join();
                return Vec::new();
            }
        }
    };

    if !exited_ok {
        let _ = stdout_handle.join();
        return Vec::new();
    }
    let Ok(stdout_bytes) = stdout_handle.join() else {
        return Vec::new();
    };
    let Ok(Value::Array(items)) = serde_json::from_slice::<Value>(&stdout_bytes) else {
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
    if let Ok(mut guard) = discovery_cache().lock() {
        guard.kilo_cli = Some(CachedKiloCli {
            fetched_at: Instant::now(),
            sessions: out.clone(),
        });
    }
    out.into_iter()
        .filter(|s| cwd_matches_filter(&s.cwd, project_cwd))
        .collect()
}
