//! Native PTY/ConPTY + interactive SSH terminal engine backed by a single-actor
//! `alacritty_terminal` VT parser thread, completely decoupled from 2D grid layouts.
//! Zero GPUI dependencies.

pub mod error;
pub mod pty_session;
pub mod registry;
pub mod routing;
pub mod vt_actor;

pub const CRATE_NAME: &str = "aexus-terminal";

pub use error::TerminalError;
pub use pty_session::{
    DEFAULT_TERMINATE_GRACE, PtySession, PtySpawnConfig, REMOTE_POSIX_AUGMENTED_PATH,
    SshHostKeyPolicy, augmented_path_env, build_command, build_ssh_command, build_ssh_pty_command,
    ssh_control_socket_path,
};
pub use registry::{
    SpawnTerminalRequest, TerminalGridPreset, TerminalRegistry, TerminalRegistrySnapshot,
};
pub use routing::{resolve_terminal_target, resolve_terminal_target_with_hosts};
pub use vt_actor::{
    DEFAULT_SCROLLBACK_LINES, DEFAULT_VT_CHANNEL_CAPACITY, TerminalCellSnapshot, TerminalColor,
    TerminalCursorShape, TerminalRenderSnapshot, TerminalRowSnapshot, TerminalSearchMatch,
    TerminalSearchOutcome, VT_FRAME_BUDGET_MS, VtActorConfig, VtActorHandle, VtNotifyCallback,
};
