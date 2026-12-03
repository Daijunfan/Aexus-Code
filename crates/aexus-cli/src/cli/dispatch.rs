use std::str::FromStr;

use aexus_contract::{
    CenterViewKind, DocumentId, ExcerptSliceRequest, HostId, HostSource, HostSpec, HunkId,
    IpcCommand, LayoutPreset, OsKind, PanelId, ReviewNoteId, SessionId, SurfaceId, ThemeKind,
    WorkbenchMode, WorkspaceId,
};
use anyhow::Result;

use super::args::{
    AppCommand, CenterViewArg, EditorCommand, EditorFsCommand, HostCommand, ModeArg,
    MultibufferCommand, PanelActionArg, ReviewCommand, ThemeArg, TopCommand, WorkspaceCommand,
};
pub use super::dispatch_helpers::{
    build_open_target_command, encode_terminal_keys, parse_excerpt_slice, parse_resource,
};
use super::dispatch_helpers::{
    current_dir_resource, resolve_write_content, split_file_line_col,
};
use super::dispatch_runtime::{
    dispatch_diag, dispatch_engine, dispatch_session, dispatch_surface, dispatch_terminal,
};
use super::CliError;

/// Translates a parsed [`TopCommand`] into a typed [`IpcCommand`] (except multi-step/streaming
/// commands like `app daemon`, `internal dsh-tui`, `session stream`, and positional multi-open).
pub fn build_ipc_command(cmd: &TopCommand) -> Result<IpcCommand> {
    match cmd {
        TopCommand::App { command } => dispatch_app(command),
        TopCommand::Workspace { command } => dispatch_workspace(command),
        TopCommand::Editor { command } => dispatch_editor(command),
        TopCommand::Host { command } => dispatch_host(command),
        TopCommand::Terminal { command } => dispatch_terminal(command),
        TopCommand::Engine { command } => dispatch_engine(command),
        TopCommand::Session { command } => dispatch_session(command),
        TopCommand::Surface { command } => dispatch_surface(command),
        TopCommand::Diag { command } => dispatch_diag(command),
        TopCommand::Daemon => {
            Err(CliError::usage("daemon runs as a standalone server command").into())
        }
        TopCommand::Internal { .. } => {
            Err(CliError::usage("internal commands execute directly").into())
        }
        TopCommand::Open(args) => dispatch_positional_open(args),
    }
}

pub fn dispatch_positional_open(args: &[String]) -> Result<IpcCommand> {
    let first = args
        .first()
        .ok_or_else(|| CliError::usage("expected a subcommand or path to open"))?;
    build_open_target_command(first)
}

