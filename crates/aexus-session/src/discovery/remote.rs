//! Remote SSH session discovery & lazy transcript history loading for all 8 BYO-CLI engines
//! across Linux, macOS, and Windows cloud hosts.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use aexus_contract::{EngineKind, HostId, HostSpec, OsKind};
use serde_json::Value;
use tokio::io::AsyncWriteExt;

use super::local::{
    DiscoveredHistoryMessage, DiscoveredSession, HistoryRole, parse_discovered_history_from_bytes,
};
use super::remote_posix::POSIX_REMOTE_DISCOVERY_PY;
use super::remote_windows::build_windows_discovery_powershell;
use crate::process::{
    build_ssh_exec_command_with_spec, encode_powershell_utf16le_base64, shell_quote,
};

const REMOTE_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(18);
const REMOTE_HISTORY_TIMEOUT: Duration = Duration::from_secs(15);
const REMOTE_ACTIVITY_TIMEOUT: Duration = Duration::from_secs(8);
const REMOTE_CONNECT_TIMEOUT_SECS: u64 = 10;
const SESSION_LINE_PREFIX: &str = "__AEXUS_SESS__:";
const HISTORY_LINE_PREFIX: &str = "__AEXUS_MSG__:";
const MAX_REMOTE_HISTORY_BYTES: usize = 6 * 1024 * 1024;

/// Parses `__AEXUS_SESS__:<json>` lines emitted by either the POSIX or Windows discovery script.
pub fn parse_remote_discovery_output(stdout: &str) -> Vec<DiscoveredSession> {
    let mut out = Vec::new();
    for line in stdout.lines() {
        let Some(json_part) = line.trim().strip_prefix(SESSION_LINE_PREFIX) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(json_part) else {
            continue;
        };
        let Some(engine_str) = val.get("engine").and_then(Value::as_str) else {
            continue;
        };
        let Ok(engine) = engine_str.parse::<EngineKind>() else {
            continue;
        };
        let Some(ext_id) = val
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let title = val
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("{} Session", engine.display_name()));
        let cwd = val
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_owned();
        let updated_at_ms = val
            .get("updated_at_ms")
            .and_then(Value::as_i64)
            .filter(|&ts| ts > 0)
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
        let created_at_ms = val
            .get("created_at_ms")
            .and_then(Value::as_i64)
            .filter(|&ts| ts > 0)
            .unwrap_or(updated_at_ms);
        let source_path = val
            .get("source_path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        out.push(DiscoveredSession {
            engine,
            external_session_id: ext_id.to_owned(),
            title,
            cwd,
            created_at_ms,
            updated_at_ms,
            source_path,
        });
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

fn parse_remote_history_lines(stdout: &str) -> Vec<DiscoveredHistoryMessage> {
    let mut out = Vec::new();
    for line in stdout.lines() {
        let Some(json_part) = line.trim().strip_prefix(HISTORY_LINE_PREFIX) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(json_part) else {
            continue;
        };
        let role = match val.get("role").and_then(Value::as_str) {
            Some("user") => HistoryRole::User,
            Some("assistant") => HistoryRole::Assistant,
            _ => continue,
        };
        let Some(text) = val
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let id = val.get("id").and_then(Value::as_str).map(ToOwned::to_owned);
        let timestamp_ms = val
            .get("timestamp_ms")
            .and_then(Value::as_i64)
            .filter(|&ts| ts > 0)
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
        out.push(DiscoveredHistoryMessage {
            id,
            role,
            text: text.to_owned(),
            timestamp_ms,
        });
    }
    out
}

async fn run_ssh_capture(
    host: &HostId,
    host_spec: Option<&HostSpec>,
    remote_command: &str,
    timeout: Duration,
    input: Option<&[u8]>,
) -> Result<(i32, Vec<u8>, String), String> {
    let mut cmd = build_ssh_exec_command_with_spec(
        host,
        host_spec,
        remote_command,
        REMOTE_CONNECT_TIMEOUT_SECS,
    );
    cmd.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(timeout, async {
        let mut child = cmd.spawn()?;
        if let Some(input) = input
            && let Some(mut stdin) = child.stdin.take()
        {
            // A shell that cannot launch the interpreter may close stdin before sending its error.
            if let Err(err) = stdin.write_all(input).await
                && err.kind() != std::io::ErrorKind::BrokenPipe
            {
                return Err(err);
            }
        }
        child.wait_with_output().await
    })
        .await
        .map_err(|_| format!("SSH timeout connecting to {}", host.as_str()))?
        .map_err(|e| format!("Failed to spawn ssh for {}: {e}", host.as_str()))?;
    let code = output.status.code().unwrap_or(-1);
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Ok((code, output.stdout, stderr))
}

