use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use aexus_contract::{
    CenterViewKind, ContextChip, ContextChipKind, DiffScope, DocumentId, EngineKind,
    ExcerptSliceRequest, HostId, HostSource, HostSpec, HunkId, IpcCommand, LayoutPreset, OsKind,
    PanelId, ResourceId, ReviewNoteId, SessionId, SurfaceId, TerminalGridSpec, TerminalId,
    ThemeKind, ThinkingEffort, WorkbenchMode, WorkspaceId, default_ipc_socket_path,
};
use anyhow::{Context, Result, anyhow, bail};
use clap::{Parser, Subcommand, ValueEnum};
use serde_json::Value;
use uuid::Uuid;

use crate::ipc::IpcClient;
use crate::runtime::AexusRuntime;

/// Complete `aexus-code` CLI controlling the headless workbench engine directly or over IPC.
#[derive(Debug, Parser)]
#[command(
    name = "aexus-code",
    version,
    about = "Aexus Code — Native GPUI IDE & Multi-Engine AI Workbench CLI"
)]
pub struct Cli {
    /// Emit structured JSON output on stdout.
    #[arg(long, global = true)]
    pub json: bool,

    /// Custom IPC socket (Unix) or named pipe (Windows) path.
    #[arg(long, global = true)]
    pub socket: Option<String>,

    /// Custom SQLite database path (isolates runtime state from ~/.aexus-code/aexus-code.db).
    #[arg(long, global = true)]
    pub db: Option<PathBuf>,

    /// Force local headless runtime execution instead of connecting to a running IPC server.
    #[arg(long, global = true)]
    pub standalone: bool,

    #[command(subcommand)]
    pub command: TopCommand,
}

#[derive(Debug, Subcommand)]
pub enum TopCommand {
    /// Application lifecycle, layout, mode, theme, and viewport controls.
    App {
        #[command(subcommand)]
        command: AppCommand,
    },
    /// Workspace folder management, file listing, ripgrep search, and git worktrees.
    Workspace {
        #[command(subcommand)]
        command: WorkspaceCommand,
    },
    /// Editor tabs, writable buffers, git diff, editable multibuffer, and review basket.
    Editor {
        #[command(subcommand)]
        command: EditorCommand,
    },
    /// Zero-server SSH/SFTP cloud host catalog, probing, and remote exec.
    Host {
        #[command(subcommand)]
        command: HostCommand,
    },
    /// Native PTY/SSH terminals, 2D terminal grid, and broadcast input.
    Terminal {
        #[command(subcommand)]
        command: TerminalCommand,
    },
    /// AI CLI engine discovery, probing, and model catalogs.
    Engine {
        #[command(subcommand)]
        command: EngineCommand,
    },
    /// Multi-engine AI coding sessions, steering, context chips, and event streaming.
    Session {
        #[command(subcommand)]
        command: SessionCommand,
    },
    /// Extensible central viewport surfaces (`welcome`, `external-slot`, etc.).
    Surface {
        #[command(subcommand)]
        command: SurfaceCommand,
    },
}

