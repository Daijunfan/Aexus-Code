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
pub use pty_session::{PtySession, PtySpawnConfig, build_command, build_ssh_command};
pub use registry::{SpawnTerminalRequest, TerminalGridPreset, TerminalRegistry};
pub use routing::{resolve_terminal_target, resolve_terminal_target_with_hosts};
pub use vt_actor::{
    DEFAULT_SCROLLBACK_LINES, DEFAULT_VT_CHANNEL_CAPACITY, TerminalCellSnapshot, TerminalColor,
    TerminalRenderSnapshot, TerminalRowSnapshot, VtActorConfig, VtActorHandle,
};