/// Samples live Codex turns over a single read-only SSH request.
pub async fn discover_remote_active_codex(host: &HostSpec) -> Result<Vec<DiscoveredSession>, String> {
    let program = if host.os == OsKind::Windows { "python -" } else { "python3 -" };
    let (code, stdout, stderr) = run_ssh_capture(
        &host.id,
        Some(host),
        program,
        REMOTE_ACTIVITY_TIMEOUT,
        Some(include_bytes!("remote_activity.py")),
    )
    .await?;
    let output = String::from_utf8_lossy(&stdout);
    if code != 0 || !output.lines().any(|line| line.trim() == "__AEXUS_ACTIVE_OK__") {
        let message = stderr.lines().last().map(str::trim).filter(|line| !line.is_empty())
            .unwrap_or("No live activity response");
        return Err(message.to_owned());
    }
    Ok(parse_remote_discovery_output(&output))
}

fn looks_like_windows_shell_error(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("not recognized as an internal or external command")
        || lower.contains("the system cannot find the path specified")
        || lower.contains("is not recognized as the name of a cmdlet")
}

/// Discovers real CLI sessions on a remote cloud host over SSH using an optional instance-scoped `HostSpec`.
pub async fn discover_remote_sessions_with_spec(
    host: &HostId,
    host_spec: Option<&HostSpec>,
    project_cwd: Option<&str>,
) -> Result<Vec<DiscoveredSession>, String> {
    if host.is_local() {
        return Ok(Vec::new());
    }

    let known_windows = host_spec.is_some_and(|s| matches!(s.os, OsKind::Windows));

    if known_windows {
        let ps = build_windows_discovery_powershell(project_cwd);
        let encoded = encode_powershell_utf16le_base64(&ps);
        let remote_cmd = format!(
            "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {encoded}"
        );
        let (code, stdout, stderr) =
            run_ssh_capture(host, host_spec, &remote_cmd, REMOTE_DISCOVERY_TIMEOUT, None).await?;
        let text = String::from_utf8_lossy(&stdout);
        let parsed = parse_remote_discovery_output(&text);
        if code != 0 && parsed.is_empty() {
            return Err(if stderr.is_empty() {
                format!("Remote discovery failed on {} (exit {code})", host.as_str())
            } else {
                format!("SSH {}: {}", host.as_str(), first_error_line(&stderr))
            });
        }
        return Ok(parsed);
    }

    let cwd_arg = project_cwd.unwrap_or("");
    let remote_cmd = format!(
        "python3 -c {} {}",
        shell_quote(POSIX_REMOTE_DISCOVERY_PY),
        shell_quote(cwd_arg)
    );
    let (code, stdout, stderr) =
        run_ssh_capture(host, host_spec, &remote_cmd, REMOTE_DISCOVERY_TIMEOUT, None).await?;
    let text = String::from_utf8_lossy(&stdout);
    let parsed = parse_remote_discovery_output(&text);
    if code == 0 || !parsed.is_empty() {
        return Ok(parsed);
    }

    if looks_like_windows_shell_error(&stderr) {
        let ps = build_windows_discovery_powershell(project_cwd);
        let encoded = encode_powershell_utf16le_base64(&ps);
        let win_cmd = format!(
            "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {encoded}"
        );
        let (wcode, wstdout, wstderr) =
            run_ssh_capture(host, host_spec, &win_cmd, REMOTE_DISCOVERY_TIMEOUT, None).await?;
        let wtext = String::from_utf8_lossy(&wstdout);
        let wparsed = parse_remote_discovery_output(&wtext);
        if wcode == 0 || !wparsed.is_empty() {
            return Ok(wparsed);
        }
        return Err(if wstderr.is_empty() {
            format!(
                "Remote discovery failed on {} (exit {wcode})",
                host.as_str()
            )
        } else {
            format!("SSH {}: {}", host.as_str(), first_error_line(&wstderr))
        });
    }

    Err(if stderr.is_empty() {
        format!("Remote discovery failed on {} (exit {code})", host.as_str())
    } else {
        format!("SSH {}: {}", host.as_str(), first_error_line(&stderr))
    })
}

/// Compatibility helper for remote discovery without an explicit `HostSpec`.
pub async fn discover_remote_sessions(
    host: &HostId,
    project_cwd: Option<&str>,
) -> Result<Vec<DiscoveredSession>, String> {
    discover_remote_sessions_with_spec(host, None, project_cwd).await
}

