//! Safe single-session permanent disk deletion for all 8 coding agent engines (local & remote SSH)
//! strictly enforcing `cli_session_spec.md` §3.5 guardrails:
//! - NEVER runs `claude purge`
//! - NEVER deletes a project directory or unrelated sibling sessions
//! - ALWAYS validates `external_session_id` against path traversal / glob / whitespace injection
//! - ALWAYS verifies canonical paths remain strictly inside the expected engine store root

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use aexus_contract::{EngineKind, HostSpec, OsKind, SessionSummary};
use anyhow::{Context, Result, anyhow};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command;

use crate::discovery::{augmented_path_env, resolve_binary, subprocess_proxy_env};
use crate::process::{
    HostSpecMap, build_ssh_exec_command_with_spec, encode_powershell_utf16le_base64,
    lookup_host_spec, shell_quote,
};

const DELETE_CMD_TIMEOUT: Duration = Duration::from_secs(10);

/// Result of a surgical single-session permanent deletion.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeDeleteOutcome {
    pub deleted_paths: Vec<String>,
    pub cli_command_used: Option<String>,
    pub remote: bool,
}

/// Configurable engine store directories (defaults to user `$HOME`; overridden in tests for isolation).
#[derive(Debug, Clone)]
pub struct EngineStoreRoots {
    pub claude_projects_dir: PathBuf,
    pub codex_home: PathBuf,
    pub antigravity_homes: Vec<PathBuf>,
    pub opencode_db: PathBuf,
    pub kilo_db: PathBuf,
    pub dsh_home: PathBuf,
    pub cline_data_dir: PathBuf,
    pub pi_sessions_dir: PathBuf,
}

impl EngineStoreRoots {
    pub fn from_env() -> Result<Self> {
        let home = dirs::home_dir().ok_or_else(|| anyhow!("cannot determine home directory"))?;
        Ok(Self {
            claude_projects_dir: std::env::var_os("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".claude"))
                .join("projects"),
            codex_home: std::env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex")),
            antigravity_homes: vec![
                home.join(".gemini").join("antigravity"),
                home.join(".gemini").join("antigravity-cli"),
                home.join(".gemini").join("antigravity-ide"),
            ],
            opencode_db: crate::discovery::local::resolve_opencode_like_db_path(
                &home,
                "opencode",
                "opencode.db",
            ),
            kilo_db: crate::discovery::local::resolve_opencode_like_db_path(
                &home,
                "kilo",
                "kilo.db",
            ),
            dsh_home: std::env::var_os("DSH_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".dsh")),
            cline_data_dir: std::env::var_os("CLINE_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".cline"))
                .join("data"),
            pi_sessions_dir: crate::discovery::local::pi_sessions_dir(&home),
        })
    }
}

/// Strictly validates an external session ID before using it in any file path or CLI delete arg.
pub fn validate_safe_external_id(raw: &str) -> Result<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("refusing permanent delete: external_session_id is empty"));
    }
    if trimmed.len() > 256 {
        return Err(anyhow!("refusing permanent delete: external_session_id exceeds 256 bytes"));
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains("..") {
        return Err(anyhow!("refusing permanent delete: path traversal token in external_session_id"));
    }
    if trimmed.chars().any(|c| {
        matches!(c, '/' | '\\' | '\0' | '*' | '?' | '[' | ']' | '$' | '`' | ';' | '|' | '&')
            || c.is_whitespace()
            || c.is_control()
    }) {
        return Err(anyhow!(
            "refusing permanent delete: unsafe character in external_session_id `{trimmed}`"
        ));
    }
    Ok(trimmed)
}

/// Verifies `candidate` canonicalizes strictly inside `expected_root` (and is NEVER `expected_root` itself).
fn verify_canonical_strictly_inside(candidate: &Path, expected_root: &Path) -> Result<PathBuf> {
    let canon_root = fs::canonicalize(expected_root).with_context(|| {
        format!(
            "expected engine store root does not exist: {}",
            expected_root.display()
        )
    })?;
    let canon_target = fs::canonicalize(candidate)
        .with_context(|| format!("target path does not exist: {}", candidate.display()))?;
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return Err(anyhow!(
            "refusing permanent delete: `{}` escapes expected engine root `{}`",
            canon_target.display(),
            canon_root.display()
        ));
    }
    Ok(canon_target)
}