fn dispatch_app(command: &AppCommand) -> Result<IpcCommand> {
    match command {
        AppCommand::Ping => Ok(IpcCommand::AppPing),
        AppCommand::Status => Ok(IpcCommand::AppStatus),
        AppCommand::Mode { target } => match target {
            ModeArg::Ide => Ok(IpcCommand::AppSetMode {
                mode: WorkbenchMode::Ide,
            }),
            ModeArg::Ade => Ok(IpcCommand::AppSetMode {
                mode: WorkbenchMode::Ade,
            }),
            ModeArg::Toggle => Ok(IpcCommand::AppToggleMode),
        },
        AppCommand::Theme { target } => match target {
            ThemeArg::Dark => Ok(IpcCommand::AppSetTheme {
                theme: ThemeKind::Dark,
            }),
            ThemeArg::Light => Ok(IpcCommand::AppSetTheme {
                theme: ThemeKind::Light,
            }),
            ThemeArg::Toggle => Ok(IpcCommand::AppToggleTheme),
        },
        AppCommand::Zoom { action, value } => parse_zoom_command(action, value.as_deref()),
        AppCommand::Focus { target } => {
            let panel = match target.as_deref().map(str::trim) {
                None | Some("") | Some("editor") | Some("none") | Some("clear") => None,
                Some(raw) => Some(PanelId::from_str(raw).map_err(|_| {
                    CliError::usage(format!(
                        "invalid focus target '{raw}' (expected left, bottom, right, editor, or clear)"
                    ))
                })?),
            };
            Ok(IpcCommand::AppFocus { panel })
        }
        AppCommand::Inspect { include_bounds } => Ok(IpcCommand::AppInspect {
            include_bounds: *include_bounds,
        }),
        AppCommand::Daemon => {
            Err(CliError::usage("app daemon runs directly as a headless IPC server").into())
        }
        AppCommand::Panel { panel, action } => match action {
            PanelActionArg::Show => Ok(IpcCommand::AppSetPanelVisibility {
                panel: (*panel).into(),
                open: true,
            }),
            PanelActionArg::Hide => Ok(IpcCommand::AppSetPanelVisibility {
                panel: (*panel).into(),
                open: false,
            }),
            PanelActionArg::Toggle => Ok(IpcCommand::AppTogglePanel {
                panel: (*panel).into(),
            }),
        },
        AppCommand::Resize { panel, size_px } => Ok(IpcCommand::AppResizePanel {
            panel: (*panel).into(),
            size_px: *size_px,
            user_resized: true,
        }),
        AppCommand::Preset { preset } => {
            let parsed = LayoutPreset::from_str(preset)
                .map_err(|e| CliError::usage(format!("invalid preset '{preset}': {e}")))?;
            Ok(IpcCommand::AppApplyPreset { preset: parsed })
        }
        AppCommand::View {
            kind,
            surface_id,
            session_id,
        } => {
            let view = match kind {
                CenterViewArg::Editor => CenterViewKind::Editor,
                CenterViewArg::Diff => CenterViewKind::MultiDiff,
                CenterViewArg::Multibuffer => CenterViewKind::Multibuffer,
                CenterViewArg::CloudHosts => CenterViewKind::CloudHosts,
                CenterViewArg::Session => {
                    let id = session_id.clone().ok_or_else(|| {
                        CliError::usage("--session-id is required when view is 'session'")
                    })?;
                    CenterViewKind::Session {
                        session_id: SessionId::new(id),
                    }
                }
                CenterViewArg::Surface => {
                    let id = surface_id.clone().ok_or_else(|| {
                        CliError::usage("--surface-id is required when view is 'surface'")
                    })?;
                    CenterViewKind::Surface {
                        surface_id: SurfaceId::new(id),
                    }
                }
            };
            Ok(IpcCommand::AppSetCenterView { view })
        }
        AppCommand::Jump { query, limit } => Ok(IpcCommand::WorkspaceOmniJump {
            query: query.clone(),
            limit: *limit,
        }),
        AppCommand::Quit => Ok(IpcCommand::AppQuit),
    }
}

fn parse_zoom_command(action: &str, value: Option<&str>) -> Result<IpcCommand> {
    let act = action.trim().to_ascii_lowercase();
    match act.as_str() {
        "in" | "+" => Ok(IpcCommand::AppSetZoom {
            zoom_percent: None,
            delta: Some(10),
        }),
        "out" | "-" => Ok(IpcCommand::AppSetZoom {
            zoom_percent: None,
            delta: Some(-10),
        }),
        "reset" | "0" => Ok(IpcCommand::AppSetZoom {
            zoom_percent: Some(100),
            delta: None,
        }),
        "get" => Ok(IpcCommand::AppSetZoom {
            zoom_percent: None,
            delta: Some(0),
        }),
        "set" => {
            let raw = value.ok_or_else(|| {
                CliError::usage("app zoom set requires a zoom value (e.g. 120 or 1.2)")
            })?;
            let pct = parse_zoom_percent(raw)?;
            Ok(IpcCommand::AppSetZoom {
                zoom_percent: Some(pct),
                delta: None,
            })
        }
        _ => {
            let pct = parse_zoom_percent(&act)?;
            Ok(IpcCommand::AppSetZoom {
                zoom_percent: Some(pct),
                delta: None,
            })
        }
    }
}