// =============================================================================
// 1. APP
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum AppCommand {
    /// Ping the workbench runtime.
    Ping,
    /// Show runtime status, layout state, open tabs, active terminals, and sessions.
    Status,
    /// Set or toggle workbench mode (`ide`, `ade`, `toggle`).
    Mode {
        #[arg(value_enum)]
        target: ModeArg,
    },
    /// Set or toggle theme (`dark`, `light`, `toggle`).
    Theme {
        #[arg(value_enum)]
        target: ThemeArg,
    },
    /// Show, hide, or toggle a workbench panel (`left`, `bottom`, `right`).
    Panel {
        #[arg(value_enum)]
        panel: PanelArg,
        #[arg(value_enum)]
        action: PanelActionArg,
    },
    /// Resize a workbench panel in logical pixels.
    Resize {
        #[arg(value_enum)]
        panel: PanelArg,
        size_px: f32,
    },
    /// Apply a built-in layout preset (`1`, `2`, `3`, `4`).
    Preset {
        preset: String,
    },
    /// Switch the central viewport (`editor`, `diff`, `multibuffer`, `cloud-hosts`, `session`, `surface`).
    View {
        #[arg(value_enum)]
        kind: CenterViewArg,
        #[arg(long)]
        surface_id: Option<String>,
        #[arg(long)]
        session_id: Option<String>,
    },
    /// Query OmniJump across files, workspaces, hosts, terminals, sessions, and commands.
    Jump {
        query: String,
        #[arg(long)]
        limit: Option<usize>,
    },
    /// Request graceful application shutdown.
    Quit,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum ModeArg {
    Ide,
    Ade,
    Toggle,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum ThemeArg {
    Dark,
    Light,
    Toggle,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum PanelArg {
    Left,
    Bottom,
    Right,
}

impl From<PanelArg> for PanelId {
    fn from(value: PanelArg) -> Self {
        match value {
            PanelArg::Left => PanelId::Left,
            PanelArg::Bottom => PanelId::Bottom,
            PanelArg::Right => PanelId::Right,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum PanelActionArg {
    Show,
    Hide,
    Toggle,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum CenterViewArg {
    Editor,
    Diff,
    Multibuffer,
    #[value(name = "cloud-hosts")]
    CloudHosts,
    Session,
    Surface,
}

// =============================================================================
// 2. WORKSPACE
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum WorkspaceCommand {
    /// List registered workspace folders.
    List,
    /// Open and activate a local or remote workspace folder.
    Open {
        path: String,
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        name: Option<String>,
    },
    /// Close and unregister a workspace folder by ID.
    Close { id: String },
    /// Select an active workspace folder by ID.
    Select { id: String },
    /// List files in a directory or workspace.
    Files {
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long)]
        dir: Option<String>,
        #[arg(long)]
        max_depth: Option<usize>,
    },
    /// Search workspace files with ripgrep semantics.
    Search {
        query: String,
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long)]
        dir: Option<String>,
        #[arg(long)]
        case_sensitive: bool,
        #[arg(long)]
        regex: bool,
        #[arg(long)]
        max_results: Option<usize>,
    },
    /// List Git worktrees for a local workspace.
    Worktrees {
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long)]
        dir: Option<String>,
    },
}

// =============================================================================
// 3. EDITOR
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum EditorCommand {
    /// List open editor tabs.
    Tabs,
    /// Open a local file or remote `aexus-ssh://` resource.
    Open {
        uri_or_path: String,
        #[arg(long)]
        line: Option<usize>,
        #[arg(long)]
        column: Option<usize>,
    },
    /// Close an open document by ID.
    Close { doc_id: String },
    /// Read file content from open buffer or disk/remote.
    Read { target: String },
    /// Replace buffer content for a file/resource (`--content`, `--file`, or `--stdin`).
    Write {
        target: String,
        /// Inline UTF-8 content string.
        #[arg(long, conflicts_with_all = ["file", "stdin"])]
        content: Option<String>,
        /// Path to a local file whose UTF-8 contents will be written (avoids ARG_MAX).
        #[arg(long, conflicts_with_all = ["content", "stdin"])]
        file: Option<PathBuf>,
        /// Read replacement UTF-8 content from standard input (avoids ARG_MAX).
        #[arg(long, conflicts_with_all = ["content", "file"])]
        stdin: bool,
    },
    /// Save an open document (or active document if omitted).
    Save {
        doc_id: Option<String>,
        #[arg(long)]
        force: bool,
    },
    /// Save all dirty open documents.
    SaveAll,
    /// Compute git diff for a local repository.
    Diff {
        #[arg(long)]
        dir: Option<String>,
        #[arg(long, value_enum, default_value = "all")]
        scope: DiffScopeArg,
    },
    /// Manage cross-file editable multibuffer sessions.
    Multibuffer {
        #[command(subcommand)]
        command: MultibufferCommand,
    },
    /// Manage reviewed hunks, review notes, and Review Basket export.
    Review {
        #[command(subcommand)]
        command: ReviewCommand,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum DiffScopeArg {
    Staged,
    Working,
    All,
}

impl From<DiffScopeArg> for DiffScope {
    fn from(value: DiffScopeArg) -> Self {
        match value {
            DiffScopeArg::Staged => DiffScope::Staged,
            DiffScopeArg::Working => DiffScope::Working,
            DiffScopeArg::All => DiffScope::All,
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum MultibufferCommand {
    /// Open a multibuffer from `<file:start:end>` slice specs.
    Open {
        #[arg(required = true)]
        slices: Vec<String>,
    },
    /// Save all dirty files inside the active multibuffer.
    Save,
}

#[derive(Debug, Subcommand)]
pub enum ReviewCommand {
    /// Mark or unmark a diff hunk as reviewed.
    Mark {
        hunk_id: String,
        #[arg(long)]
        unmark: bool,
    },
    /// Add an anchored review note.
    NoteAdd {
        resource: String,
        line: usize,
        body: String,
        #[arg(long)]
        hunk: Option<String>,
    },
    /// List all review notes.
    Notes,
    /// Remove a review note by ID.
    NoteRemove { id: String },
    /// Export the Review Basket and optionally attach it as a context chip to a session.
    Send { session_id: Option<String> },
}

// =============================================================================
// 4. HOST
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum HostCommand {
    /// List all known cloud/SSH hosts.
    List,
    /// Get a host by ID or alias.
    Get { id_or_alias: String },
    /// Add a new SSH cloud host.
    Add {
        #[arg(long)]
        alias: String,
        #[arg(long)]
        hostname: String,
        #[arg(long)]
        id: Option<String>,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        user: Option<String>,
        #[arg(long, default_value_t = 22)]
        port: u16,
        #[arg(long, default_value = "linux")]
        os: String,
        #[arg(long)]
        identity: Option<String>,
        #[arg(long)]
        default_dir: Option<String>,
        #[arg(long)]
        proxy_jump: Option<String>,
    },
    /// Update an existing SSH cloud host.
    Update {
        #[arg(long)]
        id: String,
        #[arg(long)]
        alias: String,
        #[arg(long)]
        hostname: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        user: Option<String>,
        #[arg(long, default_value_t = 22)]
        port: u16,
        #[arg(long, default_value = "linux")]
        os: String,
        #[arg(long)]
        identity: Option<String>,
        #[arg(long)]
        default_dir: Option<String>,
        #[arg(long)]
        proxy_jump: Option<String>,
    },
    /// Remove a host by ID or alias.
    Remove { id: String },
    /// Import/reload hosts from `~/.ssh/config` or a custom SSH config path.
    ImportSshConfig {
        #[arg(long)]
        path: Option<String>,
    },
    /// Probe connectivity, latency, and OS of a single host.
    Probe { id_or_alias: String },
    /// Probe all hosts concurrently.
    ProbeAll,
    /// Execute a command on a remote host.
    Exec {
        id_or_alias: String,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        timeout_ms: Option<u64>,
        #[arg(required = true, trailing_var_arg = true)]
        cmd: Vec<String>,
    },
}

// =============================================================================
// 5. TERMINAL
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum TerminalCommand {
    /// List all managed terminal sessions (attached and background).
    List,
    /// Spawn a new local or remote SSH terminal.
    New {
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        cmd: Option<String>,
        #[arg(long)]
        cols: Option<u16>,
        #[arg(long)]
        rows: Option<u16>,
        #[arg(long)]
        cell: Option<usize>,
    },
    /// Send text input to a terminal (appends newline unless `--no-newline`).
    Send {
        id: String,
        text: String,
        #[arg(long)]
        no_newline: bool,
    },
    /// Resize a terminal PTY & VT grid.
    Resize { id: String, cols: u16, rows: u16 },
    /// Read recent output lines from a terminal's VT scrollback/screen.
    Read {
        id: String,
        #[arg(long, default_value_t = 50)]
        lines: usize,
    },
    /// Kill a terminal session.
    Kill { id: String },
    /// Inspect or modify the 2D terminal grid layout.
    Grid {
        #[command(subcommand)]
        command: TerminalGridCommand,
    },
    /// Enable or disable broadcast-input mode across visible grid cells.
    Broadcast {
        #[arg(value_enum)]
        state: ToggleStateArg,
    },
    /// Spawn SSH terminals for all configured cloud hosts into a 2D grid.
    OpenAllCloudHosts,
}

#[derive(Debug, Subcommand)]
pub enum TerminalGridCommand {
    /// Show the current 2D terminal grid spec.
    Get,
    /// Resize the 2D terminal grid (`rows` x `cols`, max 100 cells) without killing PTYs.
    Set { rows: u8, cols: u8 },
    /// Assign a live terminal to a grid cell index.
    Assign { cell_index: usize, term_id: String },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum ToggleStateArg {
    On,
    Off,
}

// =============================================================================
// 6. ENGINE
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum EngineCommand {
    /// List all 8 supported BYO-CLI engines.
    List,
    /// Probe one or all engines for binary path, version, and available models.
    Probe {
        #[arg(long)]
        engine: Option<String>,
        #[arg(long)]
        force: bool,
    },
    /// List models for a specific engine.
    Models {
        engine: String,
        #[arg(long)]
        force: bool,
    },
}

// =============================================================================
// 7. SESSION
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum SessionCommand {
    /// List AI sessions (optionally filtered by engine or cwd).
    List {
        #[arg(long)]
        engine: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
    },
    /// Get details for a single session.
    Get { id: String },
    /// Create a new AI session.
    Create {
        #[arg(long)]
        engine: String,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        #[arg(long)]
        title: Option<String>,
    },
    /// Send a prompt (and optional file context chips) to a session.
    Send {
        id: String,
        prompt: String,
        #[arg(long = "chip")]
        chips: Vec<String>,
    },
    /// Steer an active session turn (2-phase native or interrupt+reprompt).
    Steer { id: String, prompt: String },
    /// Soft-interrupt an active session turn.
    Interrupt { id: String },
    /// Change model and optional thinking effort for a session.
    SetModel {
        id: String,
        model: String,
        #[arg(long)]
        effort: Option<String>,
    },
    /// Attach a file/text context chip to a session (NEVER auto-sends).
    Attach {
        id: String,
        path: String,
        #[arg(long)]
        label: Option<String>,
    },
    /// Remove a pending context chip from a session.
    DetachChip { id: String, chip_id: String },
    /// Rename a session.
    Rename { id: String, title: String },
    /// Pin or unpin a session.
    Pin {
        id: String,
        #[arg(long)]
        unpin: bool,
    },
    /// Show ordered event history for a session.
    History {
        id: String,
        #[arg(long)]
        since: Option<u64>,
        #[arg(long)]
        limit: Option<usize>,
    },
    /// Stream live events from a session.
    Stream {
        id: String,
        #[arg(long)]
        since: Option<u64>,
        #[arg(long, default_value_t = 30)]
        timeout_secs: u64,
    },
    /// Delete a session.
    Delete { id: String },
}

// =============================================================================
// 8. SURFACE
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum SurfaceCommand {
    /// List registered central viewport surfaces.
    List,
    /// Mount a surface into the central viewport.
    Mount { id: String },
    /// Unmount a surface.
    Unmount { id: String },
    /// Dispatch a named action with optional JSON payload to a surface.
    Action {
        id: String,
        action: String,
        #[arg(long)]
        payload: Option<String>,
    },
    /// Inspect a surface's current declarative block snapshot.
    Snapshot { id: String },
}

// =============================================================================
// Conversion & Execution
// =============================================================================

/// Translates a parsed [`TopCommand`] into a typed [`IpcCommand`] (except `session stream`
/// and `terminal new --cmd`, which have dedicated helpers).
pub fn build_ipc_command(cmd: &TopCommand) -> Result<IpcCommand> {
    match cmd {
        TopCommand::App { command } => match command {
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
                    .map_err(|e| anyhow!("invalid preset '{preset}': {e}"))?;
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
                            anyhow!("--session-id is required when view is 'session'")
                        })?;
                        CenterViewKind::Session {
                            session_id: SessionId::new(id),
                        }
                    }
                    CenterViewArg::Surface => {
                        let id = surface_id.clone().ok_or_else(|| {
                            anyhow!("--surface-id is required when view is 'surface'")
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
        },

        TopCommand::Workspace { command } => match command {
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
        },

        TopCommand::Editor { command } => match command {
            EditorCommand::Tabs => Ok(IpcCommand::EditorListTabs),
            EditorCommand::Open {
                uri_or_path,
                line,
                column,
            } => Ok(IpcCommand::EditorOpen {
                resource: parse_resource(uri_or_path, None)?,
                line: *line,
                column: *column,
            }),
            EditorCommand::Close { doc_id } => Ok(IpcCommand::EditorClose {
                document_id: DocumentId::new(doc_id.clone()),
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
                content: resolve_editor_write_content(
                    content.as_deref(),
                    file.as_deref(),
                    *stdin,
                )?,
            }),
            EditorCommand::Save { doc_id, force: _ } => Ok(IpcCommand::EditorSave {
                document_id: doc_id.clone().map(DocumentId::new),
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
        },

        TopCommand::Host { command } => match command {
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
        },

        TopCommand::Terminal { command } => match command {
            TerminalCommand::List => Ok(IpcCommand::TerminalList),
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
            TerminalCommand::Resize { id, cols, rows } => Ok(IpcCommand::TerminalResize {
                terminal_id: TerminalId::new(id.clone()),
                cols: *cols,
                rows: *rows,
            }),
            TerminalCommand::Read { id, lines } => Ok(IpcCommand::TerminalReadBuffer {
                terminal_id: TerminalId::new(id.clone()),
                max_lines: Some(*lines),
            }),
            TerminalCommand::Kill { id } => Ok(IpcCommand::TerminalKill {
                terminal_id: TerminalId::new(id.clone()),
            }),
            TerminalCommand::Grid { command } => match command {
                TerminalGridCommand::Get => Ok(IpcCommand::TerminalGetGrid),
                TerminalGridCommand::Set { rows, cols } => {
                    let spec = TerminalGridSpec::new(*rows, *cols)
                        .map_err(|e| anyhow!("invalid terminal grid: {e}"))?;
                    Ok(IpcCommand::TerminalSetGrid { spec })
                }
                TerminalGridCommand::Assign {
                    cell_index,
                    term_id,
                } => Ok(IpcCommand::TerminalAssignCell {
                    cell_index: *cell_index,
                    terminal_id: TerminalId::new(term_id.clone()),
                }),
            },
            TerminalCommand::Broadcast { state } => Ok(IpcCommand::TerminalSetBroadcast {
                enabled: matches!(state, ToggleStateArg::On),
            }),
            TerminalCommand::OpenAllCloudHosts => Ok(IpcCommand::TerminalOpenAllCloudHosts),
        },

        TopCommand::Engine { command } => match command {
            EngineCommand::List => Ok(IpcCommand::EngineList),
            EngineCommand::Probe { engine, force: _ } => {
                let parsed = match engine {
                    Some(e) => Some(EngineKind::from_str(e).map_err(|err| anyhow!("{err}"))?),
                    None => None,
                };
                Ok(IpcCommand::EngineProbe { engine: parsed })
            }
            EngineCommand::Models { engine, force: _ } => {
                let parsed = EngineKind::from_str(engine).map_err(|err| anyhow!("{err}"))?;
                Ok(IpcCommand::EngineListModels { engine: parsed })
            }
        },

        TopCommand::Session { command } => match command {
            SessionCommand::List { engine, cwd } => {
                let parsed = match engine {
                    Some(e) => Some(EngineKind::from_str(e).map_err(|err| anyhow!("{err}"))?),
                    None => None,
                };
                Ok(IpcCommand::SessionList {
                    engine: parsed,
                    cwd: cwd.clone(),
                })
            }
            SessionCommand::Get { id } => Ok(IpcCommand::SessionGet {
                session_id: SessionId::new(id.clone()),
            }),
            SessionCommand::Create {
                engine,
                cwd,
                host,
                model,
                effort,
                title,
            } => {
                let parsed_engine = EngineKind::from_str(engine).map_err(|err| anyhow!("{err}"))?;
                let parsed_effort = match effort {
                    Some(e) => Some(ThinkingEffort::from_str(e).map_err(|err| anyhow!("{err}"))?),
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
            SessionCommand::Send { id, prompt, chips } => {
                let parsed_chips = chips
                    .iter()
                    .map(|p| make_file_chip(p, None))
                    .collect::<Vec<_>>();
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
            SessionCommand::Interrupt { id } => Ok(IpcCommand::SessionInterrupt {
                session_id: SessionId::new(id.clone()),
            }),
            SessionCommand::SetModel { id, model, effort } => {
                let parsed_effort = match effort {
                    Some(e) => Some(ThinkingEffort::from_str(e).map_err(|err| anyhow!("{err}"))?),
                    None => None,
                };
                Ok(IpcCommand::SessionSetModel {
                    session_id: SessionId::new(id.clone()),
                    model: model.clone(),
                    effort: parsed_effort,
                })
            }
            SessionCommand::Attach { id, path, label } => Ok(IpcCommand::SessionAttachChip {
                session_id: SessionId::new(id.clone()),
                chip: make_file_chip(path, label.as_deref()),
            }),
            SessionCommand::DetachChip { id, chip_id } => Ok(IpcCommand::SessionRemoveChip {
                session_id: SessionId::new(id.clone()),
                chip_id: chip_id.clone(),
            }),
            SessionCommand::Rename { id, title } => Ok(IpcCommand::SessionRename {
                session_id: SessionId::new(id.clone()),
                title: title.clone(),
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
            } => Ok(IpcCommand::SessionEvents {
                session_id: SessionId::new(id.clone()),
                since_seq: *since,
                limit: None,
            }),
            SessionCommand::Delete { id } => Ok(IpcCommand::SessionDelete {
                session_id: SessionId::new(id.clone()),
            }),
        },

        TopCommand::Surface { command } => match command {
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
        },
    }
}

/// Top-level CLI runner: tries live IPC socket first unless `--standalone`, otherwise boots
/// a local headless [`AexusRuntime`] and executes directly.
///
/// When `--socket <path>` is explicitly supplied without `--standalone`, fails fast with an
/// error if the target socket is not listening rather than silently falling back to standalone.
pub async fn run_cli(cli: Cli) -> Result<()> {
    let explicit_socket = cli.socket.is_some();
    let socket_path = cli
        .socket
        .clone()
        .unwrap_or_else(default_ipc_socket_path);
    let use_ipc = if cli.standalone || (cli.db.is_some() && !explicit_socket) {
        false
    } else if IpcClient::is_alive(&socket_path).await {
        true
    } else if explicit_socket {
        bail!(
            "IPC socket '{socket_path}' is not listening (pass --standalone to run headless)"
        );
    } else {
        false
    };

    // Special case: `session stream`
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
                        println!("{line}");
                    }
                } else {
                    println!("[#{}] {:?}", ev.seq, ev.kind);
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
            let val = runtime
                .execute(IpcCommand::SessionEvents {
                    session_id: SessionId::new(id.clone()),
                    since_seq: *since,
                    limit: None,
                })
                .await
                .map_err(|e| anyhow!("{e}"))?;
            print_output(&val, cli.json);
            return Ok(());
        }
    }

    let ipc_cmd = build_ipc_command(&cli.command)?;

    let value = if use_ipc {
        let resp = IpcClient::send(&socket_path, ipc_cmd).await?;
        if !resp.ok {
            bail!(
                "{}",
                resp.error.unwrap_or_else(|| "IPC command failed".to_owned())
            );
        }
        // If `terminal new --cmd <cmd>` was passed, send the initial command to the spawned terminal.
        if let TopCommand::Terminal {
            command: TerminalCommand::New { cmd: Some(init_cmd), .. },
        } = &cli.command
            && let Some(term_id) = resp.data.get("id").and_then(Value::as_str)
        {
            let _ = IpcClient::send(
                &socket_path,
                IpcCommand::TerminalWrite {
                    terminal_id: TerminalId::new(term_id),
                    data: format!("{init_cmd}\n"),
                },
            )
            .await;
        }
        resp.data
    } else {
        let runtime = AexusRuntime::boot_with_options(
            cli.db.clone(),
            PathBuf::from(&socket_path),
            tokio::runtime::Handle::current(),
        )?;
        execute_cli_with_runtime(&cli, &runtime).await?
    };

    print_output(&value, cli.json);
    Ok(())
}

/// Executes a parsed [`Cli`] directly against a provided [`AexusRuntime`] (ideal for tests and
/// embedded headless execution).
pub async fn execute_cli_with_runtime(cli: &Cli, runtime: &AexusRuntime) -> Result<Value> {
    let ipc_cmd = build_ipc_command(&cli.command)?;
    let value = runtime
        .execute(ipc_cmd)
        .await
        .map_err(|e| anyhow!("{e}"))?;

    if let TopCommand::Terminal {
        command: TerminalCommand::New { cmd: Some(init_cmd), .. },
    } = &cli.command
        && let Some(term_id) = value.get("id").and_then(Value::as_str)
    {
        let _ = runtime
            .execute(IpcCommand::TerminalWrite {
                terminal_id: TerminalId::new(term_id),
                data: format!("{init_cmd}\n"),
            })
            .await;
    }

    Ok(value)
}

fn print_output(value: &Value, json_mode: bool) {
    if json_mode {
        match serde_json::to_string(value) {
            Ok(s) => println!("{s}"),
            Err(_) => println!("{value}"),
        }
    } else if let Some(s) = value.as_str() {
        println!("{s}");
    } else {
        match serde_json::to_string_pretty(value) {
            Ok(s) => println!("{s}"),
            Err(_) => println!("{value}"),
        }
    }
}

pub fn parse_resource(input: &str, host: Option<&str>) -> Result<ResourceId> {
    let trimmed = input.trim();
    if trimmed.starts_with("file://") || trimmed.starts_with("aexus-ssh://") {
        return ResourceId::from_uri(trimmed)
            .map_err(|e| anyhow!("invalid resource URI '{trimmed}': {e}"));
    }
    if let Some(h) = host
        && !h.trim().is_empty()
        && h.trim() != HostId::LOCAL_ID
    {
        return Ok(ResourceId::remote(HostId::new(h.trim()), trimmed));
    }
    Ok(ResourceId::local(trimmed))
}

pub fn parse_excerpt_slice(spec: &str) -> Result<ExcerptSliceRequest> {
    let (rest, end_str) = spec
        .rsplit_once(':')
        .ok_or_else(|| anyhow!("expected <file:start:end>, got '{spec}'"))?;
    let (file_part, start_str) = rest
        .rsplit_once(':')
        .ok_or_else(|| anyhow!("expected <file:start:end>, got '{spec}'"))?;
    let start_line: usize = start_str
        .parse()
        .with_context(|| format!("invalid start line '{start_str}' in '{spec}'"))?;
    let end_line: usize = end_str
        .parse()
        .with_context(|| format!("invalid end line '{end_str}' in '{spec}'"))?;
    let resource = parse_resource(file_part, None)?;
    Ok(ExcerptSliceRequest::new(resource, start_line, end_line))
}

fn resolve_editor_write_content(
    content: Option<&str>,
    file: Option<&Path>,
    stdin: bool,
) -> Result<String> {
    match (content, file, stdin) {
        (Some(text), None, false) => Ok(text.to_owned()),
        (None, Some(path), false) => std::fs::read_to_string(path)
            .with_context(|| format!("failed to read content file '{}'", path.display())),
        (None, None, true) => {
            let mut buf = String::new();
            std::io::stdin()
                .read_to_string(&mut buf)
                .context("failed to read content from stdin")?;
            Ok(buf)
        }
        (None, None, false) => {
            bail!("editor write requires one of --content <STR>, --file <PATH>, or --stdin")
        }
        _ => bail!("editor write accepts only one of --content, --file, or --stdin"),
    }
}

fn current_dir_resource() -> ResourceId {
    let path = std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".to_owned());
    ResourceId::local(path)
}

fn make_file_chip(path: &str, label: Option<&str>) -> ContextChip {
    let derived_label = label
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            Path::new(path)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| path.to_owned())
        });
    ContextChip {
        id: format!("chip-{}", Uuid::new_v4()),
        label: derived_label,
        kind: ContextChipKind::File,
        payload: path.to_owned(),
    }
}
