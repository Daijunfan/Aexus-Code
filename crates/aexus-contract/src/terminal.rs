use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::ids::{HostId, ResourceId, SessionId, TerminalId};
use crate::session::EngineKind;

pub const TERMINAL_GRID_MIN_DIM: u8 = 1;
pub const TERMINAL_GRID_MAX_DIM: u8 = 20;
pub const TERMINAL_GRID_MAX_CELLS: usize = 100;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum TerminalGridError {
    #[error("grid rows {0} out of range (1..=20)")]
    InvalidRows(u8),
    #[error("grid cols {0} out of range (1..=20)")]
    InvalidCols(u8),
    #[error("grid cell count {0} exceeds hard cap of 100")]
    TooManyCells(usize),
    #[error("cell index {index} out of bounds for {total} cells")]
    CellOutOfBounds { index: usize, total: usize },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalCellAssignment {
    pub cell_index: usize,
    pub terminal_id: TerminalId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalGridSpec {
    pub rows: u8,
    pub cols: u8,
    #[serde(default)]
    pub cells: Vec<TerminalCellAssignment>,
    #[serde(default)]
    pub broadcast_input: bool,
}

impl TerminalGridSpec {
    pub fn new(rows: u8, cols: u8) -> Result<Self, TerminalGridError> {
        let spec = Self {
            rows,
            cols,
            cells: Vec::new(),
            broadcast_input: false,
        };
        spec.validate()?;
        Ok(spec)
    }

    pub const fn cell_count(&self) -> usize {
        (self.rows as usize) * (self.cols as usize)
    }

    /// Computes optimal `(rows, cols)` dimensions for `count` panes, clamped strictly
    /// within `1..=20` per dimension and `rows * cols <= 100`.
    pub fn optimal_dims(count: usize) -> (u8, u8) {
        let n = count.clamp(1, TERMINAL_GRID_MAX_CELLS);
        match n {
            1 => (1, 1),
            2 => (1, 2),
            3 => (1, 3),
            _ => {
                let cols = (n as f64).sqrt().ceil() as usize;
                let cols = cols.clamp(TERMINAL_GRID_MIN_DIM as usize, TERMINAL_GRID_MAX_DIM as usize);
                let rows = n
                    .div_ceil(cols)
                    .clamp(TERMINAL_GRID_MIN_DIM as usize, TERMINAL_GRID_MAX_DIM as usize);
                (rows as u8, cols as u8)
            }
        }
    }

    pub fn validate(&self) -> Result<(), TerminalGridError> {
        if !(TERMINAL_GRID_MIN_DIM..=TERMINAL_GRID_MAX_DIM).contains(&self.rows) {
            return Err(TerminalGridError::InvalidRows(self.rows));
        }
        if !(TERMINAL_GRID_MIN_DIM..=TERMINAL_GRID_MAX_DIM).contains(&self.cols) {
            return Err(TerminalGridError::InvalidCols(self.cols));
        }
        let total = self.cell_count();
        if total > TERMINAL_GRID_MAX_CELLS {
            return Err(TerminalGridError::TooManyCells(total));
        }
        for cell in &self.cells {
            if cell.cell_index >= total {
                return Err(TerminalGridError::CellOutOfBounds {
                    index: cell.cell_index,
                    total,
                });
            }
        }
        Ok(())
    }
}

impl Default for TerminalGridSpec {
    fn default() -> Self {
        Self {
            rows: 1,
            cols: 1,
            cells: Vec::new(),
            broadcast_input: false,
        }
    }
}

/// Distinguishes interactive user shell PTYs (bottom terminal panel / 2D grid)
/// from native coding-agent CLI PTYs (main-area Agent PTY tabs).
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TerminalKind {
    #[default]
    Shell,
    AgentSession {
        session_id: SessionId,
        engine: EngineKind,
    },
}

impl TerminalKind {
    #[inline]
    pub const fn is_shell(&self) -> bool {
        matches!(self, Self::Shell)
    }

    #[inline]
    pub const fn is_agent_session(&self) -> bool {
        matches!(self, Self::AgentSession { .. })
    }

    #[inline]
    pub fn agent_session_id(&self) -> Option<&SessionId> {
        match self {
            Self::AgentSession { session_id, .. } => Some(session_id),
            Self::Shell => None,
        }
    }

    #[inline]
    pub const fn agent_engine(&self) -> Option<EngineKind> {
        match self {
            Self::AgentSession { engine, .. } => Some(*engine),
            Self::Shell => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalSummary {
    pub id: TerminalId,
    pub title: String,
    pub host: HostId,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub attached_cell: Option<usize>,
    pub unread_output: bool,
    #[serde(default)]
    pub kind: TerminalKind,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub started_at_ms: i64,
    #[serde(default)]
    pub last_output_at_ms: i64,
    #[serde(default)]
    pub last_input_at_ms: i64,
    #[serde(default)]
    pub last_bell_at_ms: Option<i64>,
}

/// Inputs evaluated by the 5-level terminal routing resolver.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalRouteContext {
    pub sidebar_selected_host: Option<HostId>,
    pub active_cloud_host: Option<HostId>,
    pub active_session_cwd: Option<ResourceId>,
    pub active_file_workspace: Option<ResourceId>,
    pub fallback_cwd: String,
}

/// 5-level terminal target routing priority (1 = highest, 5 = fallback).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalRoutingLevel {
    /// Level 1: Explicit target / sidebar-selected host or cell binding.
    ExplicitTarget,
    /// Level 2: Active cloud host or active editor folder URI.
    ActiveCloudHost,
    /// Level 3: Active AI session working directory.
    ActiveSessionCwd,
    /// Level 4: Active file / IDE focused workspace folder.
    ActiveFileWorkspace,
    /// Level 5: Fallback local user home / default cwd.
    FallbackCwd,
}

impl TerminalRoutingLevel {
    pub const fn level(self) -> u8 {
        match self {
            Self::ExplicitTarget => 1,
            Self::ActiveCloudHost => 2,
            Self::ActiveSessionCwd => 3,
            Self::ActiveFileWorkspace => 4,
            Self::FallbackCwd => 5,
        }
    }
}
