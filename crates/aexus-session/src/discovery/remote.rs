//! Remote SSH session discovery, two-factor live-turn activity sampling, and lazy transcript
//! history loading for all 8 BYO-CLI engines across Linux, macOS, and Windows cloud hosts.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use aexus_contract::{EngineKind, HostId, HostSpec, OsKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::AsyncWriteExt;

use super::local::{
    DiscoveredHistoryMessage, DiscoveredSession, HistoryRole, parse_discovered_history_from_bytes,
};
use super::remote_posix::POSIX_REMOTE_DISCOVERY_PY;
use super::remote_windows::build_windows_discovery_powershell;
use crate::process::{
    build_ssh_exec_command_with_spec, encode_powershell_utf16le_base64, is_ssh_mux_stale_error,
    reset_ssh_control_master, shell_quote, spawn_in_process_group,
};

const REMOTE_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(18);
const REMOTE_HISTORY_TIMEOUT: Duration = Duration::from_secs(15);
const REMOTE_ACTIVITY_TIMEOUT: Duration = Duration::from_secs(8);
const REMOTE_CONNECT_TIMEOUT_SECS: u64 = 10;
const SESSION_LINE_PREFIX: &str = "__AEXUS_SESS__:";
const HISTORY_LINE_PREFIX: &str = "__AEXUS_MSG__:";
const ACTIVE_OK_SENTINEL: &str = "__AEXUS_ACTIVE_OK__";
const MAX_REMOTE_HISTORY_BYTES: usize = 6 * 1024 * 1024;
const REMOTE_HISTORY_HEAD_BYTES: usize = 1024 * 1024;
const REMOTE_HISTORY_TAIL_BYTES: usize = 5 * 1024 * 1024;

const REMOTE_ACTIVITY_PY: &[u8] = include_bytes!("remote_activity.py");

const POSIX_REMOTE_PYTHON_STDIN_CMD: &str = "PATH=\"$HOME/.local/bin:$HOME/.pyenv/shims:$HOME/miniconda3/bin:$HOME/anaconda3/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; export PATH; if command -v python3 >/dev/null 2>&1; then exec python3 -; elif command -v python >/dev/null 2>&1; then exec python -; else echo 'python3 not found on remote host' >&2; exit 127; fi";

const POSIX_REMOTE_PYTHON_EXEC_PREFIX: &str = "PATH=\"$HOME/.local/bin:$HOME/.pyenv/shims:$HOME/miniconda3/bin:$HOME/anaconda3/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; export PATH; PY_BIN=\"$(command -v python3 2>/dev/null || command -v python 2>/dev/null)\"; if [ -z \"$PY_BIN\" ]; then echo 'python3 not found on remote host' >&2; exit 127; fi; exec \"$PY_BIN\"";

/// Live running external session snapshot discovered on a remote SSH host,
/// pairing the discovered session metadata with optional live OS process evidence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteLiveSessionActivity {
    pub session: DiscoveredSession,
    pub pid: Option<u32>,
    pub last_activity_at_ms: i64,
}

fn parse_session_json_line(line: &str) -> Option<(DiscoveredSession, Option<u32>)> {
    let json_part = line.trim().strip_prefix(SESSION_LINE_PREFIX)?;
    let val = serde_json::from_str::<Value>(json_part).ok()?;
    let engine_str = val.get("engine").and_then(Value::as_str)?;
    let engine = engine_str.parse::<EngineKind>().ok()?;
    let ext_id = val
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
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
    let pid = val
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .filter(|&p| p > 1);
    Some((
        DiscoveredSession {
            engine,
            external_session_id: ext_id.to_owned(),
            title,
            cwd,
            created_at_ms,
            updated_at_ms,
            source_path,
        },
        pid,
    ))
}

