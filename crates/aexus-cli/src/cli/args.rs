use std::path::PathBuf;

use aexus_contract::{DiffScope, PanelId};
use clap::{Parser, Subcommand, ValueEnum};

pub use super::args_runtime::{
    DiagCommand, EngineCommand, InternalCommand, SessionCommand, SurfaceCommand, TerminalCommand,
    TerminalGridCommand, ToggleStateArg,
};

/// Complete `aexus-code` CLI controlling the headless workbench engine directly or over IPC.
#[derive(Debug, Parser)]
#[command(
    name = "aexus-code",
    version,
    about = "Aexus Code — Native GPUI IDE & Multi-Engine AI Workbench CLI"
)]
pub struct Cli {
    /// Emit compact single-line JSON output on stdout (NDJSON for streaming commands).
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

    /// Fail fast (exit code 4) if the IPC server is not listening instead of falling back.
    #[arg(long = "ipc-only", global = true, conflicts_with = "standalone")]
    pub ipc_only: bool,

    #[command(subcommand)]
    pub command: TopCommand,
}

#[derive(Debug, Subcommand)]
pub enum TopCommand {
    /// Application lifecycle, layout, mode, theme, zoom, focus, inspection, and daemon.
    App {
        #[command(subcommand)]
        command: AppCommand,
    },
    /// Workspace / project folder management, file listing, search, worktrees, and git status.
    #[command(visible_alias = "project")]
    Workspace {
        #[command(subcommand)]
        command: WorkspaceCommand,
    },
    /// Editor tabs, writable buffers, file ops, git diff, multibuffer, and review basket.
    Editor {
        #[command(subcommand)]
        command: EditorCommand,
    },
    /// Zero-server SSH/SFTP cloud host catalog, probing, exec, and remote file operations.
    Host {
        #[command(subcommand)]
        command: HostCommand,
    },
    /// Native PTY/SSH terminals, 2D terminal grid, and broadcast input.
    Terminal {
        #[command(subcommand)]
        command: TerminalCommand,
    },
    /// AI CLI engine discovery, probing, models, and diagnostics.
    Engine {
        #[command(subcommand)]
        command: EngineCommand,
    },
    /// Multi-engine AI coding sessions (native PTYs, active status, lifecycle, steering, streaming).
    Session {
        #[command(subcommand)]
        command: SessionCommand,
    },
    /// Extensible central viewport surfaces (`welcome`, `external-slot`, etc.).
    Surface {
        #[command(subcommand)]
        command: SurfaceCommand,
    },
    /// Runtime telemetry metrics and end-to-end health diagnostics.
    Diag {
        #[command(subcommand)]
        command: DiagCommand,
    },
    /// Run a pure headless background IPC server daemon (alias for `app daemon`).
    Daemon,
    /// Internal runtime helpers invoked by Aexus Code itself.
    #[command(hide = true)]
    Internal {
        #[command(subcommand)]
        command: InternalCommand,
    },
    /// Positional open: open directories as workspaces or `file[:line[:col]]` in the editor.
    #[command(external_subcommand)]
    Open(Vec<String>),
}