/// Surgically deletes ONLY the single native session artifact described by `summary`
/// (locally or over SSH using `host_specs`), strictly adhering to `cli_session_spec.md` §3.5.
pub async fn delete_native_session_artifact(
    summary: &SessionSummary,
    host_specs: &HostSpecMap,
) -> Result<NativeDeleteOutcome> {
    let ext_id = summary
        .external_session_id
        .as_deref()
        .ok_or_else(|| anyhow!("cannot delete native artifact: missing external_session_id"))?;
    let ext_id = validate_safe_external_id(ext_id)?;

    if !summary.host.is_local() {
        let spec = lookup_host_spec(host_specs, &summary.host);
        return delete_remote_session_artifact(summary, spec.as_ref(), ext_id).await;
    }

    let roots = EngineStoreRoots::from_env()?;
    let mut outcome = delete_native_session_artifact_local_with_roots(summary, &roots, true).await?;
    if summary.engine == EngineKind::Cline
        && outcome.cli_command_used.is_none()
        && std::env::var_os("CLINE_DIR").is_none()
        && let Some(home) = dirs::home_dir()
    {
        let ext_tasks_root = home
            .join(".aexus-code")
            .join("exthost-storage")
            .join("global")
            .join("saoudrizwan.claude-dev")
            .join("tasks");
        let cand = ext_tasks_root.join(ext_id);
        if cand.is_dir()
            && let Ok(canon) = verify_canonical_strictly_inside(&cand, &ext_tasks_root)
            && canon.file_name().and_then(|s| s.to_str()) == Some(ext_id)
        {
            fs::remove_dir_all(&canon)?;
            outcome
                .deleted_paths
                .push(canon.to_string_lossy().into_owned());
        }
    }
    Ok(outcome)
}