fn parse_zoom_percent(raw: &str) -> Result<u16> {
    let cleaned = raw.trim().trim_end_matches('%');
    if let Ok(int_pct) = cleaned.parse::<u16>() {
        if (70..=180).contains(&int_pct) {
            return Ok(int_pct);
        }
        return Err(CliError::usage(format!(
            "zoom percent {int_pct} out of supported range (70..=180)"
        ))
        .into());
    }
    if let Ok(factor) = cleaned.parse::<f32>() {
        let pct = if factor <= 3.0 {
            (factor * 100.0).round() as i32
        } else {
            factor.round() as i32
        };
        if (70..=180).contains(&pct) {
            return Ok(pct as u16);
        }
        return Err(CliError::usage(format!(
            "zoom value '{raw}' out of supported range (0.7..=1.8 or 70..=180)"
        ))
        .into());
    }
    Err(CliError::usage(format!(
        "invalid zoom action/value '{raw}' (expected in, out, reset, get, set <70..180>)"
    ))
    .into())
}

fn dispatch_workspace(command: &WorkspaceCommand) -> Result<IpcCommand> {
    match command {
        WorkspaceCommand::List => Ok(IpcCommand::WorkspaceList),
        WorkspaceCommand::Open { path, host, name } => Ok(IpcCommand::WorkspaceOpen {
            root: parse_resource(path, host.as_deref())?,
            name: name.clone(),
        }),
        WorkspaceCommand::Close { id } => Ok(IpcCommand::WorkspaceClose {
            workspace_id: WorkspaceId::new(id.clone()),
        }),
        WorkspaceCommand::Select { id } => Ok(IpcCommand::WorkspaceSelect {
            workspace_id: WorkspaceId::new(id.clone()),
        }),
        WorkspaceCommand::Focus { id, clear } => {
            let workspace_id = if *clear {
                None
            } else {
                id.clone().map(WorkspaceId::new)
            };
            Ok(IpcCommand::WorkspaceFocus { workspace_id })
        }
        WorkspaceCommand::Rename { id, name } => Ok(IpcCommand::WorkspaceRename {
            workspace_id: WorkspaceId::new(id.clone()),
            name: name.clone(),
        }),
        WorkspaceCommand::Reorder { ids } => Ok(IpcCommand::WorkspaceReorder {
            ordered_ids: ids.iter().cloned().map(WorkspaceId::new).collect(),
        }),
        WorkspaceCommand::Collapse { id, expand } => Ok(IpcCommand::WorkspaceSetCollapsed {
            workspace_id: WorkspaceId::new(id.clone()),
            collapsed: !*expand,
        }),
        WorkspaceCommand::Files {
            workspace: _,
            dir,
            max_depth,
        } => {
            let root = match dir {
                Some(d) => parse_resource(d, None)?,
                None => current_dir_resource(),
            };
            Ok(IpcCommand::WorkspaceListFiles {
                root,
                max_depth: *max_depth,
            })
        }
        WorkspaceCommand::Search {
            query,
            workspace: _,
            dir,
            case_sensitive,
            regex,
            max_results,
        } => {
            let root = match dir {
                Some(d) => parse_resource(d, None)?,
                None => current_dir_resource(),
            };
            Ok(IpcCommand::WorkspaceSearch {
                root,
                query: query.clone(),
                case_sensitive: *case_sensitive,
                regex: *regex,
                max_results: *max_results,
            })
        }
        WorkspaceCommand::Worktrees { workspace: _, dir } => {
            let root = match dir {
                Some(d) => parse_resource(d, None)?,
                None => current_dir_resource(),
            };
            Ok(IpcCommand::WorkspaceListWorktrees { root })
        }
        WorkspaceCommand::GitStatus { workspace, dir } => Ok(IpcCommand::WorkspaceGitStatus {
            workspace_id: workspace.clone().map(WorkspaceId::new),
            dir: dir.clone(),
        }),
    }
}

