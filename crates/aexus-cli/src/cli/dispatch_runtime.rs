use std::str::FromStr;

use aexus_contract::{
    EngineKind, HostId, IpcCommand, SessionId, SurfaceId, TerminalGridSpec, TerminalId,
    ThinkingEffort, WorkspaceId,
};
use aexus_terminal::TerminalGridPreset;
use anyhow::{Context, Result};
use serde_json::Value;

use super::args::{
    DiagCommand, EngineCommand, SessionCommand, SurfaceCommand, TerminalCommand,
    TerminalGridCommand, ToggleStateArg,
};
use super::dispatch_helpers::{encode_terminal_keys, make_file_chip};
use super::{CliError, ExitCode};

pub(super) fn dispatch_terminal(command: &TerminalCommand) -> Result<IpcCommand> {
    match command {
        TerminalCommand::List { include_agents } => Ok(IpcCommand::TerminalList {
            include_agents: *include_agents,
        }),
        TerminalCommand::New {
            host,
            cwd,
            title,
            cmd: _,
            cols,
            rows,
            cell,
        } => Ok(IpcCommand::TerminalSpawn {
            host: host.clone().map(HostId::new),
            cwd: cwd.clone(),
            title: title.clone(),
            cols: *cols,
            rows: *rows,
            cell_index: *cell,
        }),
        TerminalCommand::Send {
            id,
            text,
            no_newline,
        } => {
            let data = if *no_newline {
                text.clone()
            } else {
                format!("{text}\n")
            };
            Ok(IpcCommand::TerminalWrite {
                terminal_id: TerminalId::new(id.clone()),
                data,
            })
        }
        TerminalCommand::Keys { id, keys } => Ok(IpcCommand::TerminalWrite {
            terminal_id: TerminalId::new(id.clone()),
            data: encode_terminal_keys(keys)?,
        }),
        TerminalCommand::Resize { id, cols, rows } => Ok(IpcCommand::TerminalResize {
            terminal_id: TerminalId::new(id.clone()),
            cols: *cols,
            rows: *rows,
        }),
        TerminalCommand::Read { id, lines } => Ok(IpcCommand::TerminalReadBuffer {
            terminal_id: TerminalId::new(id.clone()),
            max_lines: Some(*lines),
        }),
        TerminalCommand::Clear { id } => Ok(IpcCommand::TerminalClear {
            terminal_id: TerminalId::new(id.clone()),
        }),
        TerminalCommand::Scroll {
            id,
            delta,
            top,
            bottom,
        } => {
            if !*top && !*bottom && delta.is_none() {
                return Err(CliError::usage(
                    "terminal scroll requires --delta <N>, --top, or --bottom",
                )
                .into());
            }
            Ok(IpcCommand::TerminalScroll {
                terminal_id: TerminalId::new(id.clone()),
                delta: *delta,
                top: *top,
                bottom: *bottom,
            })
        }
        TerminalCommand::SwitchHost { id, host, cwd } => Ok(IpcCommand::TerminalSwitchHost {
            terminal_id: TerminalId::new(id.clone()),
            host: HostId::new(host.clone()),
            cwd: cwd.clone(),
        }),
        TerminalCommand::Kill { id } => Ok(IpcCommand::TerminalKill {
            terminal_id: TerminalId::new(id.clone()),
        }),
        TerminalCommand::Grid { command } => match command {
            TerminalGridCommand::Get => Ok(IpcCommand::TerminalGetGrid),
            TerminalGridCommand::Set { rows, cols } => {
                let spec = TerminalGridSpec::new(*rows, *cols)
                    .map_err(|e| CliError::usage(format!("invalid terminal grid: {e}")))?;
                Ok(IpcCommand::TerminalSetGrid { spec })
            }
            TerminalGridCommand::Preset { preset } => {
                let spec = if let Some(p) = TerminalGridPreset::from_label(preset) {
                    p.to_spec()
                } else if let Some((r_str, c_str)) = preset
                    .trim()
                    .to_ascii_lowercase()
                    .split_once('x')
                    && let (Ok(r), Ok(c)) = (r_str.parse::<u8>(), c_str.parse::<u8>())
                {
                    TerminalGridSpec::new(r, c)
                        .map_err(|e| CliError::usage(format!("invalid terminal grid: {e}")))?
                } else {
                    return Err(CliError::usage(format!(
                        "invalid grid preset '{preset}' (expected 1x1, 1x2, 2x1, 2x2, 2x3, 3x3, 4x4, or RxC)"
                    ))
                    .into());
                };
                Ok(IpcCommand::TerminalSetGrid { spec })
            }
            TerminalGridCommand::Assign {
                cell_index,
                term_id,
            } => Ok(IpcCommand::TerminalAssignCell {
                cell_index: *cell_index,
                terminal_id: TerminalId::new(term_id.clone()),
            }),
            TerminalGridCommand::Swap { cell_a, cell_b } => Ok(IpcCommand::TerminalSwapCells {
                cell_a: *cell_a,
                cell_b: *cell_b,
            }),
            TerminalGridCommand::Detach { cell_index } => Ok(IpcCommand::TerminalDetachCell {
                cell_index: *cell_index,
            }),
        },
        TerminalCommand::Broadcast { state } => Ok(IpcCommand::TerminalSetBroadcast {
            enabled: matches!(state, ToggleStateArg::On),
        }),
        TerminalCommand::OpenAllCloudHosts => Ok(IpcCommand::TerminalOpenAllCloudHosts),
    }
}