/// Lazily fetches and parses transcript history for a remote discovered external session over SSH.
pub async fn load_remote_discovered_history_with_spec(
    host: &HostId,
    host_spec: Option<&HostSpec>,
    engine: EngineKind,
    external_session_id: &str,
    source_path: Option<&Path>,
) -> Result<Vec<DiscoveredHistoryMessage>, String> {
    if host.is_local() {
        return Ok(Vec::new());
    }
    let Some(src) = source_path
        .and_then(|p| p.to_str())
        .filter(|s| !s.trim().is_empty())
    else {
        return Ok(Vec::new());
    };

    let is_windows = host_spec.is_some_and(|s| matches!(s.os, OsKind::Windows));

    if matches!(engine, EngineKind::Opencode | EngineKind::Kilo) {
        let py_sqlite = r#"
import json, sqlite3, sys, urllib.parse
PREFIX = "__AEXUS_MSG__:"
db_path, sid = sys.argv[1], sys.argv[2]
try:
    qpath = urllib.parse.quote(db_path, safe="/:\\")
    con = sqlite3.connect(f"file:{qpath}?mode=ro", uri=True, timeout=2.0)
except Exception:
    con = sqlite3.connect(db_path, timeout=2.0)
con.execute("PRAGMA query_only = ON")
cur = con.cursor()
cur.execute("SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created ASC", (sid,))
for mid, raw_data, tc in cur.fetchall():
    try:
        d = json.loads(raw_data) if isinstance(raw_data, str) else {}
    except Exception:
        d = {}
    role = d.get("role")
    if role not in ("user", "assistant"):
        continue
    cur.execute("SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC", (mid,))
    parts = []
    for (p_raw,) in cur.fetchall():
        try:
            pd = json.loads(p_raw) if isinstance(p_raw, str) else {}
        except Exception:
            continue
        if pd.get("type") == "text" and isinstance(pd.get("text"), str) and pd["text"].strip():
            parts.append(pd["text"].strip())
    txt = "\n".join(parts).strip()
    if txt:
        sys.stdout.write(PREFIX + json.dumps({"id": mid, "role": role, "text": txt, "timestamp_ms": tc or 0}, ensure_ascii=False) + "\n")
con.close()
"#;
        let cmd = if is_windows {
            let py_esc = py_sqlite.replace('\'', "''");
            let src_esc = src.replace('\'', "''");
            let sid_esc = external_session_id.replace('\'', "''");
            let ps = format!(
                "$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $env:PYTHONIOENCODING='utf-8'; $py=(Get-Command python3 -ErrorAction SilentlyContinue); if (-not $py) {{ $py=(Get-Command python -ErrorAction SilentlyContinue) }}; if ($py) {{ & $py.Source -c '{py_esc}' '{src_esc}' '{sid_esc}' }}"
            );
            format!(
                "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
                encode_powershell_utf16le_base64(&ps)
            )
        } else {
            format!(
                "python3 -c {} {} {}",
                shell_quote(py_sqlite),
                shell_quote(src),
                shell_quote(external_session_id)
            )
        };
        let (_code, stdout, _stderr) =
            run_ssh_capture(host, host_spec, &cmd, REMOTE_HISTORY_TIMEOUT, None).await?;
        let text = String::from_utf8_lossy(&stdout);
        return Ok(parse_remote_history_lines(&text));
    }

    let remote_cmd = if is_windows {
        let escaped = src.replace('\'', "''");
        let ps = format!(
            "$ErrorActionPreference='SilentlyContinue'; if (Test-Path -LiteralPath '{escaped}') {{ [Console]::OpenStandardOutput().Write([IO.File]::ReadAllBytes('{escaped}'), 0, [Math]::Min([IO.FileInfo]::new('{escaped}').Length, {MAX_REMOTE_HISTORY_BYTES})) }}"
        );
        format!(
            "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
            encode_powershell_utf16le_base64(&ps)
        )
    } else if src.ends_with(".zstd") || src.ends_with(".zst") {
        let q = shell_quote(src);
        format!(
            "(zstd -dc -- {q} 2>/dev/null || cat -- {q}) | head -c {MAX_REMOTE_HISTORY_BYTES}"
        )
    } else {
        format!(
            "head -c {MAX_REMOTE_HISTORY_BYTES} -- {}",
            shell_quote(src)
        )
    };

    let (code, stdout, stderr) =
        run_ssh_capture(host, host_spec, &remote_cmd, REMOTE_HISTORY_TIMEOUT, None).await?;
    if stdout.is_empty() && code != 0 {
        return Err(if stderr.is_empty() {
            format!(
                "Failed to read remote transcript on {} (exit {code})",
                host.as_str()
            )
        } else {
            format!("SSH {}: {}", host.as_str(), first_error_line(&stderr))
        });
    }
    let ext_id = external_session_id.to_owned();
    tokio::task::spawn_blocking(move || {
        parse_discovered_history_from_bytes(engine, &ext_id, &stdout)
    })
    .await
    .map_err(|e| format!("parse remote history join error: {e}"))?
    .map_err(|e| format!("parse remote history error: {e}"))
}