fn dispatch_editor(command: &EditorCommand) -> Result<IpcCommand> {
    match command {
        EditorCommand::Tabs => Ok(IpcCommand::EditorListTabs),
        EditorCommand::Open {
            uri_or_path,
            line,
            column,
        } => {
            let (resolved_target, parsed_line, parsed_col) = split_file_line_col(uri_or_path);
            Ok(IpcCommand::EditorOpen {
                resource: parse_resource(resolved_target, None)?,
                line: line.or(parsed_line),
                column: column.or(parsed_col),
            })
        }
        EditorCommand::Close { doc_id } => Ok(IpcCommand::EditorClose {
            document_id: DocumentId::new(doc_id.clone()),
        }),
        EditorCommand::CloseAll => Ok(IpcCommand::EditorCloseAll),
        EditorCommand::Reopen => Ok(IpcCommand::EditorReopenClosed),
        EditorCommand::New { name, content } => Ok(IpcCommand::EditorNewUntitled {
            name: name.clone(),
            content: content.clone(),
        }),
        EditorCommand::Read { target } => Ok(IpcCommand::EditorRead {
            resource: parse_resource(target, None)?,
        }),
        EditorCommand::Write {
            target,
            content,
            file,
            stdin,
        } => Ok(IpcCommand::EditorWrite {
            resource: parse_resource(target, None)?,
            content: resolve_write_content(
                "editor write",
                content.as_deref(),
                file.as_deref(),
                *stdin,
            )?,
        }),
        EditorCommand::Save { doc_id, force } => Ok(IpcCommand::EditorSave {
            document_id: doc_id.clone().map(DocumentId::new),
            force: *force,
        }),
        EditorCommand::SaveAll => Ok(IpcCommand::EditorSaveAll),
        EditorCommand::Diff { dir, scope } => {
            let root = match dir {
                Some(d) => parse_resource(d, None)?,
                None => current_dir_resource(),
            };
            Ok(IpcCommand::EditorDiff {
                root,
                scope: (*scope).into(),
            })
        }
        EditorCommand::Multibuffer { command } => match command {
            MultibufferCommand::Open { slices } => {
                let parsed: Result<Vec<ExcerptSliceRequest>> =
                    slices.iter().map(|s| parse_excerpt_slice(s)).collect();
                Ok(IpcCommand::EditorOpenMultibuffer { slices: parsed? })
            }
            MultibufferCommand::Save => Ok(IpcCommand::EditorSaveMultibuffer),
        },
        EditorCommand::Review { command } => match command {
            ReviewCommand::Mark { hunk_id, unmark } => Ok(IpcCommand::EditorMarkHunkReviewed {
                hunk_id: HunkId::new(hunk_id.clone()),
                reviewed: !*unmark,
            }),
            ReviewCommand::NoteAdd {
                resource,
                line,
                body,
                hunk,
            } => Ok(IpcCommand::EditorAddReviewNote {
                resource: parse_resource(resource, None)?,
                hunk_id: hunk.clone().map(HunkId::new),
                line: *line,
                body: body.clone(),
            }),
            ReviewCommand::Notes => Ok(IpcCommand::EditorListReviewNotes),
            ReviewCommand::NoteRemove { id } => Ok(IpcCommand::EditorRemoveReviewNote {
                note_id: ReviewNoteId::new(id.clone()),
            }),
            ReviewCommand::Send { session_id } => Ok(IpcCommand::EditorSendReviewBasket {
                session_id: session_id.clone().map(SessionId::new),
            }),
        },
        EditorCommand::Fs { command } => match command {
            EditorFsCommand::Create { path, content } => Ok(IpcCommand::WorkspaceFsMutate {
                op: "create".to_owned(),
                path: path.clone(),
                new_path: None,
                content: content.clone(),
            }),
            EditorFsCommand::Mkdir { path } => Ok(IpcCommand::WorkspaceFsMutate {
                op: "mkdir".to_owned(),
                path: path.clone(),
                new_path: None,
                content: None,
            }),
            EditorFsCommand::Rename { path, new_path } => Ok(IpcCommand::WorkspaceFsMutate {
                op: "rename".to_owned(),
                path: path.clone(),
                new_path: Some(new_path.clone()),
                content: None,
            }),
            EditorFsCommand::Delete { path } => Ok(IpcCommand::WorkspaceFsMutate {
                op: "delete".to_owned(),
                path: path.clone(),
                new_path: None,
                content: None,
            }),
        },
    }
}