pub(super) fn dispatch_engine(command: &EngineCommand) -> Result<IpcCommand> {
    match command {
        EngineCommand::List => Ok(IpcCommand::EngineList),
        EngineCommand::Probe { engine, force } => {
            let parsed = match engine {
                Some(e) => Some(
                    EngineKind::from_str(e).map_err(|err| CliError::usage(err.to_string()))?,
                ),
                None => None,
            };
            Ok(IpcCommand::EngineProbe {
                engine: parsed,
                force: *force,
            })
        }
        EngineCommand::Models { engine, force } => {
            let parsed =
                EngineKind::from_str(engine).map_err(|err| CliError::usage(err.to_string()))?;
            Ok(IpcCommand::EngineListModels {
                engine: parsed,
                force: *force,
            })
        }
        EngineCommand::Doctor { engine } => {
            let parsed = match engine {
                Some(e) => Some(
                    EngineKind::from_str(e).map_err(|err| CliError::usage(err.to_string()))?,
                ),
                None => None,
            };
            Ok(IpcCommand::EngineDoctor { engine: parsed })
        }
    }
}

pub(super) fn dispatch_session(command: &SessionCommand) -> Result<IpcCommand> {
    match command {
        SessionCommand::Discover {
            host,
            project,
            cwd,
            force,
        } => Ok(IpcCommand::SessionDiscover {
            host: host.clone(),
            workspace_id: project.clone().map(WorkspaceId::new),
            cwd: cwd.clone(),
            force: *force,
        }),
        SessionCommand::List {
            engine,
            cwd,
            project,
            hidden,
            include_hidden,
            active_only,
        } => {
            let parsed = match engine {
                Some(e) => Some(
                    EngineKind::from_str(e).map_err(|err| CliError::usage(err.to_string()))?,
                ),
                None => None,
            };
            Ok(IpcCommand::SessionList {
                engine: parsed,
                cwd: cwd.clone(),
                include_hidden: *include_hidden || *hidden,
                hidden_only: *hidden,
                active_only: *active_only,
                workspace_id: project.clone().map(WorkspaceId::new),
            })
        }
        SessionCommand::Active {
            engine,
            host,
            project,
        } => {
            let parsed = match engine {
                Some(e) => Some(
                    EngineKind::from_str(e).map_err(|err| CliError::usage(err.to_string()))?,
                ),
                None => None,
            };
            Ok(IpcCommand::SessionListActive {
                engine: parsed,
                host: host.clone().map(HostId::new),
                workspace_id: project.clone().map(WorkspaceId::new),
            })
        }
        SessionCommand::Get { id } => Ok(IpcCommand::SessionGet {
            session_id: SessionId::new(id.clone()),
        }),
        SessionCommand::Create {
            engine,
            cwd,
            host,
            project: _,
            model,
            effort,
            mode: _,
            title,
            headless: _,
            open: _,
        } => {
            let parsed_engine =
                EngineKind::from_str(engine).map_err(|err| CliError::usage(err.to_string()))?;
            let parsed_effort = match effort {
                Some(e) => Some(
                    ThinkingEffort::from_str(e).map_err(|err| CliError::usage(err.to_string()))?,
                ),
                None => None,
            };
            let resolved_cwd = cwd.clone().unwrap_or_else(|| {
                std::env::current_dir()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| ".".to_owned())
            });
            Ok(IpcCommand::SessionCreate {
                engine: parsed_engine,
                model: model.clone(),
                effort: parsed_effort,
                host: host.clone().map(HostId::new),
                cwd: resolved_cwd,
                title: title.clone(),
            })
        }
        SessionCommand::Open {
            id,
            cols,
            rows,
            no_focus,
        } => Ok(IpcCommand::SessionOpenNative {
            session_id: SessionId::new(id.clone()),
            cols: *cols,
            rows: *rows,
            focus: !*no_focus,
        }),
        SessionCommand::Attach {
            id,
            path,
            label,
            cols,
            rows,
            in_app: _,
        } => {
            if let Some(p) = path {
                Ok(IpcCommand::SessionAttachChip {
                    session_id: SessionId::new(id.clone()),
                    chip: make_file_chip(p, label.as_deref()),
                })
            } else {
                Ok(IpcCommand::SessionOpenNative {
                    session_id: SessionId::new(id.clone()),
                    cols: *cols,
                    rows: *rows,
                    focus: true,
                })
            }
        }
        SessionCommand::Write {
            id,
            text,
            no_newline,
            raw,
        } => {
            let data = if *raw || *no_newline {
                text.clone()
            } else {
                format!("{text}\r")
            };
            Ok(IpcCommand::SessionPtyWrite {
                session_id: SessionId::new(id.clone()),
                data,
            })
        }
        SessionCommand::Keys { id, keys } => Ok(IpcCommand::SessionPtyWrite {
            session_id: SessionId::new(id.clone()),
            data: encode_terminal_keys(keys)?,
        }),
        SessionCommand::Read { id, lines } => Ok(IpcCommand::SessionPtyRead {
            session_id: SessionId::new(id.clone()),
            lines: Some(*lines),
        }),
        SessionCommand::Resize { id, cols, rows } => Ok(IpcCommand::SessionPtyResize {
            session_id: SessionId::new(id.clone()),
            cols: *cols,
            rows: *rows,
        }),
        SessionCommand::Detach { id } => Ok(IpcCommand::SessionDetachUi {
            session_id: SessionId::new(id.clone()),
        }),
        SessionCommand::Interrupt { id } => Ok(IpcCommand::SessionInterrupt {
            session_id: SessionId::new(id.clone()),
        }),
        SessionCommand::Kill { id } => Ok(IpcCommand::SessionKill {
            session_id: SessionId::new(id.clone()),
        }),
        SessionCommand::Restart { id } => Ok(IpcCommand::SessionRestartNative {
            session_id: SessionId::new(id.clone()),
        }),
        SessionCommand::Rename {
            id,
            title,
            reset,
            sync_native,
        } => {
            let effective_title = if *reset {
                title.clone().unwrap_or_default()
            } else {
                let t = title.as_deref().map(str::trim).unwrap_or("");
                if t.is_empty() {
                    return Err(CliError::usage(
                        "session rename requires <TITLE> unless --reset is passed",
                    )
                    .into());
                }
                t.to_owned()
            };
            Ok(IpcCommand::SessionRename {
                session_id: SessionId::new(id.clone()),
                title: effective_title,
                reset: *reset,
                sync_native: *sync_native,
            })
        }
        SessionCommand::Hide { id, project, stop } => Ok(IpcCommand::SessionHide {
            session_id: SessionId::new(id.clone()),
            workspace_id: project.clone().map(WorkspaceId::new),
            stop: *stop,
        }),
        SessionCommand::Restore { id, all, project } => {
            if !*all && id.is_none() {
                return Err(CliError::usage("session restore requires <ID> or --all").into());
            }
            Ok(IpcCommand::SessionRestore {
                session_id: id.clone().map(SessionId::new),
                all: *all,
                workspace_id: project.clone().map(WorkspaceId::new),
            })
        }
        SessionCommand::Assign { id, project, group } => Ok(IpcCommand::SessionAssignWorkspace {
            session_id: SessionId::new(id.clone()),
            workspace_id: WorkspaceId::new(project.clone()),
            group_id: group.clone(),
        }),
        SessionCommand::Send { id, prompt, chips } => {
            let parsed_chips = chips.iter().map(|p| make_file_chip(p, None)).collect();
            Ok(IpcCommand::SessionSend {
                session_id: SessionId::new(id.clone()),
                text: prompt.clone(),
                chips: parsed_chips,
            })
        }
        SessionCommand::Steer { id, prompt } => Ok(IpcCommand::SessionSteer {
            session_id: SessionId::new(id.clone()),
            text: prompt.clone(),
        }),
        SessionCommand::SetModel { id, model, effort } => {
            let parsed_effort = match effort {
                Some(e) => Some(
                    ThinkingEffort::from_str(e).map_err(|err| CliError::usage(err.to_string()))?,
                ),
                None => None,
            };
            Ok(IpcCommand::SessionSetModel {
                session_id: SessionId::new(id.clone()),
                model: model.clone(),
                effort: parsed_effort,
            })
        }
        SessionCommand::SetMode { id, mode } => Ok(IpcCommand::SessionSetMode {
            session_id: SessionId::new(id.clone()),
            mode: mode.clone(),
        }),
        SessionCommand::Clear { id } => Ok(IpcCommand::SessionClearHistory {
            session_id: SessionId::new(id.clone()),
        }),
        SessionCommand::AttachChip { id, path, label } => Ok(IpcCommand::SessionAttachChip {
            session_id: SessionId::new(id.clone()),
            chip: make_file_chip(path, label.as_deref()),
        }),
        SessionCommand::DetachChip { id, chip_id } => Ok(IpcCommand::SessionRemoveChip {
            session_id: SessionId::new(id.clone()),
            chip_id: chip_id.clone(),
        }),
        SessionCommand::Pin { id, unpin } => Ok(IpcCommand::SessionPin {
            session_id: SessionId::new(id.clone()),
            pinned: !*unpin,
        }),
        SessionCommand::History { id, since, limit } => Ok(IpcCommand::SessionEvents {
            session_id: SessionId::new(id.clone()),
            since_seq: *since,
            limit: *limit,
        }),
        SessionCommand::Stream {
            id,
            since,
            timeout_secs: _,
        } => Ok(IpcCommand::SessionSubscribe {
            session_id: SessionId::new(id.clone()),
            since_seq: since.unwrap_or(0),
        }),
        SessionCommand::Delete {
            id,
            permanent,
            yes,
            force_local_only,
        } => {
            if !*yes {
                return Err(CliError::new(
                    ExitCode::Usage,
                    "usage_error",
                    format!(
                        "refusing to delete session '{id}' without confirmation: use `session hide {id}` for a restorable soft-remove, or `session delete {id} --permanent --yes` to permanently delete native on-disk history (or `--yes` for store removal only)"
                    ),
                )
                .into());
            }
            Ok(IpcCommand::SessionDelete {
                session_id: SessionId::new(id.clone()),
                permanent: *permanent,
                force_local_only: *force_local_only,
            })
        }
    }
}

