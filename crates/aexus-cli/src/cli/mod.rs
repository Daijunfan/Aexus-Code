pub mod args;
mod args_runtime;
pub mod dispatch;
mod dispatch_helpers;
mod dispatch_runtime;
pub mod dsh_tui;
pub mod format;
mod format_tables;

use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use aexus_contract::{IpcCommand, ResourceId, SessionId, TerminalId, default_ipc_socket_path};
use anyhow::{Result, anyhow};
use serde_json::{Value, json};

use crate::ipc::{IpcClient, IpcServer};
use crate::runtime::{AexusRuntime, RuntimeUiEvent};

pub use args::{
    AppCommand, CenterViewArg, Cli, DiagCommand, DiffScopeArg, EditorCommand, EditorFsCommand,
    EngineCommand, HostCommand, InternalCommand, ModeArg, MultibufferCommand, PanelActionArg,
    PanelArg, ReviewCommand, SessionCommand, SurfaceCommand, TerminalCommand, TerminalGridCommand,
    ThemeArg, ToggleStateArg, TopCommand, WorkspaceCommand,
};
pub use dispatch::{build_ipc_command, encode_terminal_keys, parse_excerpt_slice, parse_resource};
pub use dsh_tui::{DshTuiOptions, build_acp_request, extract_acp_text_delta, run_dsh_tui};
pub use format::format_output;

/// Deterministic CLI process exit codes per `cli_session_spec.md` §6.1.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum ExitCode {
    Ok = 0,
    RuntimeError = 1,
    Usage = 2,
    NotFound = 3,
    IpcUnavailable = 4,
    Timeout = 5,
}

/// Structured CLI error carrying an explicit exit code and machine-readable error code.
#[derive(Debug)]
pub struct CliError {
    pub exit_code: ExitCode,
    pub code: &'static str,
    pub message: String,
}

impl CliError {
    pub fn new(exit_code: ExitCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            exit_code,
            code,
            message: message.into(),
        }
    }

    pub fn usage(message: impl Into<String>) -> Self {
        Self::new(ExitCode::Usage, "usage_error", message)
    }

    pub fn ipc_unavailable(message: impl Into<String>) -> Self {
        Self::new(ExitCode::IpcUnavailable, "ipc_unavailable", message)
    }
}

impl fmt::Display for CliError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CliError {}

/// Classifies any `anyhow::Error` returned by [`run_cli`] into a deterministic `(ExitCode, code)`.
pub fn classify_error(err: &anyhow::Error) -> (ExitCode, &'static str) {
    if let Some(cli_err) = err.downcast_ref::<CliError>() {
        return (cli_err.exit_code, cli_err.code);
    }
    let lower = err.to_string().to_ascii_lowercase();
    if lower.contains("ipc socket")
        || lower.contains("ipc server")
        || lower.contains("failed to connect to ipc")
        || lower.contains("named pipe")
    {
        (ExitCode::IpcUnavailable, "ipc_unavailable")
    } else if lower.contains("not found") || lower.contains("disappeared") {
        (ExitCode::NotFound, "not_found")
    } else if lower.contains("timed out") || lower.contains("timeout") {
        (ExitCode::Timeout, "timeout")
    } else if lower.contains("invalid ")
        || lower.contains("requires ")
        || lower.contains("refusing to delete")
        || lower.contains("unknown subcommand")
    {
        (ExitCode::Usage, "usage_error")
    } else {
        (ExitCode::RuntimeError, "runtime_error")
    }
}