fn dispatch_host(command: &HostCommand) -> Result<IpcCommand> {
    match command {
        HostCommand::List => Ok(IpcCommand::HostList),
        HostCommand::Get { id_or_alias } => Ok(IpcCommand::HostGet {
            host_id: HostId::new(id_or_alias.clone()),
        }),
        HostCommand::Add {
            alias,
            hostname,
            id,
            name,
            user,
            port,
            os,
            identity,
            default_dir,
            proxy_jump,
        } => {
            let os_kind = OsKind::from_str(os).unwrap_or(OsKind::Linux);
            let host_id = id
                .clone()
                .map(HostId::new)
                .unwrap_or_else(|| HostId::new(alias.clone()));
            Ok(IpcCommand::HostAdd {
                spec: HostSpec {
                    id: host_id,
                    alias: alias.clone(),
                    name: name.clone().unwrap_or_else(|| alias.clone()),
                    hostname: hostname.clone(),
                    port: *port,
                    user: user.clone(),
                    identity_file: identity.clone(),
                    os: os_kind,
                    default_dir: default_dir.clone(),
                    source: HostSource::User,
                    proxy_jump: proxy_jump.clone(),
                },
            })
        }
        HostCommand::Update {
            id,
            alias,
            hostname,
            name,
            user,
            port,
            os,
            identity,
            default_dir,
            proxy_jump,
        } => {
            let os_kind = OsKind::from_str(os).unwrap_or(OsKind::Linux);
            Ok(IpcCommand::HostUpdate {
                spec: HostSpec {
                    id: HostId::new(id.clone()),
                    alias: alias.clone(),
                    name: name.clone().unwrap_or_else(|| alias.clone()),
                    hostname: hostname.clone(),
                    port: *port,
                    user: user.clone(),
                    identity_file: identity.clone(),
                    os: os_kind,
                    default_dir: default_dir.clone(),
                    source: HostSource::User,
                    proxy_jump: proxy_jump.clone(),
                },
            })
        }
        HostCommand::Remove { id } => Ok(IpcCommand::HostRemove {
            host_id: HostId::new(id.clone()),
        }),
        HostCommand::ImportSshConfig { path } => Ok(IpcCommand::HostImportSshConfig {
            path: path.clone(),
        }),
        HostCommand::Probe { id_or_alias } => Ok(IpcCommand::HostProbe {
            host_id: HostId::new(id_or_alias.clone()),
        }),
        HostCommand::ProbeAll => Ok(IpcCommand::HostProbeAll),
        HostCommand::Exec {
            id_or_alias,
            cwd,
            timeout_ms,
            cmd,
        } => Ok(IpcCommand::HostExec {
            host_id: HostId::new(id_or_alias.clone()),
            command: cmd.join(" "),
            cwd: cwd.clone(),
            timeout_ms: *timeout_ms,
        }),
        HostCommand::Ls { host, path, fresh } => Ok(IpcCommand::HostListFiles {
            host: HostId::new(host.clone()),
            path: path.clone(),
            fresh: *fresh,
        }),
        HostCommand::Read { host, path } => Ok(IpcCommand::HostReadFile {
            host: HostId::new(host.clone()),
            path: path.clone(),
        }),
        HostCommand::Write {
            host,
            path,
            content,
            file,
            stdin,
        } => Ok(IpcCommand::HostWriteFile {
            host: HostId::new(host.clone()),
            path: path.clone(),
            content: resolve_write_content(
                "host write",
                content.as_deref(),
                file.as_deref(),
                *stdin,
            )?,
        }),
        HostCommand::Copy { src, dst } => Ok(IpcCommand::HostCopy {
            src: src.clone(),
            dst: dst.clone(),
        }),
        HostCommand::KeyPolicy { host, policy } => Ok(IpcCommand::HostSetKeyPolicy {
            host: HostId::new(host.clone()),
            policy: policy.clone(),
        }),
    }
}