pub(super) fn dispatch_surface(command: &SurfaceCommand) -> Result<IpcCommand> {
    match command {
        SurfaceCommand::List => Ok(IpcCommand::SurfaceList),
        SurfaceCommand::Mount { id } => Ok(IpcCommand::SurfaceMount {
            surface_id: SurfaceId::new(id.clone()),
        }),
        SurfaceCommand::Unmount { id } => Ok(IpcCommand::SurfaceUnmount {
            surface_id: SurfaceId::new(id.clone()),
        }),
        SurfaceCommand::Action {
            id,
            action,
            payload,
        } => {
            let parsed_payload = match payload {
                Some(raw) => serde_json::from_str::<Value>(raw)
                    .with_context(|| format!("invalid JSON payload: {raw}"))?,
                None => Value::Null,
            };
            Ok(IpcCommand::SurfaceDispatchAction {
                surface_id: SurfaceId::new(id.clone()),
                action_id: action.clone(),
                payload: parsed_payload,
            })
        }
        SurfaceCommand::Snapshot { id } => Ok(IpcCommand::SurfaceSnapshot {
            surface_id: SurfaceId::new(id.clone()),
        }),
    }
}

pub(super) fn dispatch_diag(command: &DiagCommand) -> Result<IpcCommand> {
    match command {
        DiagCommand::Metrics => Ok(IpcCommand::DiagMetrics),
        DiagCommand::Doctor => Ok(IpcCommand::DiagDoctor),
    }
}
