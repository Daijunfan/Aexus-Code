use clap::{Subcommand, ValueEnum};

// =============================================================================
// 5. TERMINAL
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum TerminalCommand {
    /// List managed shell terminals (pass `--include-agents` to include native Agent PTYs).
    List {
        #[arg(long)]
        include_agents: bool,
    },
    /// Spawn a new local or remote SSH shell terminal.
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
    /// Send named control/navigation keys (`ctrl+c`, `shift+enter`, `esc`, `up`, `enter`, ...).
    Keys {
        id: String,
        #[arg(required = true)]
        keys: Vec<String>,
    },
    /// Resize a terminal PTY & VT grid.
    Resize { id: String, cols: u16, rows: u16 },
    /// Read recent output lines from a terminal's VT scrollback/screen.
    Read {
        id: String,
        #[arg(long, default_value_t = 50)]
        lines: usize,
    },
    /// Clear scrollback and visible screen above the active prompt (`Cmd+K`).
    Clear { id: String },
    /// Scroll terminal scrollback viewport (`--delta`, `--top`, or `--bottom`).
    Scroll {
        id: String,
        #[arg(long, allow_hyphen_values = true)]
        delta: Option<i32>,
        #[arg(long, conflicts_with_all = ["delta", "bottom"])]
        top: bool,
        #[arg(long, conflicts_with_all = ["delta", "top"])]
        bottom: bool,
    },
    /// Transactionally switch a live terminal to another host/cwd (`create -> ready -> swap -> dispose`).
    #[command(name = "switch-host")]
    SwitchHost {
        id: String,
        #[arg(long)]
        host: String,
        #[arg(long)]
        cwd: Option<String>,
    },
    /// Kill a terminal session.
    Kill { id: String },
    /// Inspect or modify the 2D terminal grid layout.
    Grid {
        #[command(subcommand)]
        command: TerminalGridCommand,
    },
    /// Enable or disable broadcast-input mode across visible shell grid cells.
    Broadcast {
        #[arg(value_enum)]
        state: ToggleStateArg,
    },
    /// Spawn SSH terminals for all configured cloud hosts into a 2D grid.
    #[command(name = "open-all-cloud-hosts")]
    OpenAllCloudHosts,
}

#[derive(Debug, Subcommand)]
pub enum TerminalGridCommand {
    /// Show the current 2D terminal grid spec.
    Get,
    /// Resize the 2D terminal grid (`rows` x `cols`, max 100 cells) without killing PTYs.
    Set { rows: u8, cols: u8 },
    /// Apply a grid preset (`1x1`, `1x2`, `2x1`, `2x2`, `2x3`, `3x3`, `4x4`, or `RxC`).
    Preset { preset: String },
    /// Assign a live shell terminal to a grid cell index.
    Assign { cell_index: usize, term_id: String },
    /// Swap the assignments of two grid cells.
    Swap { cell_a: usize, cell_b: usize },
    /// Detach a terminal from a grid cell without killing it.
    Detach { cell_index: usize },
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
    /// Check binary, version, session store readability, discovered count, and native PTY preview.
    Doctor {
        #[arg(long)]
        engine: Option<String>,
    },
}

// =============================================================================
// 7. SESSION
// =============================================================================