/// Parses `__AEXUS_SESS__:<json>` lines emitted by either the POSIX or Windows discovery script.
pub fn parse_remote_discovery_output(stdout: &str) -> Vec<DiscoveredSession> {
    let mut out: Vec<DiscoveredSession> = Vec::new();
    let mut seen: HashSet<(EngineKind, String)> = HashSet::new();
    for line in stdout.lines() {
        let Some((session, _pid)) = parse_session_json_line(line) else {
            continue;
        };
        if seen.insert((session.engine, session.external_session_id.clone())) {
            out.push(session);
        }
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

/// Parses `__AEXUS_SESS__:<json>` lines emitted by `remote_activity.py` into live activity records.
pub fn parse_remote_active_output(stdout: &str) -> Vec<RemoteLiveSessionActivity> {
    let mut out: Vec<RemoteLiveSessionActivity> = Vec::new();
    let mut seen: HashSet<(EngineKind, String)> = HashSet::new();
    for line in stdout.lines() {
        let Some((session, pid)) = parse_session_json_line(line) else {
            continue;
        };
        if seen.insert((session.engine, session.external_session_id.clone())) {
            let last_activity_at_ms = session.updated_at_ms;
            out.push(RemoteLiveSessionActivity {
                session,
                pid,
                last_activity_at_ms,
            });
        }
    }
    out.sort_by_key(|item| std::cmp::Reverse(item.last_activity_at_ms));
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

async fn run_ssh_capture_once(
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
    cmd.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let mut handle = spawn_in_process_group(&mut cmd)
        .map_err(|e| format!("Failed to spawn ssh for {}: {e}", host.as_str()))?;

    let outcome = tokio::time::timeout(timeout, async {
        if let Some(input) = input
            && let Some(mut stdin) = handle.child.stdin.take()
        {
            // A shell that cannot launch the interpreter may close stdin before sending its error.
            if let Err(err) = stdin.write_all(input).await
                && err.kind() != std::io::ErrorKind::BrokenPipe
            {
                return Err(err);
            }
            drop(stdin);
        }
        handle.wait_with_output().await
    })
    .await;

    let output = match outcome {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => {
            let _ = handle.kill_group(Duration::from_millis(120)).await;
            return Err(format!("Failed to run ssh for {}: {e}", host.as_str()));
        }
        Err(_) => {
            // Cleanly terminate only this local `ssh` client process group (`SIGTERM` -> `SIGKILL` + wait),
            // preserving any daemonized shared `ControlMaster` (`setsid`) multiplex socket!
            let _ = handle.kill_group(Duration::from_millis(120)).await;
            return Err(format!("SSH timeout connecting to {}", host.as_str()));
        }
    };

    let code = output.status.code().unwrap_or(-1);
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Ok((code, output.stdout, stderr))
}

async fn run_ssh_capture(
    host: &HostId,
    host_spec: Option<&HostSpec>,
    remote_command: &str,
    timeout: Duration,
    input: Option<&[u8]>,
) -> Result<(i32, Vec<u8>, String), String> {
    let first = run_ssh_capture_once(host, host_spec, remote_command, timeout, input).await?;
    if first.1.is_empty() && is_ssh_mux_stale_error(first.0, &first.2) {
        reset_ssh_control_master(host, host_spec).await;
        return run_ssh_capture_once(host, host_spec, remote_command, timeout, input).await;
    }
    Ok(first)
}

fn has_active_sentinel(output: &str) -> bool {
    output.lines().any(|line| line.trim() == ACTIVE_OK_SENTINEL)
}

async fn run_windows_remote_activity(
    host: &HostId,
    host_spec: Option<&HostSpec>,
) -> Result<(i32, String, String), String> {
    let (code, stdout, stderr) = run_ssh_capture(
        host,
        host_spec,
        "python -",
        REMOTE_ACTIVITY_TIMEOUT,
        Some(REMOTE_ACTIVITY_PY),
    )
    .await?;
    let out_str = String::from_utf8_lossy(&stdout).into_owned();
    if code == 0 && has_active_sentinel(&out_str) {
        return Ok((code, out_str, stderr));
    }

    let ps = "$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $env:PYTHONIOENCODING='utf-8'; $src=[Console]::In.ReadToEnd(); foreach ($n in @('python','python3','py')) { $c=Get-Command $n -ErrorAction SilentlyContinue; if ($c -and $c.Source -notlike '*WindowsApps*') { if ($n -eq 'py') { $src | & $c.Source -3 - } else { $src | & $c.Source - }; if ($LASTEXITCODE -eq 0) { exit 0 } } }; exit 127";
    let win_cmd = format!(
        "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
        encode_powershell_utf16le_base64(ps)
    );
    let (code2, stdout2, stderr2) = run_ssh_capture(
        host,
        host_spec,
        &win_cmd,
        REMOTE_ACTIVITY_TIMEOUT,
        Some(REMOTE_ACTIVITY_PY),
    )
    .await?;
    let out_str2 = String::from_utf8_lossy(&stdout2).into_owned();
    let final_err = if stderr2.is_empty() { stderr } else { stderr2 };
    Ok((code2, out_str2, final_err))
}

/// Samples live external turns across all 8 coding-agent engines on `host` over a single
/// read-only SSH request using the two-factor criterion (live process/lock ∧ open turn).
pub async fn discover_remote_live_sessions_with_spec(
    host: &HostId,
    host_spec: Option<&HostSpec>,
) -> Result<Vec<RemoteLiveSessionActivity>, String> {
    if host.is_local() {
        return Ok(Vec::new());
    }

    let known_windows = host_spec.is_some_and(|s| matches!(s.os, OsKind::Windows));
    let (code, output, stderr) = if known_windows {
        run_windows_remote_activity(host, host_spec).await?
    } else {
        let (pcode, pstdout, pstderr) = run_ssh_capture(
            host,
            host_spec,
            POSIX_REMOTE_PYTHON_STDIN_CMD,
            REMOTE_ACTIVITY_TIMEOUT,
            Some(REMOTE_ACTIVITY_PY),
        )
        .await?;
        let pout = String::from_utf8_lossy(&pstdout).into_owned();
        if (pcode != 0 || !has_active_sentinel(&pout))
            && host_spec.is_none_or(|s| matches!(s.os, OsKind::Unknown))
            && looks_like_windows_shell_error(&pstderr)
        {
            run_windows_remote_activity(host, host_spec).await?
        } else {
            (pcode, pout, pstderr)
        }
    };

    if code != 0 || !has_active_sentinel(&output) {
        let message = stderr
            .lines()
            .rfind(|line| !line.trim().is_empty())
            .map(str::trim)
            .unwrap_or("No live activity response");
        return Err(message.to_owned());
    }

    Ok(parse_remote_active_output(&output))
}

/// Samples live external turns across all 8 engines on `host`, preserving live OS PID metadata.
pub async fn discover_remote_live_sessions(
    host: &HostSpec,
) -> Result<Vec<RemoteLiveSessionActivity>, String> {
    discover_remote_live_sessions_with_spec(&host.id, Some(host)).await
}

/// Samples live external turns across all 8 engines on `host` using an optional `HostSpec`.
pub async fn discover_remote_active_sessions_with_spec(
    host: &HostId,
    host_spec: Option<&HostSpec>,
) -> Result<Vec<DiscoveredSession>, String> {
    let items = discover_remote_live_sessions_with_spec(host, host_spec).await?;
    Ok(items.into_iter().map(|it| it.session).collect())
}

/// Samples live external turns across all 8 engines on `host`.
pub async fn discover_remote_active_sessions(
    host: &HostSpec,
) -> Result<Vec<DiscoveredSession>, String> {
    discover_remote_active_sessions_with_spec(&host.id, Some(host)).await
}

/// ABI-preserved entry point used by UI host monitoring; delegates to 8-engine live turn sampling.
pub async fn discover_remote_active_codex(
    host: &HostSpec,
) -> Result<Vec<DiscoveredSession>, String> {
    discover_remote_active_sessions(host).await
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
        "{POSIX_REMOTE_PYTHON_EXEC_PREFIX} -c {} {}",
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

async fn load_remote_codex_sqlite_history(
    host: &HostId,
    host_spec: Option<&HostSpec>,
    external_session_id: &str,
    hint_path: Option<&str>,
    is_windows: bool,
) -> Result<Vec<DiscoveredHistoryMessage>, String> {
    let py_codex_hist = r#"
import json, os, sqlite3, sys, urllib.parse
from pathlib import Path
PREFIX = "__AEXUS_MSG__:"
sid = sys.argv[1]
hint = sys.argv[2] if len(sys.argv) > 2 else ""

def extract_txt(c):
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        out = []
        for it in c:
            if isinstance(it, str) and it:
                out.append(it)
            elif isinstance(it, dict):
                t = it.get("text") or it.get("content")
                if isinstance(t, str) and t:
                    out.append(t)
        return "\n".join(out)
    return ""

roots = []
if hint:
    hp = Path(hint)
    if hp.suffix in (".sqlite", ".db") and hp.parent.is_dir():
        roots.append(hp.parent)
    else:
        for anc in hp.parents:
            if anc.name in ("sessions", "archived_sessions") and anc.parent.is_dir():
                roots.append(anc.parent)
                break
for env_k in ("CODEX_SQLITE_HOME", "CODEX_HOME"):
    ev = os.environ.get(env_k)
    if ev and Path(ev).is_dir():
        roots.append(Path(ev))
def_home = Path.home() / ".codex"
if def_home.is_dir():
    roots.append(def_home)

dbs = []
seen = set()
for r in roots:
    try:
        for p in r.glob("thread_history_*.sqlite"):
            sp = str(p)
            if sp in seen:
                continue
            seen.add(sp)
            suf = p.stem[len("thread_history_"):]
            if suf.isdigit():
                dbs.append((int(suf), p))
    except OSError:
        pass
dbs.sort(key=lambda x: x[0], reverse=True)

for _, db_p in dbs:
    con = None
    try:
        try:
            con = sqlite3.connect(db_p.resolve().as_uri() + "?mode=ro", uri=True, timeout=2.0)
            con.execute("PRAGMA query_only = ON")
            con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        except Exception:
            if con is not None:
                try:
                    con.close()
                except Exception:
                    pass
                con = None
            wal_p = Path(str(db_p) + "-wal")
            if wal_p.is_file() and wal_p.stat().st_size > 0:
                raise
            q = urllib.parse.quote(str(db_p), safe="/:\\")
            con = sqlite3.connect(f"file:{q}?mode=ro&immutable=1", uri=True, timeout=2.0)
            con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        rows = con.execute(
            "SELECT item_id, item_type, created_at_ms, item_json FROM thread_items "
            "WHERE thread_id = ? AND item_type IN ('userMessage', 'agentMessage') "
            "ORDER BY rollout_ordinal DESC LIMIT 400",
            (sid,),
        ).fetchall()
        if not rows:
            continue
        rows.reverse()
        for iid, itype, ts_ms, ijson in rows:
            try:
                obj = json.loads(ijson) if isinstance(ijson, str) else {}
            except Exception:
                continue
            role = "user" if itype == "userMessage" else "assistant"
            txt = (obj.get("text") if role == "assistant" and isinstance(obj.get("text"), str) else None) or extract_txt(obj.get("content"))
            if isinstance(txt, str) and txt.strip():
                line = PREFIX + json.dumps({"id": iid, "role": role, "text": txt.strip(), "timestamp_ms": ts_ms or 0}, ensure_ascii=False) + "\n"
                sys.stdout.buffer.write(line.encode("utf-8", "replace"))
        break
    except Exception:
        pass
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass
"#;
    let hint = hint_path.unwrap_or("");
    let cmd = if is_windows {
        let py_esc = py_codex_hist.replace('\'', "''");
        let sid_esc = external_session_id.replace('\'', "''");
        let hint_esc = hint.replace('\'', "''");
        let ps = format!(
            "$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $env:PYTHONIOENCODING='utf-8'; $py=(Get-Command python3 -ErrorAction SilentlyContinue); if (-not $py -or $py.Source -like '*WindowsApps*') {{ $py=(Get-Command python -ErrorAction SilentlyContinue) }}; if ($py) {{ & $py.Source -c '{py_esc}' '{sid_esc}' '{hint_esc}' }}"
        );
        format!(
            "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
            encode_powershell_utf16le_base64(&ps)
        )
    } else {
        format!(
            "{POSIX_REMOTE_PYTHON_EXEC_PREFIX} -c {} {} {}",
            shell_quote(py_codex_hist),
            shell_quote(external_session_id),
            shell_quote(hint)
        )
    };
    let (_code, stdout, _stderr) =
        run_ssh_capture(host, host_spec, &cmd, REMOTE_HISTORY_TIMEOUT, None).await?;
    let text = String::from_utf8_lossy(&stdout);
    Ok(parse_remote_history_lines(&text))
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

    let is_windows = host_spec.is_some_and(|s| matches!(s.os, OsKind::Windows));
    let src_opt = source_path
        .and_then(|p| p.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if engine == EngineKind::Codex
        && src_opt.is_none_or(|s| s.ends_with(".sqlite") || s.ends_with(".db"))
    {
        return load_remote_codex_sqlite_history(
            host,
            host_spec,
            external_session_id,
            src_opt,
            is_windows,
        )
        .await;
    }

    if engine == EngineKind::Antigravity
        && src_opt.is_none_or(|s| {
            s.ends_with(".db")
                || s.ends_with(".db-wal")
                || s.ends_with(".db-shm")
                || s.ends_with(".pb")
        })
    {
        return load_remote_antigravity_sqlite_history(
            host,
            host_spec,
            external_session_id,
            src_opt,
            is_windows,
        )
        .await;
    }

    let Some(src) = src_opt else {
        return Ok(Vec::new());
    };

    if matches!(engine, EngineKind::Opencode | EngineKind::Kilo) {
        let py_sqlite = r#"
import json, os, sqlite3, sys, urllib.parse
from pathlib import Path
PREFIX = "__AEXUS_MSG__:"
db_path, sid = sys.argv[1], sys.argv[2]
con = None
try:
    con = sqlite3.connect(Path(db_path).resolve().as_uri() + "?mode=ro", uri=True, timeout=2.0)
    con.execute("PRAGMA query_only = ON")
    con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
except Exception:
    if con is not None:
        try:
            con.close()
        except Exception:
            pass
        con = None
    wal_p = db_path + "-wal"
    if not os.path.isfile(wal_p) or os.path.getsize(wal_p) == 0:
        qpath = urllib.parse.quote(db_path, safe="/:\\")
        con = sqlite3.connect(f"file:{qpath}?mode=ro&immutable=1", uri=True, timeout=2.0)
        con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
    else:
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
        line = PREFIX + json.dumps({"id": mid, "role": role, "text": txt, "timestamp_ms": tc or 0}, ensure_ascii=False) + "\n"
        sys.stdout.buffer.write(line.encode("utf-8", "replace"))
con.close()
"#;
        let cmd = if is_windows {
            let py_esc = py_sqlite.replace('\'', "''");
            let src_esc = src.replace('\'', "''");
            let sid_esc = external_session_id.replace('\'', "''");
            let ps = format!(
                "$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $env:PYTHONIOENCODING='utf-8'; $py=(Get-Command python3 -ErrorAction SilentlyContinue); if (-not $py -or $py.Source -like '*WindowsApps*') {{ $py=(Get-Command python -ErrorAction SilentlyContinue) }}; if ($py) {{ & $py.Source -c '{py_esc}' '{src_esc}' '{sid_esc}' }}"
            );
            format!(
                "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
                encode_powershell_utf16le_base64(&ps)
            )
        } else {
            format!(
                "{POSIX_REMOTE_PYTHON_EXEC_PREFIX} -c {} {} {}",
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

    if engine == EngineKind::Antigravity
        && src.ends_with(".json")
        && (src.contains("/.gemini/tmp/") || src.contains("\\.gemini\\tmp\\") || src.contains("session-"))
    {
        let py_gem = r#"
import json, sys
from datetime import datetime, timezone
PREFIX = "__AEXUS_MSG__:"
fp = sys.argv[1]
def txt_of(c):
    if isinstance(c, str): return c
    if isinstance(c, list):
        out = []
        for it in c:
            if isinstance(it, str) and it: out.append(it)
            elif isinstance(it, dict):
                t = it.get("text") or it.get("content")
                if isinstance(t, str) and t: out.append(t)
        return "\n".join(out)
    return ""
def ts_of(v):
    if isinstance(v, (int, float)):
        iv = int(v)
        return iv * 1000 if 0 < iv < 10_000_000_000 else max(0, iv)
    if isinstance(v, str) and v.strip():
        s = v.strip()
        try:
            iso = s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None: dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.timestamp() * 1000)
        except Exception:
            return 0
    return 0
try:
    with open(fp, "r", encoding="utf-8", errors="replace") as f:
        doc = json.load(f)
    for idx, m in enumerate(doc.get("messages") or []):
        if not isinstance(m, dict): continue
        mt = (m.get("type") or m.get("role") or "").strip().lower()
        role = "user" if mt == "user" else ("assistant" if mt in ("gemini", "model", "assistant") else None)
        if not role: continue
        t = txt_of(m.get("content")).strip()
        if not t: continue
        mid = str(m.get("id") or f"gem-{idx}")
        line = PREFIX + json.dumps({"id": mid, "role": role, "text": t, "timestamp_ms": ts_of(m.get("timestamp"))}, ensure_ascii=False) + "\n"
        sys.stdout.buffer.write(line.encode("utf-8", "replace"))
except Exception:
    pass
"#;
        let cmd = if is_windows {
            let py_esc = py_gem.replace('\'', "''");
            let src_esc = src.replace('\'', "''");
            let ps = format!(
                "$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $env:PYTHONIOENCODING='utf-8'; $py=(Get-Command python3 -ErrorAction SilentlyContinue); if (-not $py -or $py.Source -like '*WindowsApps*') {{ $py=(Get-Command python -ErrorAction SilentlyContinue) }}; if ($py) {{ & $py.Source -c '{py_esc}' '{src_esc}' }}"
            );
            format!(
                "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
                encode_powershell_utf16le_base64(&ps)
            )
        } else {
            format!(
                "{POSIX_REMOTE_PYTHON_EXEC_PREFIX} -c {} {}",
                shell_quote(py_gem),
                shell_quote(src)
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
            "$ErrorActionPreference='SilentlyContinue'; if (Test-Path -LiteralPath '{escaped}') {{ $fi=[IO.FileInfo]::new('{escaped}'); $out=[Console]::OpenStandardOutput(); if ('{escaped}'.EndsWith('.jsonl') -and $fi.Length -gt {MAX_REMOTE_HISTORY_BYTES}) {{ $fs=[IO.File]::OpenRead('{escaped}'); try {{ $hb=New-Object byte[] {REMOTE_HISTORY_HEAD_BYTES}; $hn=$fs.Read($hb,0,$hb.Length); $hEnd=[Array]::LastIndexOf($hb,[byte]10,$hn-1); if ($hEnd -gt 0) {{ $out.Write($hb,0,$hEnd+1) }}; $fs.Seek(-[long]{REMOTE_HISTORY_TAIL_BYTES},[IO.SeekOrigin]::End) | Out-Null; $tb=New-Object byte[] {REMOTE_HISTORY_TAIL_BYTES}; $tn=$fs.Read($tb,0,$tb.Length); $tStart=[Array]::IndexOf($tb,[byte]10,0,$tn); if ($tStart -ge 0 -and ($tStart+1) -lt $tn) {{ $out.Write($tb,$tStart+1,$tn-$tStart-1) }} }} finally {{ $fs.Dispose() }} }} else {{ $out.Write([IO.File]::ReadAllBytes('{escaped}'), 0, [Math]::Min($fi.Length, {MAX_REMOTE_HISTORY_BYTES})) }} }}"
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
    } else if src.ends_with(".jsonl") {
        let q = shell_quote(src);
        format!(
            "SZ=$(wc -c < {q} 2>/dev/null || echo 0); if [ \"$SZ\" -gt {MAX_REMOTE_HISTORY_BYTES} ] 2>/dev/null; then head -c {REMOTE_HISTORY_HEAD_BYTES} -- {q} | sed '$d'; printf '\\n'; tail -c {REMOTE_HISTORY_TAIL_BYTES} -- {q} | tail -n +2; else cat -- {q}; fi"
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
        if engine == EngineKind::Codex {
            let fallback = load_remote_codex_sqlite_history(
                host,
                host_spec,
                external_session_id,
                Some(src),
                is_windows,
            )
            .await?;
            if !fallback.is_empty() {
                return Ok(fallback);
            }
        } else if engine == EngineKind::Antigravity {
            let fallback = load_remote_antigravity_sqlite_history(
                host,
                host_spec,
                external_session_id,
                Some(src),
                is_windows,
            )
            .await?;
            if !fallback.is_empty() {
                return Ok(fallback);
            }
        }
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
    let parsed = tokio::task::spawn_blocking(move || {
        parse_discovered_history_from_bytes(engine, &ext_id, &stdout)
    })
    .await
    .map_err(|e| format!("parse remote history join error: {e}"))?
    .map_err(|e| format!("parse remote history error: {e}"))?;

    if parsed.is_empty() && engine == EngineKind::Codex {
        let fallback = load_remote_codex_sqlite_history(
            host,
            host_spec,
            external_session_id,
            Some(src),
            is_windows,
        )
        .await?;
        if !fallback.is_empty() {
            return Ok(fallback);
        }
    } else if parsed.is_empty() && engine == EngineKind::Antigravity {
        let fallback = load_remote_antigravity_sqlite_history(
            host,
            host_spec,
            external_session_id,
            Some(src),
            is_windows,
        )
        .await?;
        if !fallback.is_empty() {
            return Ok(fallback);
        }
    }

    Ok(parsed)
}

async fn load_remote_antigravity_sqlite_history(
    host: &HostId,
    host_spec: Option<&HostSpec>,
    external_session_id: &str,
    hint_path: Option<&str>,
    is_windows: bool,
) -> Result<Vec<DiscoveredHistoryMessage>, String> {
    let py_agy_hist = r#"
import json, os, re, sqlite3, sys, urllib.parse
from pathlib import Path
PREFIX = "__AEXUS_MSG__:"
cid = sys.argv[1].strip()
hint = sys.argv[2].strip() if len(sys.argv) > 2 else ""

def open_ro(db_p):
    con = None
    try:
        con = sqlite3.connect(db_p.resolve().as_uri() + "?mode=ro", uri=True, timeout=2.0)
        con.execute("PRAGMA query_only = ON")
        con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        return con
    except Exception:
        if con is not None:
            try: con.close()
            except Exception: pass
        wal_p = Path(str(db_p) + "-wal")
        if wal_p.is_file() and wal_p.stat().st_size > 0:
            return None
        q = urllib.parse.quote(str(db_p), safe="/:\\")
        try:
            con2 = sqlite3.connect(f"file:{q}?mode=ro&immutable=1", uri=True, timeout=2.0)
            con2.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
            return con2
        except Exception:
            return None

def unwrap_user_req(s):
    m = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", s, re.S)
    return m.group(1).strip() if m else s.strip()

def emit_msg(mid, role, text, ts_ms=0):
    t = (text or "").strip()
    if not t:
        return False
    line = PREFIX + json.dumps({"id": str(mid), "role": role, "text": t, "timestamp_ms": int(ts_ms or 0)}, ensure_ascii=False) + "\n"
    sys.stdout.buffer.write(line.encode("utf-8", "replace"))
    return True

homes = []
if hint:
    hp = Path(hint)
    parts = list(hp.parts)
    for marker in ("brain", "conversations"):
        if marker in parts:
            idx = parts.index(marker)
            if idx > 0:
                h_cand = Path(*parts[:idx])
                if h_cand.is_dir():
                    homes.append(h_cand)
            break
home = Path.home()
for rel in (".gemini/antigravity", ".gemini/antigravity-cli", ".gemini/antigravity-ide", ".gemini/gemini"):
    cand = home / rel
    if cand.is_dir() and cand not in homes:
        homes.append(cand)

emitted_any = False
for h in homes:
    logs_dir = h / "brain" / cid / ".system_generated" / "logs"
    for fn in ("transcript_full.jsonl", "transcript.jsonl"):
        lp = logs_dir / fn
        if lp.is_file():
            try:
                with lp.open("rb") as f:
                    for idx, raw in enumerate(f):
                        if b"USER_INPUT" not in raw and b"PLANNER_RESPONSE" not in raw:
                            continue
                        try:
                            ev = json.loads(raw.decode("utf-8", "replace"))
                        except Exception:
                            continue
                        if not isinstance(ev, dict):
                            continue
                        st = ev.get("type")
                        if st == "USER_INPUT" and ev.get("source") == "USER_EXPLICIT" and isinstance(ev.get("content"), str):
                            emitted_any |= emit_msg(f"step-{ev.get('step_index', idx)}", "user", unwrap_user_req(ev["content"]), 0)
                        elif st == "PLANNER_RESPONSE" and isinstance(ev.get("content"), str):
                            emitted_any |= emit_msg(f"step-{ev.get('step_index', idx)}", "assistant", ev["content"], 0)
            except Exception:
                pass
        if emitted_any:
            break
    if emitted_any:
        break

if not emitted_any:
    def _pb_varint(buf, pos):
        val = 0
        shift = 0
        n = len(buf)
        while pos < n and shift < 64:
            b = buf[pos]
            pos += 1
            val |= (b & 0x7F) << shift
            if (b & 0x80) == 0:
                return val, pos
            shift += 7
        return None, n

    def _pb_fields(buf):
        pos = 0
        n = len(buf)
        while pos < n:
            tag, pos = _pb_varint(buf, pos)
            if tag is None or tag == 0:
                break
            fno = tag >> 3
            wt = tag & 7
            if wt == 0:
                v, pos = _pb_varint(buf, pos)
                if v is None:
                    break
                yield fno, wt, v
            elif wt == 1:
                if pos + 8 > n:
                    break
                pos += 8
            elif wt == 2:
                ln, pos = _pb_varint(buf, pos)
                if ln is None or pos + ln > n:
                    break
                yield fno, wt, buf[pos:pos + ln]
                pos += ln
            elif wt == 5:
                if pos + 4 > n:
                    break
                pos += 4
            else:
                break

    def _decode_cortex_step(blob):
        u_txt = None
        a_txt = None
        for fno, wt, val in _pb_fields(blob):
            if wt != 2:
                continue
            if fno == 19:
                d1 = d2 = None
                chunks = []
                for sf, sw, sv in _pb_fields(val):
                    if sw != 2:
                        continue
                    if sf == 1:
                        d1 = sv.decode("utf-8", "ignore").strip()
                    elif sf == 2:
                        d2 = sv.decode("utf-8", "ignore").strip()
                    elif sf == 4:
                        for ssf, ssw, ssv in _pb_fields(sv):
                            if ssf == 1 and ssw == 2:
                                chunks.append(ssv.decode("utf-8", "ignore"))
                u_txt = d2 or d1 or "".join(chunks).strip()
            elif fno == 20:
                r1 = r8 = None
                tcalls = []
                for sf, sw, sv in _pb_fields(val):
                    if sw != 2:
                        continue
                    if sf == 1:
                        r1 = sv.decode("utf-8", "ignore").strip()
                    elif sf == 8:
                        r8 = sv.decode("utf-8", "ignore").strip()
                    elif sf == 7:
                        for ssf, ssw, ssv in _pb_fields(sv):
                            if ssf == 2 and ssw == 2:
                                tn = ssv.decode("utf-8", "ignore").strip()
                                if tn:
                                    tcalls.append(f"`{tn}`")
                body = r8 or r1 or ""
                if tcalls and not body:
                    body = "Tools: " + ", ".join(tcalls)
                a_txt = body
        return u_txt, a_txt

    for h in homes:
        cdb = h / "conversations" / f"{cid}.db"
        if not cdb.is_file():
            continue
        con = open_ro(cdb)
        if con is None:
            continue
        try:
            for idx, payload in con.execute("SELECT idx, step_payload FROM steps ORDER BY idx ASC LIMIT 600"):
                if payload is None:
                    continue
                raw_bytes = bytes(payload) if isinstance(payload, (bytes, bytearray, memoryview)) else str(payload).encode("utf-8", "ignore")
                stripped = raw_bytes.lstrip()
                if stripped.startswith(b"{"):
                    try:
                        obj = json.loads(stripped.decode("utf-8", "replace"))
                    except Exception:
                        obj = None
                    if isinstance(obj, dict):
                        st = obj.get("type")
                        if st == "USER_INPUT" and isinstance(obj.get("content"), str):
                            emitted_any |= emit_msg(f"cstep-{idx}", "user", unwrap_user_req(obj["content"]), 0)
                        elif st == "PLANNER_RESPONSE" and isinstance(obj.get("content"), str):
                            emitted_any |= emit_msg(f"cstep-{idx}", "assistant", obj["content"], 0)
                        continue
                u_txt, a_txt = _decode_cortex_step(raw_bytes)
                if u_txt:
                    emitted_any |= emit_msg(f"cstep-{idx}", "user", unwrap_user_req(u_txt), 0)
                elif a_txt:
                    emitted_any |= emit_msg(f"cstep-{idx}", "assistant", a_txt, 0)
        except Exception:
            pass
        finally:
            try: con.close()
            except Exception: pass
        if emitted_any:
            break

if not emitted_any:
    for h in homes:
        sdb = h / "conversation_summaries.db"
        if not sdb.is_file():
            continue
        con = open_ro(sdb)
        if con is None:
            continue
        try:
            for cidx, ubody, abody in con.execute(
                "SELECT chunk_index, user_body, agent_body FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index ASC",
                (cid,),
            ):
                if isinstance(ubody, str) and ubody.strip():
                    emitted_any |= emit_msg(f"fts-{cidx}-u", "user", unwrap_user_req(ubody), 0)
                if isinstance(abody, str) and abody.strip():
                    emitted_any |= emit_msg(f"fts-{cidx}-a", "assistant", abody, 0)
            if not emitted_any:
                row = con.execute("SELECT preview FROM conversation_summaries WHERE conversation_id = ? LIMIT 1", (cid,)).fetchone()
                if row and isinstance(row[0], str) and row[0].strip():
                    emitted_any |= emit_msg("summary-preview", "user", row[0], 0)
        except Exception:
            pass
        finally:
            try: con.close()
            except Exception: pass
        if emitted_any:
            break
"#;
    let hint = hint_path.unwrap_or("");
    let cmd = if is_windows {
        let py_esc = py_agy_hist.replace('\'', "''");
        let sid_esc = external_session_id.replace('\'', "''");
        let hint_esc = hint.replace('\'', "''");
        let ps = format!(
            "$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $env:PYTHONIOENCODING='utf-8'; $py=(Get-Command python3 -ErrorAction SilentlyContinue); if (-not $py -or $py.Source -like '*WindowsApps*') {{ $py=(Get-Command python -ErrorAction SilentlyContinue) }}; if ($py) {{ & $py.Source -c '{py_esc}' '{sid_esc}' '{hint_esc}' }}"
        );
        format!(
            "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
            encode_powershell_utf16le_base64(&ps)
        )
    } else {
        format!(
            "{POSIX_REMOTE_PYTHON_EXEC_PREFIX} -c {} {} {}",
            shell_quote(py_agy_hist),
            shell_quote(external_session_id),
            shell_quote(hint)
        )
    };
    let (_code, stdout, _stderr) =
        run_ssh_capture(host, host_spec, &cmd, REMOTE_HISTORY_TIMEOUT, None).await?;
    let text = String::from_utf8_lossy(&stdout);
    Ok(parse_remote_history_lines(&text))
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
    fn parse_remote_active_output_extracts_pid_and_deduplicates() {
        let raw = r#"
__AEXUS_SESS__:{"engine":"claude","id":"c-live","title":"Streaming Claude","cwd":"/srv/app","created_at_ms":1000,"updated_at_ms":9000,"source_path":"/srv/.claude/projects/-srv-app/c-live.jsonl","pid":4242}
__AEXUS_SESS__:{"engine":"claude","id":"c-live","title":"Duplicate","cwd":"/srv/app","created_at_ms":1000,"updated_at_ms":8000,"source_path":"","pid":4242}
__AEXUS_SESS__:{"engine":"codex","id":"x-lock","title":"Locked Codex","cwd":"/srv/app","created_at_ms":2000,"updated_at_ms":9500,"source_path":""}
__AEXUS_ACTIVE_OK__
"#;
        let live = parse_remote_active_output(raw);
        assert_eq!(live.len(), 2);
        assert_eq!(live[0].session.engine, EngineKind::Codex);
        assert_eq!(live[0].session.external_session_id, "x-lock");
        assert_eq!(live[0].pid, None);
        assert_eq!(live[0].last_activity_at_ms, 9500);
        assert_eq!(live[1].session.engine, EngineKind::Claude);
        assert_eq!(live[1].session.external_session_id, "c-live");
        assert_eq!(live[1].pid, Some(4242));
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

        // 1. Claude (alpha & beta + sidechain that must be skipped)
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
            claude_a.join("sess-sidechain.jsonl"),
            format!(
                "{{\"type\":\"user\",\"isSidechain\":true,\"sessionId\":\"sess-sidechain\",\"cwd\":{},\"message\":{{\"content\":\"Subagent prompt\"}}}}\n",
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
            .env_remove("CODEX_SQLITE_HOME")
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
        assert!(!parsed.iter().any(|s| s.external_session_id == "sess-b"
            || s.external_session_id == "dsh-sub"
            || s.external_session_id == "sess-sidechain"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn remote_activity_py_enforces_codex_writer_lock_and_inprogress_turn_invariant() {
        let tmp = std::env::temp_dir().join(format!(
            "aexus-remote-act-test-{}",
            uuid::Uuid::new_v4()
        ));
        let codex_dir = tmp.join(".codex");
        let lock_dir = codex_dir.join("thread-writer-locks");
        fs::create_dir_all(&lock_dir).unwrap();

        let active_id = uuid::Uuid::new_v4().to_string();
        let done_id = uuid::Uuid::new_v4().to_string();
        let unlocked_id = uuid::Uuid::new_v4().to_string();

        let state_db = Connection::open(codex_dir.join("state_5.sqlite")).unwrap();
        state_db
            .execute_batch(
                "CREATE TABLE threads (
                    id TEXT PRIMARY KEY,
                    cwd TEXT,
                    title TEXT,
                    rollout_path TEXT,
                    source TEXT,
                    archived INTEGER,
                    name TEXT,
                    created_at INTEGER,
                    updated_at INTEGER,
                    created_at_ms INTEGER,
                    updated_at_ms INTEGER,
                    recency_at_ms INTEGER,
                    attached_thread_parent_id TEXT,
                    preview TEXT
                );",
            )
            .unwrap();
        for (tid, name) in [
            (&active_id, "Active Codex Turn"),
            (&done_id, "Completed Codex Turn"),
            (&unlocked_id, "Unlocked Stale Turn"),
        ] {
            state_db
                .execute(
                    "INSERT INTO threads VALUES (?1, '/srv/work', ?2, '', 'cli', 0, ?2, 1770000, 1770010, 1770000000, 1770010000, 1770010000, NULL, '')",
                    [tid.as_str(), name],
                )
                .unwrap();
        }
        drop(state_db);

        let hist_db = Connection::open(codex_dir.join("thread_history_1.sqlite")).unwrap();
        hist_db
            .execute_batch(
                "CREATE TABLE thread_turns (
                    thread_id TEXT,
                    turn_id TEXT,
                    rollout_ordinal INTEGER,
                    status TEXT
                );",
            )
            .unwrap();
        hist_db
            .execute(
                "INSERT INTO thread_turns VALUES (?1, 't1', 1, 'inProgress')",
                [&active_id],
            )
            .unwrap();
        hist_db
            .execute(
                "INSERT INTO thread_turns VALUES (?1, 't1', 1, 'completed')",
                [&done_id],
            )
            .unwrap();
        hist_db
            .execute(
                "INSERT INTO thread_turns VALUES (?1, 't1', 1, 'inProgress')",
                [&unlocked_id],
            )
            .unwrap();
        drop(hist_db);

        // Hold exclusive flock on active_id and done_id; leave unlocked_id unlocked on disk
        let active_lock = fs::File::create(lock_dir.join(format!("{active_id}.lock"))).unwrap();
        active_lock.try_lock().unwrap();
        let done_lock = fs::File::create(lock_dir.join(format!("{done_id}.lock"))).unwrap();
        done_lock.try_lock().unwrap();
        fs::write(lock_dir.join(format!("{unlocked_id}.lock")), b"").unwrap();

        let script_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("src/discovery/remote_activity.py");
        let out = Command::new("python3")
            .arg(&script_path)
            .env("HOME", &tmp)
            .env("CODEX_HOME", &codex_dir)
            .env_remove("CODEX_SQLITE_HOME")
            .output()
            .expect("python3 remote_activity.py");
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "stderr={}", String::from_utf8_lossy(&out.stderr));
        assert!(has_active_sentinel(&stdout));

        let live = parse_remote_active_output(&stdout);
        assert_eq!(live.len(), 1, "expected ONLY active_id, got: {live:?}");
        assert_eq!(live[0].session.external_session_id, active_id);

        // Drop exclusive flock -> must exit active set immediately even with status='inProgress'
        drop(active_lock);
        let out2 = Command::new("python3")
            .arg(&script_path)
            .env("HOME", &tmp)
            .env("CODEX_HOME", &codex_dir)
            .env_remove("CODEX_SQLITE_HOME")
            .output()
            .expect("python3 remote_activity.py after unlock");
        let live2 = parse_remote_active_output(&String::from_utf8_lossy(&out2.stdout));
        assert!(
            live2.is_empty(),
            "releasing flock must immediately exit active set, got: {live2:?}"
        );

        drop(done_lock);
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

    #[test]
    fn remote_activity_py_classifies_bupt208_daemons_and_rejects_stale_daemon_orphans() {
        let script_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/discovery");
        let py_check = r#"
import json, os, sqlite3, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import remote_activity as ra

# 1. Exact bupt208 resident command lines & noise exclusions
assert "codex" in ra.classify_args_engines([
    "node", "/home/djf/.local/bin/codex", "-c", "features.code_mode_host=true", "app-server", "--listen", "unix://"
])
assert "codex" in ra.classify_args_engines([
    "/home/djf/.npm/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex",
    "-c", "features.code_mode_host=true", "app-server", "--listen", "unix://"
])
assert "claude" in ra.classify_args_engines([
    "node", "--no-warnings", "--import", "/opt/loader.mjs", "/opt/@anthropic-ai/claude-code/cli.js", "--resume", "abc"
])
assert "opencode" in ra.classify_args_engines([
    "/home/djf/.local/bin/opencode", "serve", "--hostname", "127.0.0.1", "--port", "0"
])
assert "cline" in ra.classify_args_engines([
    "/home/djf/.local/share/cline-cli/node_modules/@cline/cli-linux-x64/bin/cline",
    "--cline-hub-daemon", "--cwd", "/home/djf/work", "--port", "25463"
])
assert "cline" in ra.classify_args_engines(["/usr/local/lib/node_modules/cline/bin/.cline"])
assert "kilo" in ra.classify_args_engines(["/usr/local/lib/node_modules/@kilocode/cli/bin/.kilo"])
assert "antigravity" in ra.classify_args_engines(["/Applications/Gemini.app/Contents/Helpers/agy.real"])

# Noise exclusions
assert not ra.classify_args_engines(["node", "/srv/gemini-workspace/dist/cli.js", "serve"])
assert not ra.classify_args_engines(["python3", "/srv/litellm/proxy.py"])
assert not ra.classify_args_engines(["python3", "router.py", "--port", "8080"])
assert not ra.classify_args_engines(["qemu-system-x86_64", "-hda", "codex.img"])
assert not ra.classify_args_engines(["ffmpeg", "-i", "claude.mp4"])
assert not ra.classify_args_engines(["rg", "codex", "/srv/repo"])

# 2. Compound rollout UUID extraction (<thread_uuid>_<fork_uuid>)
primary = "01a2308d-301b-7641-a18d-dc6ded112fdd"
fork = "01a235c4-44d1-7770-8ff8-2a0b7819c0be"
stem = f"rollout-2026-12-02T15-59-44-{primary}_{fork}"
assert ra.extract_rollout_uuid(stem) == primary

# 3. 10-day `opencode serve` daemon must NOT emit 8-day-old abandoned session, MUST emit fresh open session
tmp = Path(sys.argv[2])
oc_db = tmp / "opencode.db"
con = sqlite3.connect(str(oc_db))
con.executescript("""
CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, time_compacting INTEGER, time_archived INTEGER, parent_id TEXT);
CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
""")
now_ms = int(time.time() * 1000)
ten_days_ago = now_ms - 10 * 86_400_000
eight_days_ago = now_ms - 8 * 86_400_000
con.execute("INSERT INTO session VALUES ('stale-oc', 'Stale Orphan', '/srv/a', ?, ?, 0, NULL, NULL)", (eight_days_ago, eight_days_ago))
con.execute("INSERT INTO message VALUES ('m1', 'stale-oc', ?, ?, ?)", (eight_days_ago, eight_days_ago, json.dumps({"role": "user"})))
con.execute("INSERT INTO session VALUES ('fresh-oc', 'Fresh Active', '/srv/b', ?, ?, 0, NULL, NULL)", (now_ms - 5000, now_ms - 1000))
con.execute("INSERT INTO message VALUES ('m2', 'fresh-oc', ?, ?, ?)", (now_ms - 2000, now_ms - 1000, json.dumps({"role": "user"})))
con.commit()
con.close()

emitted = set()
daemon_procs = [{
    "pid": os.getpid(),
    "args": ["/home/djf/.local/bin/opencode", "serve", "--port", "0"],
    "cwd": "/",
    "open_files": {ra.norm_path(str(oc_db), str(tmp))},
    "start_ms": ten_days_ago,
    "session_args": set(),
    "is_daemon": True,
    "is_wrapper": False,
}]
ra.detect_opencode_or_kilo("opencode", [oc_db], daemon_procs, str(tmp), emitted)
assert ("opencode", "fresh-oc") in emitted, f"fresh open turn must be emitted: {emitted}"
assert ("opencode", "stale-oc") not in emitted, f"8-day orphan under daemon must NOT be emitted: {emitted}"

# 4. Cline dead-PID task must NOT fall back to 72-day `--cline-hub-daemon`
cline_dir = tmp / ".cline" / "data" / "sessions" / "dead-task"
cline_dir.mkdir(parents=True, exist_ok=True)
(cline_dir / "dead-task.json").write_text(json.dumps({"pid": 99999999, "cwd": "/srv/c", "title": "Dead CLI"}))
(cline_dir / "dead-task.messages.json").write_text(json.dumps([{"role": "user", "content": "hi"}]))
os.environ["CLINE_DIR"] = str(tmp / ".cline")
emitted_cline = set()
ra.detect_cline(tmp, str(tmp), {"cline": [{
    "pid": os.getpid(),
    "args": ["cline", "--cline-hub-daemon"],
    "cwd": "/srv/c",
    "open_files": set(),
    "start_ms": now_ms - 72 * 86_400_000,
    "session_args": set(),
    "is_daemon": True,
    "is_wrapper": False,
}]}, emitted_cline)
assert not emitted_cline, f"dead task PID must never fall back to hub daemon: {emitted_cline}"
print("PY_CHECKS_PASSED")
"#;
        let tmp = std::env::temp_dir().join(format!(
            "aexus-remote-bupt-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let out = Command::new("python3")
            .arg("-c")
            .arg(py_check)
            .arg(&script_dir)
            .arg(&tmp)
            .output()
            .expect("python3 check");
        let _ = fs::remove_dir_all(&tmp);
        assert!(
            out.status.success(),
            "stdout={}\nstderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(String::from_utf8_lossy(&out.stdout).contains("PY_CHECKS_PASSED"));
    }

    #[test]
    fn posix_discovery_skips_antigravity_sentinel_ghost_and_extracts_compound_codex_uuid() {
        let tmp = std::env::temp_dir().join(format!(
            "aexus-remote-ghost-test-{}",
            uuid::Uuid::new_v4()
        ));
        let proj = tmp.join("repo");
        fs::create_dir_all(&proj).unwrap();
        let proj_str = proj.to_string_lossy().into_owned();

        // Antigravity DB with a 0001-01-01 step_count=0 ghost row + a real row
        let agy_dir = tmp.join(".gemini/antigravity");
        fs::create_dir_all(&agy_dir).unwrap();
        let conn = Connection::open(agy_dir.join("conversation_summaries.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                preview TEXT,
                last_modified_time TEXT,
                workspace_uris TEXT,
                parent_conversation_id TEXT,
                killed INTEGER,
                step_count INTEGER
            );",
        )
        .unwrap();
        let ws_uri = format!("[\"file://{proj_str}\"]");
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('ghost-0001', 'Prefilled Ghost', '', '0001-01-01 00:00:00+00:00', ?1, '', 0, 0)",
            [&ws_uri],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('real-agy', 'Real Cascade', '', '2026-12-03 11:23:42+00:00', ?1, '', 0, 4)",
            [&ws_uri],
        )
        .unwrap();
        drop(conn);

        // Codex rollout with compound `<thread_id>_<fork_id>` filename and no session_meta id
        let codex_sess = tmp.join(".codex/sessions/2026/12/03");
        fs::create_dir_all(&codex_sess).unwrap();
        let primary_id = "01a2308d-301b-7641-a18d-dc6ded112fdd";
        let fork_id = "01a235c4-44d1-7770-8ff8-2a0b7819c0be";
        fs::write(
            codex_sess.join(format!("rollout-2026-12-03T10-00-00-{primary_id}_{fork_id}.jsonl")),
            format!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"cwd\":{}}}}}\n{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"Compound rollout\"}}}}\n",
                serde_json::to_string(&proj_str).unwrap()
            ),
        )
        .unwrap();

        let out = Command::new("python3")
            .env("HOME", &tmp)
            .env_remove("CODEX_HOME")
            .env_remove("CODEX_SQLITE_HOME")
            .env_remove("CLAUDE_CONFIG_DIR")
            .env_remove("DSH_HOME")
            .env_remove("PI_CODING_AGENT_DIR")
            .env_remove("PI_CODING_AGENT_SESSION_DIR")
            .env_remove("CLINE_DIR")
            .env_remove("XDG_DATA_HOME")
            .arg("-c")
            .arg(POSIX_REMOTE_DISCOVERY_PY)
            .arg(&proj_str)
            .output()
            .expect("python3 posix discovery");
        let _ = fs::remove_dir_all(&tmp);
        assert!(out.status.success(), "stderr={}", String::from_utf8_lossy(&out.stderr));
        let parsed = parse_remote_discovery_output(&String::from_utf8_lossy(&out.stdout));
        assert!(
            !parsed.iter().any(|s| s.external_session_id == "ghost-0001"),
            "0001-01-01 empty ghost row must be filtered out: {parsed:?}"
        );
        assert!(parsed.iter().any(|s| s.external_session_id == "real-agy"));
        assert!(
            parsed.iter().any(|s| s.engine == EngineKind::Codex && s.external_session_id == primary_id),
            "compound rollout stem must extract primary thread UUID `{primary_id}`: {parsed:?}"
        );
    }

    #[test]
    fn remote_activity_py_unblocks_exthost_and_covers_antigravity_3_tier_plus_gemini_cli() {
        let script_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/discovery");
        let py_check = r#"
import hashlib, json, os, sqlite3, sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import remote_activity as ra

# 1. Electron Extension Host (>20 args) & Linux remote IDE servers unblocked; generic utility still rejected
mac_exthost = [
    "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)",
    "--type=utility",
    "--utility-sub-type=node.mojom.NodeService",
] + [f"--flag-{i}=1" for i in range(20)] + ["--type=extensionHost"]
eng_mac = ra.classify_args_engines(mac_exthost)
assert "cline" in eng_mac and "kilo" in eng_mac and "claude" in eng_mac, f"mac exthost: {eng_mac}"

for srv in (".vscode-server", ".cursor-server", ".antigravity-server"):
    eng_srv = ra.classify_args_engines([
        f"/home/u/{srv}/cli/servers/Stable-1/server/node",
        f"/home/u/{srv}/cli/servers/Stable-1/server/out/vs/workbench/api/node/extensionHostProcess.js",
        "--type=extensionHost",
    ])
    assert "cline" in eng_srv and "kilo" in eng_srv, f"{srv}: {eng_srv}"

assert not ra.classify_args_engines([
    "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper",
    "--type=utility",
    "--utility-sub-type=audio.mojom.AudioService",
])

# 2. Antigravity 3-tier + Gemini CLI
tmp = Path(sys.argv[2])
agy_root = tmp / ".gemini" / "antigravity"
conv_dir = agy_root / "conversations"
conv_dir.mkdir(parents=True, exist_ok=True)
now_ms = int(time.time() * 1000)

con = sqlite3.connect(str(agy_root / "conversation_summaries.db"))
con.executescript("""
CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT,
    preview TEXT,
    last_modified_time INTEGER,
    last_user_input_time INTEGER,
    workspace_uris TEXT,
    status TEXT,
    not_fully_idle INTEGER,
    parent_conversation_id TEXT,
    killed INTEGER
);
CREATE TABLE conversation_parents (
    conversation_id TEXT,
    parent_conversation_id TEXT
);
""")
con.execute("INSERT INTO conversation_summaries VALUES ('think-95s', 'Deep Thinking', '', ?, ?, '[\"file:///srv/proj\"]', 'CASCADE_RUN_STATUS_IDLE', 1, '', 0)", (now_ms - 95_000, now_ms - 95_000))
con.execute("INSERT INTO conversation_summaries VALUES ('root-p', 'Multi-Hop Root', '', ?, ?, '[\"file:///srv/proj\"]', 'CASCADE_RUN_STATUS_IDLE', 0, '', 0)", (now_ms - 200_000, now_ms - 200_000))
con.execute("INSERT INTO conversation_summaries VALUES ('leaf-c', 'Leaf Sub', '', ?, ?, '[\"file:///srv/proj\"]', 'CASCADE_RUN_STATUS_RUNNING', 1, 'mid-c', 0)", (now_ms - 2_000, now_ms - 2_000))
con.execute("INSERT INTO conversation_parents VALUES ('mid-c', 'root-p')")
con.execute("INSERT INTO conversation_summaries VALUES ('wal-step', 'WAL Ahead', '', ?, ?, '[\"file:///srv/proj\"]', 'CASCADE_RUN_STATUS_IDLE', 0, '', 0)", (now_ms - 60_000, now_ms - 60_000))
con.execute("INSERT INTO conversation_summaries VALUES ('done-idle', 'Done Turn', '', ?, ?, '[\"file:///srv/proj\"]', 'CASCADE_RUN_STATUS_IDLE', 0, '', 0)", (now_ms - 2_000, now_ms - 10_000))
con.commit()
con.close()

c1 = sqlite3.connect(str(conv_dir / "wal-step.db"))
c1.execute("CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER)")
c1.execute("INSERT INTO steps VALUES (1, 2)")
c1.commit()
c1.close()
(conv_dir / "wal-step.db-wal").write_bytes(b"live")

c2 = sqlite3.connect(str(conv_dir / "done-idle.db"))
c2.execute("CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER)")
c2.execute("INSERT INTO steps VALUES (1, 3)")
c2.commit()
c2.close()
(conv_dir / "done-idle.db-wal").write_bytes(b"leftover")

gem_cwd = "/srv/gem-proj"
ghash = hashlib.sha256(gem_cwd.encode()).hexdigest()
gchats = tmp / ".gemini" / "tmp" / ghash / "chats"
gchats.mkdir(parents=True, exist_ok=True)
(tmp / ".gemini" / "tmp" / ghash / ".project_root").write_text(gem_cwd)
(gchats / "session-1.json").write_text(json.dumps({
    "sessionId": "gem-live-1",
    "projectHash": ghash,
    "startTime": now_ms - 5_000,
    "lastUpdated": now_ms - 500,
    "messages": [{"type": "user", "content": "Gemini live prompt"}],
}))

procs = {
    "antigravity": [
        {
            "pid": os.getpid(),
            "args": ["language_server", "--override_ide_name", "antigravity"],
            "cwd": "/srv/proj",
            "open_files": set(),
            "start_ms": now_ms - 300_000,
            "session_args": set(),
            "is_daemon": True,
            "is_wrapper": False,
            "is_gemini_cli": False,
            "is_gemini_cli_only": False,
        },
        {
            "pid": os.getpid(),
            "args": ["gemini"],
            "cwd": gem_cwd,
            "open_files": set(),
            "start_ms": now_ms - 10_000,
            "session_args": set(),
            "is_daemon": False,
            "is_wrapper": False,
            "is_gemini_cli": True,
            "is_gemini_cli_only": True,
        },
    ]
}
emitted = set()
ra.detect_antigravity(tmp, procs, emitted, str(tmp))
ra.detect_gemini_cli(tmp, str(tmp), procs, emitted)
assert ("antigravity", "think-95s") in emitted
assert ("antigravity", "root-p") in emitted
assert ("antigravity", "leaf-c") not in emitted
assert ("antigravity", "wal-step") in emitted
assert ("antigravity", "done-idle") not in emitted
assert ("antigravity", "gem-live-1") in emitted
print("AGY_3_TIER_PASSED")
"#;
        let tmp = std::env::temp_dir().join(format!(
            "aexus-remote-agy3-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let out = Command::new("python3")
            .arg("-B")
            .arg("-c")
            .arg(py_check)
            .arg(&script_dir)
            .arg(&tmp)
            .output()
            .expect("python3 agy 3-tier check");
        let _ = fs::remove_dir_all(&tmp);
        assert!(
            out.status.success(),
            "stdout={}\nstderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(String::from_utf8_lossy(&out.stdout).contains("AGY_3_TIER_PASSED"));
    }
}