/// Top-level CLI runner:
/// - Handles `internal dsh-tui` and `app daemon` / `daemon` directly.
/// - Connects to live IPC server unless `--standalone` (or `--db` without `--socket`/`--ipc-only`).
/// - Fails fast with exit code `4` when `--ipc-only` or explicit `--socket` is not listening.
/// - Otherwise boots an in-process headless [`AexusRuntime`].
pub async fn run_cli(cli: Cli) -> Result<()> {
    // 1. Built-in `internal dsh-tui` bridge runs directly in stdio.
    if let TopCommand::Internal {
        command:
            InternalCommand::DshTui {
                cwd,
                session_id,
                model,
                effort,
                mode,
            },
    } = &cli.command
    {
        return run_dsh_tui(DshTuiOptions {
            cwd: cwd.clone(),
            session_id: session_id.clone(),
            model: model.clone(),
            effort: effort.clone(),
            mode: mode.clone(),
        })
        .await;
    }

    let explicit_socket = cli.socket.is_some();
    let socket_path = cli
        .socket
        .clone()
        .unwrap_or_else(default_ipc_socket_path);

    // 2. Pure headless IPC daemon (`aexus-code daemon` / `aexus-code app daemon`).
    if matches!(
        cli.command,
        TopCommand::Daemon
            | TopCommand::App {
                command: AppCommand::Daemon
            }
    ) {
        return run_daemon(cli.db.clone(), socket_path, cli.json).await;
    }

    let use_ipc = if cli.standalone || (cli.db.is_some() && !explicit_socket && !cli.ipc_only) {
        false
    } else if IpcClient::is_alive(&socket_path).await {
        true
    } else if explicit_socket || cli.ipc_only {
        return Err(CliError::ipc_unavailable(format!(
            "IPC socket '{socket_path}' is not listening (pass --standalone to run headless)"
        ))
        .into());
    } else {
        false
    };

    // 3. Push-based NDJSON streaming (`session stream`).
    if let TopCommand::Session {
        command:
            SessionCommand::Stream {
                id,
                since,
                timeout_secs,
            },
    } = &cli.command
    {
        if use_ipc {
            let sid = SessionId::new(id.clone());
            let json_mode = cli.json;
            IpcClient::stream_session_events(&socket_path, sid, *since, *timeout_secs, |ev| {
                if json_mode {
                    if let Ok(line) = serde_json::to_string(ev) {
                        safe_println(&line);
                    }
                } else {
                    safe_println(&format!("[#{}] {:?}", ev.seq, ev.kind));
                }
            })
            .await?;
            return Ok(());
        } else {
            let runtime = AexusRuntime::boot_with_options(
                cli.db.clone(),
                PathBuf::from(&socket_path),
                tokio::runtime::Handle::current(),
            )?;
            let cmd = IpcCommand::SessionEvents {
                session_id: SessionId::new(id.clone()),
                since_seq: *since,
                limit: None,
            };
            let val = runtime
                .execute(cmd.clone())
                .await
                .map_err(|e| anyhow!("{e}"))?;
            safe_println(&format_output(Some(&cmd), &val, cli.json));
            return Ok(());
        }
    }

    // 4. Multi-target positional open (`aexus-code dir1 file.rs:42:10`).
    if let TopCommand::Open(args) = &cli.command
        && args.len() > 1
    {
        let mut results = Vec::with_capacity(args.len());
        let runtime = if use_ipc {
            None
        } else {
            Some(AexusRuntime::boot_with_options(
                cli.db.clone(),
                PathBuf::from(&socket_path),
                tokio::runtime::Handle::current(),
            )?)
        };
        for arg in args {
            let cmd = dispatch::build_open_target_command(arg)?;
            let val = if use_ipc {
                send_ipc_checked(&socket_path, cmd).await?
            } else {
                runtime
                    .as_ref()
                    .unwrap()
                    .execute(cmd)
                    .await
                    .map_err(|e| anyhow!("{e}"))?
            };
            results.push(val);
        }
        let arr = Value::Array(results);
        safe_println(&format_output(None, &arr, cli.json));
        return Ok(());
    }

    let mut ipc_cmd = build_ipc_command(&cli.command)?;

    let value = if use_ipc {
        if let Some(ws_selector) = workspace_selector_override(&cli.command) {
            let ws_resp = IpcClient::send(&socket_path, IpcCommand::WorkspaceList).await?;
            if ws_resp.ok
                && let Some(root) = match_workspace_root(&ws_resp.data, ws_selector)
            {
                apply_workspace_root_override(&mut ipc_cmd, root);
            }
        }
        let data = send_ipc_checked(&socket_path, ipc_cmd.clone()).await?;
        run_post_actions_ipc(&socket_path, &cli.command, &data).await?
    } else {
        let runtime = AexusRuntime::boot_with_options(
            cli.db.clone(),
            PathBuf::from(&socket_path),
            tokio::runtime::Handle::current(),
        )?;
        execute_cli_with_runtime(&cli, &runtime).await?
    };

    safe_println(&format_output(Some(&ipc_cmd), &value, cli.json));
    Ok(())
}