/// Compatibility helper for loading remote history without an explicit `HostSpec`.
pub async fn load_remote_discovered_history(
    host: &HostId,
    engine: EngineKind,
    external_session_id: &str,
    source_path: Option<&Path>,
) -> Result<Vec<DiscoveredHistoryMessage>, String> {
    load_remote_discovered_history_with_spec(host, None, engine, external_session_id, source_path)
        .await
}

fn first_error_line(stderr: &str) -> String {
    let line = stderr
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("connection error");
    let mut out: String = line.chars().take(120).collect();
    if line.chars().count() > 120 {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::process::Command;

    use rusqlite::Connection;

    use super::*;

    #[test]
    fn parse_remote_discovery_ignores_motd_noise_and_sorts_by_updated_desc() {
        let raw = r#"
Welcome to Ubuntu 24.04 LTS (GNU/Linux 6.8.0)
Last login: Mon Nov 30 12:00:00 2026 from 10.0.0.1
__AEXUS_SESS__:{"engine":"claude","id":"c-1","title":"Fix remote auth","cwd":"/home/lab/app","created_at_ms":1000,"updated_at_ms":2000,"source_path":"/home/lab/.claude/projects/-home-lab-app/c-1.jsonl"}
__AEXUS_SESS__:{"engine":"codex","id":"x-2","title":"Deploy cluster","cwd":"/home/lab/app","created_at_ms":1500,"updated_at_ms":5000,"source_path":"/home/lab/.codex/sessions/x-2.jsonl"}
random stderr/stdout line
"#;
        let items = parse_remote_discovery_output(raw);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].engine, EngineKind::Codex);
        assert_eq!(items[0].external_session_id, "x-2");
        assert_eq!(items[0].title, "Deploy cluster");
        assert_eq!(items[1].engine, EngineKind::Claude);
        assert_eq!(items[1].external_session_id, "c-1");
        assert_eq!(items[1].cwd, "/home/lab/app");
    }

    #[test]
    fn posix_python_discovery_covers_dsh_projcache_agy_sqlite_cline_sessions_and_cwd_filter() {
        let tmp = std::env::temp_dir().join(format!(
            "aexus-remote-py-test-{}",
            uuid::Uuid::new_v4()
        ));
        let proj_a = tmp.join("work/alpha");
        let proj_b = tmp.join("work/beta");
        fs::create_dir_all(&proj_a).unwrap();
        fs::create_dir_all(&proj_b).unwrap();
        let proj_a_str = proj_a.to_string_lossy().into_owned();
        let proj_b_str = proj_b.to_string_lossy().into_owned();

        // 1. Claude (alpha & beta)
        let slug_a = crate::discovery::local::encode_claude_project_slug(&proj_a_str);
        let slug_b = crate::discovery::local::encode_claude_project_slug(&proj_b_str);
        let claude_a = tmp.join(".claude/projects").join(&slug_a);
        let claude_b = tmp.join(".claude/projects").join(&slug_b);
        fs::create_dir_all(&claude_a).unwrap();
        fs::create_dir_all(&claude_b).unwrap();
        fs::write(
            claude_a.join("sess-a.jsonl"),
            format!(
                "{{\"type\":\"user\",\"sessionId\":\"sess-a\",\"cwd\":{},\"message\":{{\"content\":\"Alpha remote prompt\"}}}}\n",
                serde_json::to_string(&proj_a_str).unwrap()
            ),
        )
        .unwrap();
        fs::write(
            claude_b.join("sess-b.jsonl"),
            format!(
                "{{\"type\":\"user\",\"sessionId\":\"sess-b\",\"cwd\":{},\"message\":{{\"content\":\"Beta remote prompt\"}}}}\n",
                serde_json::to_string(&proj_b_str).unwrap()
            ),
        )
        .unwrap();

        // 2. DSH projcache + .jsonl.zstd source_path (plus subagent that must be skipped)
        let dsh_pc = tmp.join(".dsh/storages/session_projcache/sessions");
        let dsh_sdir = tmp.join(".dsh/sessions/--work-alpha--/dsh-alpha-1");
        fs::create_dir_all(&dsh_pc).unwrap();
        fs::create_dir_all(&dsh_sdir).unwrap();
        let dsh_zstd = dsh_sdir.join("session.v4.jsonl.zstd");
        fs::write(&dsh_zstd, b"placeholder").unwrap();
        fs::write(
            dsh_pc.join("dsh-alpha-1.json"),
            serde_json::json!({
                "version": 7,
                "record": {
                    "identity": { "id": "dsh-alpha-1", "cwd": proj_a_str },
                    "rows": { "title": { "val": "Remote DSH Alpha" }, "workingDirectory": { "val": proj_a_str } }
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dsh_pc.join("dsh-sub.json"),
            serde_json::json!({
                "version": 7,
                "record": {
                    "identity": { "id": "dsh-sub", "origin": "subagent", "parentId": "dsh-alpha-1", "cwd": proj_a_str },
                    "rows": { "title": { "val": "Subagent" } }
                }
            })
            .to_string(),
        )
        .unwrap();

        // 3. Antigravity conversation_summaries.db in ~/.gemini/antigravity-cli
        let agy_cli = tmp.join(".gemini/antigravity-cli");
        fs::create_dir_all(&agy_cli).unwrap();
        let agy_db = agy_cli.join("conversation_summaries.db");
        let conn = Connection::open(&agy_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                preview TEXT,
                last_modified_time INTEGER,
                workspace_uris TEXT,
                parent_conversation_id TEXT,
                killed INTEGER,
                step_count INTEGER
            );",
        )
        .unwrap();
        let ws_uri = format!("[\"file://{proj_a_str}\"]");
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('agy-cli-1', 'Remote Agy CLI', 'prev', 1770000000000, ?1, '', 0, 3)",
            [ws_uri],
        )
        .unwrap();
        drop(conn);

        // 4. Cline 3.x data/sessions/<id>/
        let cline_sdir = tmp.join(".cline/data/sessions/cline-s1");
        fs::create_dir_all(&cline_sdir).unwrap();
        fs::write(
            cline_sdir.join("cline-s1.json"),
            serde_json::json!({ "cwd": proj_a_str, "title": "Remote Cline 3x" }).to_string(),
        )
        .unwrap();
        fs::write(cline_sdir.join("cline-s1.messages.json"), "[]").unwrap();

        let out = Command::new("python3")
            .env("HOME", &tmp)
            .env_remove("CLAUDE_CONFIG_DIR")
            .env_remove("CODEX_HOME")
            .env_remove("DSH_HOME")
            .env_remove("PI_CODING_AGENT_DIR")
            .env_remove("CLINE_DIR")
            .arg("-c")
            .arg(POSIX_REMOTE_DISCOVERY_PY)
            .arg(&proj_a_str)
            .output()
            .expect("python3 must run");
        assert!(
            out.status.success(),
            "stderr={}",
            String::from_utf8_lossy(&out.stderr)
        );
        let parsed = parse_remote_discovery_output(&String::from_utf8_lossy(&out.stdout));
        assert_eq!(parsed.len(), 4, "expected claude + dsh + agy + cline for alpha: {parsed:?}");
        assert!(parsed.iter().any(|s| s.engine == EngineKind::Claude && s.external_session_id == "sess-a"));
        assert!(parsed.iter().any(|s| s.engine == EngineKind::Dsh
            && s.external_session_id == "dsh-alpha-1"
            && s.source_path.as_deref().is_some_and(|p| p.to_string_lossy().ends_with(".jsonl.zstd"))));
        assert!(parsed.iter().any(|s| s.engine == EngineKind::Antigravity && s.external_session_id == "agy-cli-1"));
        assert!(parsed.iter().any(|s| s.engine == EngineKind::Cline && s.external_session_id == "cline-s1"));
        assert!(!parsed.iter().any(|s| s.external_session_id == "sess-b" || s.external_session_id == "dsh-sub"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn windows_powershell_script_covers_all_8_engines_and_cline_sessions() {
        let ps = build_windows_discovery_powershell(Some(r"C:\work\app"));
        for marker in [
            "EmitSess 'claude'",
            "EmitSess 'codex'",
            "EmitSess 'pi'",
            "EmitSess 'cline'",
            "data\\sessions",
            "data\\tasks",
            "opencode.db",
            "kilo.db",
            "session_projcache\\sessions",
            "EmitSess 'dsh'",
            "EmitSess 'antigravity'",
            "antigravity-cli",
        ] {
            assert!(ps.contains(marker), "PowerShell script missing `{marker}`");
        }
    }
}