/// Local surgical deletion parameterized by explicit `EngineStoreRoots` (used directly by unit tests
/// with isolated temp fixtures so tests NEVER touch real user home directories).
pub async fn delete_native_session_artifact_local_with_roots(
    summary: &SessionSummary,
    roots: &EngineStoreRoots,
    allow_native_cli: bool,
) -> Result<NativeDeleteOutcome> {
    let ext_id = summary
        .external_session_id
        .as_deref()
        .ok_or_else(|| anyhow!("cannot delete native artifact: missing external_session_id"))?;
    let ext_id = validate_safe_external_id(ext_id)?.to_owned();
    let source_path = summary
        .source_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let mut outcome = NativeDeleteOutcome::default();

    match summary.engine {
        EngineKind::Claude => {
            // NEVER run `claude purge`! Unlink ONLY the single resolved `.jsonl` and its matching
            // `<ext_id>/` subagent directory inside `<claude_projects>/<slug>/`.
            let target = match source_path {
                Some(p) => p,
                None => find_claude_jsonl(&roots.claude_projects_dir, &ext_id)
                    .ok_or_else(|| anyhow!("claude transcript for `{ext_id}` not found"))?,
            };
            let canon = verify_canonical_strictly_inside(&target, &roots.claude_projects_dir)?;
            if !canon.is_file() || canon.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                return Err(anyhow!(
                    "refusing claude delete: target `{}` is not a .jsonl file",
                    canon.display()
                ));
            }
            let parent = canon
                .parent()
                .ok_or_else(|| anyhow!("invalid claude transcript parent"))?;
            fs::remove_file(&canon)?;
            outcome
                .deleted_paths
                .push(canon.to_string_lossy().into_owned());

            // Optional sibling subagent dir strictly named `<ext_id>` inside `<projects>/<slug>`
            let subagent_dir = parent.join(&ext_id);
            if subagent_dir.is_dir()
                && let Ok(canon_sub) =
                    verify_canonical_strictly_inside(&subagent_dir, &roots.claude_projects_dir)
                && canon_sub.file_name().and_then(|s| s.to_str()) == Some(ext_id.as_str())
                && canon_sub != parent
            {
                fs::remove_dir_all(&canon_sub)?;
                outcome
                    .deleted_paths
                    .push(canon_sub.to_string_lossy().into_owned());
            }
        }

        EngineKind::Codex => {
            if allow_native_cli
                && try_run_native_delete_cli("codex", &["delete", &ext_id]).await.is_ok()
            {
                outcome.cli_command_used = Some(format!("codex delete {ext_id}"));
                return Ok(outcome);
            }
            let sessions_dir = roots.codex_home.join("sessions");
            let archived_dir = roots.codex_home.join("archived_sessions");
            let candidate = source_path
                .or_else(|| find_codex_rollout(&sessions_dir, &ext_id))
                .or_else(|| find_codex_rollout(&archived_dir, &ext_id));
            if let Some(target) = candidate {
                let canon = verify_canonical_strictly_inside(&target, &sessions_dir)
                    .or_else(|_| verify_canonical_strictly_inside(&target, &archived_dir))?;
                if !canon.is_file() || canon.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                    return Err(anyhow!("refusing codex delete: not a .jsonl rollout"));
                }
                fs::remove_file(&canon)?;
                outcome
                    .deleted_paths
                    .push(canon.to_string_lossy().into_owned());
            }
            let index_path = roots.codex_home.join("session_index.jsonl");
            if index_path.is_file() && filter_codex_index_atomically(&index_path, &ext_id)? {
                outcome
                    .deleted_paths
                    .push(format!("{}#id={ext_id}", index_path.display()));
            }
        }

        EngineKind::Antigravity => {
            if allow_native_cli
                && try_run_native_delete_cli("agy", &["conversations", "clean", "--yes", &ext_id])
                    .await
                    .is_ok()
            {
                outcome.cli_command_used = Some(format!("agy conversations clean --yes {ext_id}"));
                return Ok(outcome);
            }
            for home in &roots.antigravity_homes {
                let brain_root = home.join("brain");
                let conv_dir = brain_root.join(&ext_id);
                if conv_dir.is_dir() {
                    let canon = verify_canonical_strictly_inside(&conv_dir, &brain_root)?;
                    if canon.file_name().and_then(|s| s.to_str()) == Some(ext_id.as_str()) {
                        fs::remove_dir_all(&canon)?;
                        outcome
                            .deleted_paths
                            .push(canon.to_string_lossy().into_owned());
                    }
                }
                let db_path = home.join("conversation_summaries.db");
                if db_path.is_file() && delete_antigravity_db_row(&db_path, &ext_id)? {
                    outcome
                        .deleted_paths
                        .push(format!("{}#id={ext_id}", db_path.display()));
                }
            }
        }

        EngineKind::Opencode => {
            if allow_native_cli
                && try_run_native_delete_cli("opencode", &["session", "delete", &ext_id])
                    .await
                    .is_ok()
            {
                outcome.cli_command_used = Some(format!("opencode session delete {ext_id}"));
                return Ok(outcome);
            }
            if roots.opencode_db.is_file()
                && delete_opencode_like_db_row(&roots.opencode_db, &ext_id)?
            {
                outcome
                    .deleted_paths
                    .push(format!("{}#id={ext_id}", roots.opencode_db.display()));
            }
        }

        EngineKind::Kilo => {
            if allow_native_cli
                && try_run_native_delete_cli("kilo", &["session", "delete", &ext_id])
                    .await
                    .is_ok()
            {
                outcome.cli_command_used = Some(format!("kilo session delete {ext_id}"));
                return Ok(outcome);
            }
            if roots.kilo_db.is_file() && delete_opencode_like_db_row(&roots.kilo_db, &ext_id)? {
                outcome
                    .deleted_paths
                    .push(format!("{}#id={ext_id}", roots.kilo_db.display()));
            }
        }

        EngineKind::Dsh => {
            let projcache_dir = roots
                .dsh_home
                .join("storages")
                .join("session_projcache")
                .join("sessions");
            let json_path = projcache_dir.join(format!("{ext_id}.json"));
            if json_path.is_file() {
                let canon = verify_canonical_strictly_inside(&json_path, &projcache_dir)?;
                fs::remove_file(&canon)?;
                outcome
                    .deleted_paths
                    .push(canon.to_string_lossy().into_owned());
            }
            let sessions_root = roots.dsh_home.join("sessions");
            if sessions_root.is_dir()
                && let Ok(ws_entries) = fs::read_dir(&sessions_root)
            {
                for ws in ws_entries.flatten() {
                    let cand = ws.path().join(&ext_id);
                    if cand.is_dir() {
                        let canon = verify_canonical_strictly_inside(&cand, &sessions_root)?;
                        if canon.file_name().and_then(|s| s.to_str()) == Some(ext_id.as_str()) {
                            fs::remove_dir_all(&canon)?;
                            outcome
                                .deleted_paths
                                .push(canon.to_string_lossy().into_owned());
                        }
                    }
                }
            }
        }

        EngineKind::Cline => {
            if allow_native_cli
                && try_run_native_delete_cli("cline", &["history", "delete", "--session-id", &ext_id])
                    .await
                    .is_ok()
            {
                outcome.cli_command_used =
                    Some(format!("cline history delete --session-id {ext_id}"));
                return Ok(outcome);
            }
            for sub in ["sessions", "tasks"] {
                let root = roots.cline_data_dir.join(sub);
                let cand = root.join(&ext_id);
                if cand.is_dir() {
                    let canon = verify_canonical_strictly_inside(&cand, &root)?;
                    if canon.file_name().and_then(|s| s.to_str()) == Some(ext_id.as_str()) {
                        fs::remove_dir_all(&canon)?;
                        outcome
                            .deleted_paths
                            .push(canon.to_string_lossy().into_owned());
                    }
                }
                for suffix in [".json", ".messages.json"] {
                    let f = root.join(format!("{ext_id}{suffix}"));
                    if f.is_file() {
                        let canon = verify_canonical_strictly_inside(&f, &root)?;
                        fs::remove_file(&canon)?;
                        outcome
                            .deleted_paths
                            .push(canon.to_string_lossy().into_owned());
                    }
                }
            }
        }

        EngineKind::Pi => {
            let target = match source_path {
                Some(p) => p,
                None => find_pi_jsonl(&roots.pi_sessions_dir, &ext_id)
                    .ok_or_else(|| anyhow!("pi transcript for `{ext_id}` not found"))?,
            };
            let canon = verify_canonical_strictly_inside(&target, &roots.pi_sessions_dir)?;
            if !canon.is_file() || canon.extension().and_then(|s| s.to_str()) != Some("jsonl") {
                return Err(anyhow!(
                    "refusing pi delete: target `{}` is not a .jsonl file",
                    canon.display()
                ));
            }
            fs::remove_file(&canon)?;
            outcome
                .deleted_paths
                .push(canon.to_string_lossy().into_owned());
        }
    }

    Ok(outcome)
}