/// Executes a parsed [`Cli`] directly against a provided [`AexusRuntime`] (ideal for tests and
/// embedded headless execution).
pub async fn execute_cli_with_runtime(cli: &Cli, runtime: &AexusRuntime) -> Result<Value> {
    let mut ipc_cmd = build_ipc_command(&cli.command)?;
    if let Some(ws_selector) = workspace_selector_override(&cli.command)
        && let Ok(ws_list) = runtime.execute(IpcCommand::WorkspaceList).await
        && let Some(root) = match_workspace_root(&ws_list, ws_selector)
    {
        apply_workspace_root_override(&mut ipc_cmd, root);
    }
    let value = runtime
        .execute(ipc_cmd)
        .await
        .map_err(|e| anyhow!("{e}"))?;

    run_post_actions_runtime(runtime, &cli.command, value).await
}

async fn run_post_actions_ipc(socket_path: &str, cmd: &TopCommand, data: &Value) -> Result<Value> {
    if let TopCommand::Terminal {
        command: TerminalCommand::New { cmd: Some(init_cmd), .. },
    } = cmd
        && let Some(term_id) = data.get("id").and_then(Value::as_str)
    {
        let _ = IpcClient::send(
            socket_path,
            IpcCommand::TerminalWrite {
                terminal_id: TerminalId::new(term_id),
                data: format!("{init_cmd}\n"),
            },
        )
        .await;
    }

    if let TopCommand::Session {
        command:
            SessionCommand::Create {
                project,
                mode,
                headless,
                open,
                ..
            },
    } = cmd
        && let Some(sid_str) = data.get("id").and_then(Value::as_str)
    {
        let sid = SessionId::new(sid_str);
        if let Some(proj) = project {
            let _ = IpcClient::send(
                socket_path,
                IpcCommand::SessionAssignWorkspace {
                    session_id: sid.clone(),
                    workspace_id: aexus_contract::WorkspaceId::new(proj.clone()),
                    group_id: None,
                },
            )
            .await;
        }
        if *headless {
            let _ = IpcClient::send(
                socket_path,
                IpcCommand::SessionSetMode {
                    session_id: sid.clone(),
                    mode: "headless_rpc".to_owned(),
                },
            )
            .await;
        } else if let Some(m) = mode {
            let _ = IpcClient::send(
                socket_path,
                IpcCommand::SessionSetMode {
                    session_id: sid.clone(),
                    mode: m.clone(),
                },
            )
            .await;
        }
        if *open {
            return send_ipc_checked(
                socket_path,
                IpcCommand::SessionOpenNative {
                    session_id: sid,
                    cols: None,
                    rows: None,
                    focus: true,
                },
            )
            .await;
        }
    }

    Ok(data.clone())
}

async fn run_post_actions_runtime(
    runtime: &AexusRuntime,
    cmd: &TopCommand,
    value: Value,
) -> Result<Value> {
    if let TopCommand::Terminal {
        command: TerminalCommand::New { cmd: Some(init_cmd), .. },
    } = cmd
        && let Some(term_id) = value.get("id").and_then(Value::as_str)
    {
        let _ = runtime
            .execute(IpcCommand::TerminalWrite {
                terminal_id: TerminalId::new(term_id),
                data: format!("{init_cmd}\n"),
            })
            .await;
    }

    if let TopCommand::Session {
        command:
            SessionCommand::Create {
                project,
                mode,
                headless,
                open,
                ..
            },
    } = cmd
        && let Some(sid_str) = value.get("id").and_then(Value::as_str)
    {
        let sid = SessionId::new(sid_str);
        if let Some(proj) = project {
            let _ = runtime
                .execute(IpcCommand::SessionAssignWorkspace {
                    session_id: sid.clone(),
                    workspace_id: aexus_contract::WorkspaceId::new(proj.clone()),
                    group_id: None,
                })
                .await;
        }
        if *headless {
            let _ = runtime
                .execute(IpcCommand::SessionSetMode {
                    session_id: sid.clone(),
                    mode: "headless_rpc".to_owned(),
                })
                .await;
        } else if let Some(m) = mode {
            let _ = runtime
                .execute(IpcCommand::SessionSetMode {
                    session_id: sid.clone(),
                    mode: m.clone(),
                })
                .await;
        }
        if *open {
            return runtime
                .execute(IpcCommand::SessionOpenNative {
                    session_id: sid,
                    cols: None,
                    rows: None,
                    focus: true,
                })
                .await
                .map_err(|e| anyhow!("{e}"));
        }
    }

    Ok(value)
}

