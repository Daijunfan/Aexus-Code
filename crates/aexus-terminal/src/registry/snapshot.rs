use std::collections::HashMap;

use aexus_contract::{
    HostId, SessionId, TerminalGridSpec, TerminalId, TerminalKind, TerminalSummary,
};

use crate::pty_session::SshHostKeyPolicy;
use crate::vt_actor::{DEFAULT_SCROLLBACK_LINES, DEFAULT_VT_CHANNEL_CAPACITY};

/// Built-in terminal grid layout presets (`1x1`, `1x2`, `2x1`, `2x2`, `2x3`, `3x3`, `4x4`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TerminalGridPreset {
    Grid1x1,
    Grid1x2,
    Grid2x1,
    Grid2x2,
    Grid2x3,
    Grid3x3,
    Grid4x4,
}

impl TerminalGridPreset {
    pub const ALL: [Self; 7] = [
        Self::Grid1x1,
        Self::Grid1x2,
        Self::Grid2x1,
        Self::Grid2x2,
        Self::Grid2x3,
        Self::Grid3x3,
        Self::Grid4x4,
    ];

    pub const fn dims(self) -> (u8, u8) {
        match self {
            Self::Grid1x1 => (1, 1),
            Self::Grid1x2 => (1, 2),
            Self::Grid2x1 => (2, 1),
            Self::Grid2x2 => (2, 2),
            Self::Grid2x3 => (2, 3),
            Self::Grid3x3 => (3, 3),
            Self::Grid4x4 => (4, 4),
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Grid1x1 => "1x1",
            Self::Grid1x2 => "1x2",
            Self::Grid2x1 => "2x1",
            Self::Grid2x2 => "2x2",
            Self::Grid2x3 => "2x3",
            Self::Grid3x3 => "3x3",
            Self::Grid4x4 => "4x4",
        }
    }

    pub fn from_label(label: &str) -> Option<Self> {
        match label.trim().to_ascii_lowercase().as_str() {
            "1x1" => Some(Self::Grid1x1),
            "1x2" => Some(Self::Grid1x2),
            "2x1" => Some(Self::Grid2x1),
            "2x2" => Some(Self::Grid2x2),
            "2x3" => Some(Self::Grid2x3),
            "3x3" => Some(Self::Grid3x3),
            "4x4" => Some(Self::Grid4x4),
            _ => None,
        }
    }

    pub fn to_spec(self) -> TerminalGridSpec {
        let (rows, cols) = self.dims();
        TerminalGridSpec::new(rows, cols).expect("built-in grid preset is always valid")
    }
}

/// Request parameters for spawning a new terminal inside [`super::TerminalRegistry`].
#[derive(Debug, Clone)]
pub struct SpawnTerminalRequest {
    pub host: HostId,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub cols: u16,
    pub rows: u16,
    pub cell_index: Option<usize>,
    pub scrollback_lines: usize,
    pub channel_capacity: usize,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    pub program_override: Option<(String, Vec<String>)>,
    pub remote_command: Option<String>,
    pub ssh_host_key_policy: Option<SshHostKeyPolicy>,
    pub kind: TerminalKind,
}

impl Default for SpawnTerminalRequest {
    fn default() -> Self {
        Self {
            host: HostId::local(),
            cwd: None,
            title: None,
            cols: 80,
            rows: 24,
            cell_index: None,
            scrollback_lines: DEFAULT_SCROLLBACK_LINES,
            channel_capacity: DEFAULT_VT_CHANNEL_CAPACITY,
            env: Vec::new(),
            env_remove: Vec::new(),
            program_override: None,
            remote_command: None,
            ssh_host_key_policy: None,
            kind: TerminalKind::Shell,
        }
    }
}

/// Generation-stamped immutable snapshot of [`super::TerminalRegistry`] state (**PERF-05**).
///
/// Cached as an `Arc<TerminalRegistrySnapshot>` inside `TerminalRegistry` and rebuilt lazily
/// only on structural mutations so `TerminalGridView::render()` performs zero per-frame HashMaps,
/// sorts, or summary clones.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalRegistrySnapshot {
    pub generation: u64,
    pub grid: TerminalGridSpec,
    /// All terminals in creation order (shells + agent sessions).
    pub terminals: Vec<TerminalSummary>,
    /// Bottom-panel user shell terminals (`TerminalKind::Shell`) in creation order.
    pub shells: Vec<TerminalSummary>,
    /// Native coding-agent PTY terminals (`TerminalKind::AgentSession`) in creation order.
    pub agent_sessions: Vec<TerminalSummary>,
    /// Pre-indexed O(1) lookup into [`Self::terminals`].
    pub index_by_id: HashMap<TerminalId, usize>,
    /// Pre-indexed O(1) lookup into [`Self::shells`].
    pub shell_index_by_id: HashMap<TerminalId, usize>,
    /// Pre-indexed O(1) lookup from bottom grid `cell_index` to index in [`Self::shells`].
    pub cell_to_shell_index: HashMap<usize, usize>,
}

impl TerminalRegistrySnapshot {
    /// Looks up any terminal summary in O(1).
    pub fn get(&self, id: &TerminalId) -> Option<&TerminalSummary> {
        self.index_by_id.get(id).and_then(|&idx| self.terminals.get(idx))
    }

    /// Looks up the shell terminal assigned to bottom grid `cell_index` in O(1).
    pub fn shell_at_cell(&self, cell_index: usize) -> Option<&TerminalSummary> {
        self.cell_to_shell_index
            .get(&cell_index)
            .and_then(|&idx| self.shells.get(idx))
    }

    /// Looks up the live/most-recent agent session terminal bound to `session_id`.
    pub fn terminal_for_session(&self, session_id: &SessionId) -> Option<&TerminalSummary> {
        self.agent_sessions
            .iter()
            .rev()
            .find(|s| s.running && s.kind.agent_session_id() == Some(session_id))
            .or_else(|| {
                self.agent_sessions
                    .iter()
                    .rev()
                    .find(|s| s.kind.agent_session_id() == Some(session_id))
            })
    }
}
