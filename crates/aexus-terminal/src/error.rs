use aexus_contract::{HostId, TerminalGridError, TerminalId};
use thiserror::Error;

/// Errors returned by `aexus-terminal` operations.
#[derive(Debug, Error)]
pub enum TerminalError {
    #[error("terminal not found: {0}")]
    NotFound(TerminalId),

    #[error("invalid terminal grid: {0}")]
    Grid(#[from] TerminalGridError),

    #[error("failed to spawn PTY session: {0}")]
    SpawnFailed(String),

    #[error("failed to write to terminal PTY: {0}")]
    WriteFailed(String),

    #[error("failed to resize terminal PTY: {0}")]
    ResizeFailed(String),

    #[error("terminal session is closed: {0}")]
    SessionClosed(TerminalId),

    #[error("agent session terminal cannot be assigned to bottom shell grid: {0}")]
    AgentNotGridAssignable(TerminalId),

    #[error("failed to switch terminal {terminal_id} to host {target_host}: {reason}")]
    SwitchHostFailed {
        terminal_id: TerminalId,
        target_host: HostId,
        reason: String,
    },

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}