async fn send_ipc_checked(socket_path: &str, cmd: IpcCommand) -> Result<Value> {
    let resp = IpcClient::send(socket_path, cmd).await?;
    if !resp.ok {
        return Err(anyhow!(
            "{}",
            resp.error.unwrap_or_else(|| "IPC command failed".to_owned())
        ));
    }
    Ok(resp.data)
}

static DAEMON_STOP_FLAG: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn daemon_signal_handler(_sig: libc::c_int) {
    DAEMON_STOP_FLAG.store(true, Ordering::SeqCst);
}

async fn run_daemon(db_path: Option<PathBuf>, socket_path: String, json_mode: bool) -> Result<()> {
    DAEMON_STOP_FLAG.store(false, Ordering::SeqCst);
    #[cfg(unix)]
    unsafe {
        libc::signal(
            libc::SIGINT,
            daemon_signal_handler as *const () as libc::sighandler_t,
        );
        libc::signal(
            libc::SIGTERM,
            daemon_signal_handler as *const () as libc::sighandler_t,
        );
    }

    let runtime = Arc::new(AexusRuntime::boot_with_options(
        db_path,
        PathBuf::from(&socket_path),
        tokio::runtime::Handle::current(),
    )?);
    let mut ui_rx = runtime.subscribe_ui_events();
    let server = IpcServer::bind_and_serve(socket_path.clone(), Arc::clone(&runtime)).await?;

    let ready = json!({
        "daemon": true,
        "pid": std::process::id(),
        "socket_path": socket_path,
    });
    if json_mode {
        safe_println(&ready.to_string());
    } else {
        safe_println(&format!(
            "Aexus Code headless daemon listening on {socket_path} (pid {})",
            std::process::id()
        ));
    }

    loop {
        if DAEMON_STOP_FLAG.load(Ordering::SeqCst) {
            break;
        }
        match tokio::time::timeout(Duration::from_millis(150), ui_rx.recv()).await {
            Ok(Ok(RuntimeUiEvent::QuitRequested)) => break,
            Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => break,
            _ => {}
        }
    }

    let _ = runtime.store.flush();
    server.shutdown().await;
    Ok(())
}

fn safe_println(s: &str) {
    use std::io::Write;
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{s}");
}

fn workspace_selector_override(cmd: &TopCommand) -> Option<&str> {
    match cmd {
        TopCommand::Workspace {
            command:
                WorkspaceCommand::Files {
                    workspace: Some(ws),
                    dir: None,
                    ..
                }
                | WorkspaceCommand::Search {
                    workspace: Some(ws),
                    dir: None,
                    ..
                }
                | WorkspaceCommand::Worktrees {
                    workspace: Some(ws),
                    dir: None,
                },
        } => Some(ws.as_str()),
        _ => None,
    }
}

fn match_workspace_root(ws_list_val: &Value, selector: &str) -> Option<ResourceId> {
    let items = ws_list_val.as_array()?;
    let needle = selector.trim();
    if needle.is_empty() {
        return None;
    }
    let norm_needle = crate::runtime::normalize_path_cmp(needle);
    let canon_needle = std::fs::canonicalize(needle)
        .ok()
        .map(|p| crate::runtime::normalize_path_cmp(&p.to_string_lossy()));

    for item in items {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("");
        let name = item.get("name").and_then(Value::as_str).unwrap_or("");
        let Some(root_val) = item.get("root") else {
            continue;
        };
        let Ok(root) = serde_json::from_value::<ResourceId>(root_val.clone()) else {
            continue;
        };
        let norm_path = crate::runtime::normalize_path_cmp(&root.path);
        let canon_match = root.is_local()
            && canon_needle.as_deref().is_some_and(|cn| {
                norm_path == cn
                    || std::fs::canonicalize(&root.path)
                        .ok()
                        .is_some_and(|rp| crate::runtime::normalize_path_cmp(&rp.to_string_lossy()) == cn)
            });
        if id == needle
            || name.eq_ignore_ascii_case(needle)
            || root.to_uri() == needle
            || norm_path == norm_needle
            || canon_match
        {
            return Some(root);
        }
    }
    None
}

fn apply_workspace_root_override(cmd: &mut IpcCommand, new_root: ResourceId) {
    match cmd {
        IpcCommand::WorkspaceListFiles { root, .. }
        | IpcCommand::WorkspaceSearch { root, .. }
        | IpcCommand::WorkspaceListWorktrees { root } => {
            *root = new_root;
        }
        _ => {}
    }
}