#[derive(Debug, Subcommand)]
pub enum SessionCommand {
    /// Run local and/or remote SSH session discovery across all 8 engines.
    Discover {
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        force: bool,
    },
    /// List AI sessions (defaults to visible sessions; pass `--hidden` or `--include-hidden`).
    List {
        #[arg(long)]
        engine: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        hidden: bool,
        #[arg(long = "include-hidden")]
        include_hidden: bool,
        #[arg(long = "active-only")]
        active_only: bool,
    },
    /// List all currently active coding agent sessions (live native PTYs + running headless turns).
    Active {
        #[arg(long)]
        engine: Option<String>,
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        project: Option<String>,
    },
    /// Get details for a single session.
    Get { id: String },
    /// Create a new AI session (alias: `new`).
    #[command(visible_alias = "new")]
    Create {
        #[arg(long)]
        engine: String,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        #[arg(long)]
        mode: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        headless: bool,
        #[arg(long)]
        open: bool,
    },
    /// Open or resume a session's native coding agent CLI inside a live PTY tab.
    Open {
        id: String,
        #[arg(long)]
        cols: Option<u16>,
        #[arg(long)]
        rows: Option<u16>,
        #[arg(long = "no-focus")]
        no_focus: bool,
    },
    /// Attach to a native coding agent PTY (or with `<path>` attach a legacy file context chip).
    Attach {
        id: String,
        path: Option<String>,
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        cols: Option<u16>,
        #[arg(long)]
        rows: Option<u16>,
        #[arg(long = "in-app")]
        in_app: bool,
    },
    /// Write text input to a running native Agent PTY.
    Write {
        id: String,
        text: String,
        #[arg(long = "no-newline")]
        no_newline: bool,
        #[arg(long)]
        raw: bool,
    },
    /// Send terminal key sequences (`ctrl+c`, `shift+enter`, `esc`, `enter`, ...) to a native Agent PTY.
    Keys {
        id: String,
        #[arg(required = true)]
        keys: Vec<String>,
    },
    /// Read rendered VT screen + scrollback lines from a running native Agent PTY.
    Read {
        id: String,
        #[arg(long, default_value_t = 50)]
        lines: usize,
    },
    /// Resize a running native Agent PTY.
    Resize { id: String, cols: u16, rows: u16 },
    /// Detach a session's center tab while keeping its PTY/turn alive in the background.
    Detach { id: String },
    /// Soft-interrupt a running native Agent PTY (`Ctrl+C`) or headless turn (alias: `stop`).
    #[command(visible_alias = "stop")]
    Interrupt { id: String },
    /// Terminate a running native Agent PTY process group or headless turn without deleting history.
    Kill { id: String },
    /// Kill a stale/exited native Agent PTY and relaunch it with `--resume`.
    Restart { id: String },
    /// Rename a session persistently (pass `--reset` to restore the original auto title).
    Rename {
        id: String,
        title: Option<String>,
        #[arg(long)]
        reset: bool,
        #[arg(long = "sync-native")]
        sync_native: bool,
    },
    /// Soft-remove / hide a session from its project list (zero disk touch, 100% restorable).
    #[command(visible_alias = "remove")]
    Hide {
        id: String,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        stop: bool,
    },
    /// Restore one or all (`--all`) soft-removed sessions back into their project folder.
    #[command(visible_alias = "unhide")]
    Restore {
        id: Option<String>,
        #[arg(long)]
        all: bool,
        #[arg(long)]
        project: Option<String>,
    },
    /// Assign a session to a specific project/workspace folder and optional ADE group.
    Assign {
        id: String,
        #[arg(long)]
        project: String,
        #[arg(long)]
        group: Option<String>,
    },
    /// Send a programmatic headless prompt (and optional file context chips) to a session.
    Send {
        id: String,
        prompt: String,
        #[arg(long = "chip")]
        chips: Vec<String>,
    },
    /// Steer an active headless session turn (2-phase native or interrupt+reprompt).
    Steer { id: String, prompt: String },
    /// Change model and optional thinking effort for a session.
    #[command(name = "set-model")]
    SetModel {
        id: String,
        model: String,
        #[arg(long)]
        effort: Option<String>,
    },
    /// Set runtime mode (`native_pty`/`headless_rpc`) or execution/permission mode (`plan`/`bypass`/...).
    #[command(name = "set-mode")]
    SetMode { id: String, mode: String },
    /// Clear in-memory and persisted event history for a session.
    Clear { id: String },
    /// Attach a file/text context chip to a session (NEVER auto-sends).
    #[command(name = "attach-chip")]
    AttachChip {
        id: String,
        path: String,
        #[arg(long)]
        label: Option<String>,
    },
    /// Remove a pending context chip from a session.
    #[command(name = "detach-chip")]
    DetachChip { id: String, chip_id: String },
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
    /// Stream live events from a session over push-based IPC.
    Stream {
        id: String,
        #[arg(long)]
        since: Option<u64>,
        #[arg(long, default_value_t = 30)]
        timeout_secs: u64,
    },
    /// Permanently delete a session (requires `--permanent --yes` for on-disk deletion, or `--yes`).
    Delete {
        id: String,
        #[arg(long)]
        permanent: bool,
        #[arg(long)]
        yes: bool,
        #[arg(long = "force-local-only")]
        force_local_only: bool,
    },
}

// =============================================================================
// 8. SURFACE & 9. DIAG & INTERNAL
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

#[derive(Debug, Subcommand)]
pub enum DiagCommand {
    /// Show process, memory, terminal, session, and SQLite DB/WAL metrics.
    Metrics,
    /// Run full health diagnostics across SQLite WAL, IPC latency, SSH, and all 8 engines.
    Doctor,
}

#[derive(Debug, Subcommand)]
pub enum InternalCommand {
    /// Built-in interactive DSH TTY bridge driving `dsh --profile acp` / `dsh --profile headless`.
    #[command(name = "dsh-tui")]
    DshTui {
        #[arg(long, default_value = ".")]
        cwd: String,
        #[arg(long = "session-id")]
        session_id: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
        #[arg(long)]
        mode: Option<String>,
    },
}