// =============================================================================
// 1. APP
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum AppCommand {
    /// Ping the workbench runtime.
    Ping,
    /// Show runtime status, layout state, open tabs, active terminals, and active/total sessions.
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
    /// Get or adjust global UI zoom (`in`, `out`, `reset`, `get`, `set <pct|factor>`, or `<pct>`).
    Zoom {
        action: String,
        value: Option<String>,
    },
    /// Focus a workbench panel (`left`, `bottom`, `right`, `editor`, or `clear`).
    Focus { target: Option<String> },
    /// Inspect live GUI / runtime state snapshot (with optional element bounds).
    Inspect {
        #[arg(long)]
        include_bounds: bool,
    },
    /// Run a headless IPC server daemon until `app quit` or termination signal.
    Daemon,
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
    Preset { preset: String },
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
// 2. WORKSPACE / PROJECT
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum WorkspaceCommand {
    /// List registered workspace/project folders with session counts.
    List,
    /// Open and activate a local or remote workspace/project folder.
    #[command(visible_alias = "add")]
    Open {
        path: String,
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        name: Option<String>,
    },
    /// Close and unregister a workspace/project folder by ID, name, or path (never deletes disk files).
    #[command(visible_alias = "remove")]
    Close { id: String },
    /// Select an active workspace/project folder by ID, name, or path.
    Select { id: String },
    /// Focus a single workspace/project folder (or `--clear` to restore multi-root).
    Focus {
        id: Option<String>,
        #[arg(long)]
        clear: bool,
    },
    /// Rename a workspace/project folder's display label.
    Rename { id: String, name: String },
    /// Reorder workspace/project folders by ID, name, or path.
    Reorder {
        #[arg(required = true)]
        ids: Vec<String>,
    },
    /// Collapse or expand a workspace/project folder in the sidebar.
    Collapse {
        id: String,
        #[arg(long)]
        expand: bool,
    },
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
    /// Show Git branch, ahead/behind, and staged/unstaged/untracked summary.
    #[command(name = "git-status")]
    GitStatus {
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
    /// Open a local file or remote `aexus-ssh://` resource (supports `file:line[:col]`).
    Open {
        uri_or_path: String,
        #[arg(long)]
        line: Option<usize>,
        #[arg(long)]
        column: Option<usize>,
    },
    /// Close an open document by ID or path.
    Close { doc_id: String },
    /// Close all open editor tabs.
    #[command(name = "close-all")]
    CloseAll,
    /// Reopen the most recently closed editor tab (`Shift+Cmd+T`).
    Reopen,
    /// Create a new untitled editor buffer (`Cmd+N`).
    New {
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        content: Option<String>,
    },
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
    #[command(name = "save-all")]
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
    /// Create, mkdir, rename, or delete local/remote workspace files.
    Fs {
        #[command(subcommand)]
        command: EditorFsCommand,
    },
}

#[derive(Debug, Subcommand)]
pub enum EditorFsCommand {
    /// Create or overwrite a file (local path or `aexus-ssh://` URI).
    Create {
        path: String,
        #[arg(long)]
        content: Option<String>,
    },
    /// Create a directory recursively.
    Mkdir { path: String },
    /// Rename or move a file or directory.
    Rename { path: String, new_path: String },
    /// Delete a file or directory.
    Delete { path: String },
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
    #[command(name = "note-add")]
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
    #[command(name = "note-remove")]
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
    #[command(name = "import-ssh-config")]
    ImportSshConfig {
        #[arg(long)]
        path: Option<String>,
    },
    /// Probe connectivity, latency, and OS of a single host.
    Probe { id_or_alias: String },
    /// Probe all hosts concurrently.
    #[command(name = "probe-all")]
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
    /// List files in a remote directory over SFTP.
    Ls {
        host: String,
        path: String,
        #[arg(long)]
        fresh: bool,
    },
    /// Read a remote UTF-8 text file over SFTP.
    Read { host: String, path: String },
    /// Write a remote UTF-8 text file over SFTP (`--content`, `--file`, or `--stdin`).
    Write {
        host: String,
        path: String,
        #[arg(long, conflicts_with_all = ["file", "stdin"])]
        content: Option<String>,
        #[arg(long, conflicts_with_all = ["content", "stdin"])]
        file: Option<PathBuf>,
        #[arg(long, conflicts_with_all = ["content", "file"])]
        stdin: bool,
    },
    /// Copy files between local and remote SSH endpoints (`aexus-ssh://` or `host:/path`).
    Copy { src: String, dst: String },
    /// Set per-host OpenSSH `StrictHostKeyChecking` policy (`accept-new`, `strict`, `off`, `inherit`).
    #[command(name = "key-policy")]
    KeyPolicy { host: String, policy: String },
}