async fn try_run_native_delete_cli(binary: &str, args: &[&str]) -> Result<()> {
    let bin_path =
        resolve_binary(binary).ok_or_else(|| anyhow!("binary `{binary}` not found in PATH"))?;
    let mut cmd = Command::new(bin_path);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env_remove("CLAUDECODE")
        .env("PATH", augmented_path_env())
        .env("CI", "1")
        .env("NO_COLOR", "1");
    for (k, v) in subprocess_proxy_env() {
        cmd.env(k, v);
    }
    let out = tokio::time::timeout(DELETE_CMD_TIMEOUT, cmd.output())
        .await
        .map_err(|_| anyhow!("`{binary}` delete timed out"))??;
    if out.status.success() {
        Ok(())
    } else {
        Err(anyhow!(
            "`{binary}` delete exited {}: {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

fn find_claude_jsonl(projects_dir: &Path, ext_id: &str) -> Option<PathBuf> {
    let target_name = format!("{ext_id}.jsonl");
    for entry in fs::read_dir(projects_dir).ok()?.flatten() {
        let cand = entry.path().join(&target_name);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn find_codex_rollout(dir: &Path, ext_id: &str) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }
    let exact = format!("{ext_id}.jsonl");
    let dash_suffix = format!("-{ext_id}.jsonl");
    let under_suffix = format!("_{ext_id}.jsonl");
    let mut stack = vec![dir.to_path_buf()];
    while let Some(curr) = stack.pop() {
        let Ok(entries) = fs::read_dir(&curr) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if let Some(name) = p.file_name().and_then(|s| s.to_str())
                && (name == exact || name.ends_with(&dash_suffix) || name.ends_with(&under_suffix))
            {
                return Some(p);
            }
        }
    }
    None
}

fn find_pi_jsonl(sessions_dir: &Path, ext_id: &str) -> Option<PathBuf> {
    if !sessions_dir.is_dir() {
        return None;
    }
    let exact = format!("{ext_id}.jsonl");
    let suffix = format!("_{ext_id}.jsonl");
    for ws in fs::read_dir(sessions_dir).ok()?.flatten() {
        let Ok(files) = fs::read_dir(ws.path()) else {
            continue;
        };
        for f in files.flatten() {
            let p = f.path();
            if let Some(name) = p.file_name().and_then(|s| s.to_str())
                && (name == exact || name.ends_with(&suffix))
                && p.is_file()
            {
                return Some(p);
            }
        }
    }
    None
}

fn filter_codex_index_atomically(index_path: &Path, ext_id: &str) -> Result<bool> {
    let raw = fs::read_to_string(index_path)?;
    let mut kept = Vec::new();
    let mut removed_any = false;
    for line in raw.lines() {
        let matches_id = serde_json::from_str::<Value>(line)
            .ok()
            .and_then(|v| v.get("id").and_then(Value::as_str).map(|s| s == ext_id))
            .unwrap_or(false);
        if matches_id {
            removed_any = true;
        } else if !line.trim().is_empty() {
            kept.push(line);
        }
    }
    if !removed_any {
        return Ok(false);
    }
    let tmp = index_path.with_extension(format!("jsonl.tmp.{}", uuid::Uuid::new_v4()));
    let mut body = kept.join("\n");
    if !body.is_empty() {
        body.push('\n');
    }
    fs::write(&tmp, body)?;
    fs::rename(&tmp, index_path)?;
    Ok(true)
}

fn delete_opencode_like_db_row(db_path: &Path, ext_id: &str) -> Result<bool> {
    let mut conn = Connection::open(db_path)?;
    let _ = conn.busy_timeout(Duration::from_secs(2));
    let tx = conn.transaction()?;
    let _ = tx.execute(
        "DELETE FROM part WHERE message_id IN (SELECT id FROM message WHERE session_id = ?1)",
        [ext_id],
    );
    let _ = tx.execute("DELETE FROM message WHERE session_id = ?1", [ext_id]);
    let affected = tx.execute("DELETE FROM session WHERE id = ?1", [ext_id])?;
    tx.commit()?;
    Ok(affected > 0)
}

fn delete_antigravity_db_row(db_path: &Path, ext_id: &str) -> Result<bool> {
    let mut conn = Connection::open(db_path)?;
    let _ = conn.busy_timeout(Duration::from_secs(2));
    let tx = conn.transaction()?;
    let _ = tx.execute(
        "DELETE FROM conversations_fts WHERE conversation_id = ?1",
        [ext_id],
    );
    let affected = tx.execute(
        "DELETE FROM conversation_summaries WHERE conversation_id = ?1",
        [ext_id],
    )?;
    tx.commit()?;
    Ok(affected > 0)
}

async fn delete_remote_session_artifact(
    summary: &SessionSummary,
    host_spec: Option<&HostSpec>,
    ext_id: &str,
) -> Result<NativeDeleteOutcome> {
    let is_windows = host_spec.is_some_and(|s| matches!(s.os, OsKind::Windows));
    let src = summary.source_path.as_deref().unwrap_or("");
    let remote_cmd = if is_windows {
        let ps = format!(
            "$ErrorActionPreference='Stop'; $eng='{}'; $id='{}'; $src='{}'; \
             if ($eng -eq 'codex') {{ codex delete $id }} \
             elseif ($eng -eq 'antigravity') {{ agy conversations clean --yes $id }} \
             elseif ($eng -eq 'opencode') {{ $env:CI='1'; opencode session delete $id }} \
             elseif ($eng -eq 'kilo') {{ $env:CI='1'; kilo session delete $id }} \
             elseif ($eng -eq 'cline') {{ cline history delete --session-id $id }} \
             elseif ($src -and (Test-Path -LiteralPath $src) -and $src.EndsWith('.jsonl')) {{ \
               $r = (Resolve-Path -LiteralPath $src).Path; \
               $cr = if ($env:CLAUDE_CONFIG_DIR) {{ Join-Path $env:CLAUDE_CONFIG_DIR 'projects' }} else {{ Join-Path $HOME '.claude\\projects' }}; \
               $pr = if ($env:PI_CODING_AGENT_DIR) {{ Join-Path $env:PI_CODING_AGENT_DIR 'sessions' }} else {{ Join-Path $HOME '.pi\\agent\\sessions' }}; \
               $root = if ($eng -eq 'claude') {{ $cr }} else {{ $pr }}; \
               if ((Test-Path -LiteralPath $root) -and $r.StartsWith((Resolve-Path -LiteralPath $root).Path + '\\', [System.StringComparison]::OrdinalIgnoreCase)) {{ Remove-Item -LiteralPath $r -Force }} else {{ throw 'path escapes engine store root' }} \
             }}",
            summary.engine.as_str(),
            ext_id.replace('\'', "''"),
            src.replace('\'', "''"),
        );
        format!(
            "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}",
            encode_powershell_utf16le_base64(&ps)
        )
    } else {
        const REMOTE_DELETE_PY: &str = r#"
import glob, os, shutil, sqlite3, subprocess, sys
eng, ext_id, src = sys.argv[1], sys.argv[2], sys.argv[3]
if not ext_id or "/" in ext_id or "\\" in ext_id or ".." in ext_id:
    sys.exit("invalid external_session_id")
home = os.path.expanduser("~")
def inside(p, root):
    rp, rr = os.path.realpath(p), os.path.realpath(root)
    return rp != rr and rp.startswith(rr + os.sep)
def run_opt(argv, extra_env=None):
    try:
        env = {**os.environ, **(extra_env or {})}
        return subprocess.run(argv, env=env).returncode == 0
    except Exception:
        return False
if eng == "claude":
    root = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home, ".claude"), "projects")
    target = src if (src and os.path.isfile(src)) else ""
    if not target and os.path.isdir(root):
        for d in os.listdir(root):
            cand = os.path.join(root, d, ext_id + ".jsonl")
            if os.path.isfile(cand):
                target = cand; break
    if target and target.endswith(".jsonl") and inside(target, root):
        os.remove(target)
        sub = os.path.join(os.path.dirname(target), ext_id)
        if os.path.isdir(sub) and inside(sub, root):
            shutil.rmtree(sub)
elif eng == "codex":
    if not run_opt(["codex", "delete", ext_id]):
        ch = os.environ.get("CODEX_HOME") or os.path.join(home, ".codex")
        if src and os.path.isfile(src) and src.endswith(".jsonl") and (inside(src, os.path.join(ch, "sessions")) or inside(src, os.path.join(ch, "archived_sessions"))):
            os.remove(src)
elif eng == "antigravity":
    if not run_opt(["agy", "conversations", "clean", "--yes", ext_id]):
        for rel in (".gemini/antigravity", ".gemini/antigravity-cli", ".gemini/antigravity-ide"):
            ar = os.path.join(home, rel)
            br = os.path.join(ar, "brain")
            cd = os.path.join(br, ext_id)
            if os.path.isdir(cd) and inside(cd, br): shutil.rmtree(cd)
            dbp = os.path.join(ar, "conversation_summaries.db")
            if os.path.isfile(dbp):
                try:
                    con = sqlite3.connect(dbp, timeout=2.0)
                    con.execute("DELETE FROM conversations_fts WHERE conversation_id = ?", (ext_id,))
                    con.execute("DELETE FROM conversation_summaries WHERE conversation_id = ?", (ext_id,))
                    con.commit(); con.close()
                except Exception: pass
elif eng == "opencode":
    if not run_opt(["opencode", "session", "delete", ext_id], {"CI": "1"}):
        sys.exit("opencode delete failed")
elif eng == "kilo":
    if not run_opt(["kilo", "session", "delete", ext_id], {"CI": "1"}):
        sys.exit("kilo delete failed")
elif eng == "dsh":
    dh = os.environ.get("DSH_HOME") or os.path.join(home, ".dsh")
    pc = os.path.join(dh, "storages", "session_projcache", "sessions")
    jf = os.path.join(pc, ext_id + ".json")
    if os.path.isfile(jf) and inside(jf, pc): os.remove(jf)
    sr = os.path.join(dh, "sessions")
    if os.path.isdir(sr):
        for ws in os.listdir(sr):
            sd = os.path.join(sr, ws, ext_id)
            if os.path.isdir(sd) and inside(sd, sr): shutil.rmtree(sd)
elif eng == "cline":
    if not run_opt(["cline", "history", "delete", "--session-id", ext_id]):
        cd = os.path.join(os.environ.get("CLINE_DIR") or os.path.join(home, ".cline"), "data")
        roots = [os.path.join(cd, "sessions"), os.path.join(cd, "tasks")]
        if not os.environ.get("CLINE_DIR"):
            roots.append(os.path.join(home, ".aexus-code/exthost-storage/global/saoudrizwan.claude-dev/tasks"))
            roots.append(os.path.join(home, ".config/Code/User/globalStorage/saoudrizwan.claude-dev/tasks"))
        for root in roots:
            if not os.path.isdir(root): continue
            d = os.path.join(root, ext_id)
            if os.path.isdir(d) and inside(d, root): shutil.rmtree(d)
            for sfx in (".json", ".messages.json"):
                fp = os.path.join(root, ext_id + sfx)
                if os.path.isfile(fp) and inside(fp, root): os.remove(fp)
elif eng == "pi":
    root = os.environ.get("PI_CODING_AGENT_SESSION_DIR") or os.path.join(os.environ.get("PI_CODING_AGENT_DIR") or os.path.join(home, ".pi/agent"), "sessions")
    target = src if (src and os.path.isfile(src)) else ""
    if not target and os.path.isdir(root):
        for ws in os.listdir(root):
            wd = os.path.join(root, ws)
            if not os.path.isdir(wd): continue
            for fn in os.listdir(wd):
                if fn == ext_id + ".jsonl" or fn.endswith("_" + ext_id + ".jsonl"):
                    target = os.path.join(wd, fn); break
            if target: break
    if target and target.endswith(".jsonl") and inside(target, root):
        os.remove(target)
"#;
        format!(
            "python3 -c {} {} {} {}",
            shell_quote(REMOTE_DELETE_PY),
            shell_quote(summary.engine.as_str()),
            shell_quote(ext_id),
            shell_quote(src),
        )
    };

    let mut cmd = build_ssh_exec_command_with_spec(&summary.host, host_spec, &remote_cmd, 10);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(15), cmd.output())
        .await
        .map_err(|_| anyhow!("SSH timeout deleting remote session on {}", summary.host))?
        .with_context(|| format!("failed to spawn ssh for remote delete on {}", summary.host))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(anyhow!(
            "remote permanent delete failed on {} (exit {}): {}",
            summary.host,
            out.status,
            stderr.trim()
        ));
    }
    Ok(NativeDeleteOutcome {
        deleted_paths: if src.is_empty() {
            vec![]
        } else {
            vec![src.to_owned()]
        },
        cli_command_used: Some(format!("ssh:{}", summary.engine.as_str())),
        remote: true,
    })
}
