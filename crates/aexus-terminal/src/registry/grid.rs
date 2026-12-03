use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use aexus_contract::{
    HostId, TerminalCellAssignment, TerminalGridError, TerminalGridSpec, TerminalId,
    TerminalSummary,
};

use crate::error::TerminalError;
use crate::pty_session::{PtySession, PtySpawnConfig};

use super::snapshot::TerminalGridPreset;
use super::{DEFAULT_SWITCH_READINESS_WINDOW, SWITCH_POLL_INTERVAL, TerminalRegistry};

impl TerminalRegistry {
    /// Returns the current grid specification.
    pub fn grid(&self) -> &TerminalGridSpec {
        &self.grid
    }

    /// Applies a built-in grid preset without killing any detached terminals.
    pub fn apply_preset(
        &mut self,
        preset: TerminalGridPreset,
    ) -> Result<TerminalGridSpec, TerminalError> {
        let (rows, cols) = preset.dims();
        self.set_grid(rows, cols)
    }

    /// Resizes the logical terminal grid (`1..=20 × 1..=20`, max 100 cells).
    ///
    /// **Structural Fix #4**: Excess terminals whose cell index falls outside the
    /// new grid are simply detached (`attached_cell = None`) and NEVER killed.
    /// They remain alive in the registry and can be reattached to any cell later.
    pub fn set_grid(&mut self, rows: u8, cols: u8) -> Result<TerminalGridSpec, TerminalError> {
        let mut next_spec = TerminalGridSpec::new(rows, cols)?;
        let total = next_spec.cell_count();
        next_spec.broadcast_input = self.grid.broadcast_input;
        next_spec.cells = self
            .grid
            .cells
            .iter()
            .filter(|assignment| {
                assignment.cell_index < total
                    && self
                        .sessions
                        .get(&assignment.terminal_id)
                        .is_some_and(|m| m.kind.is_shell())
            })
            .cloned()
            .collect();
        self.ensure_cell_zero_populated(&mut next_spec.cells, total);
        self.grid = next_spec;
        self.invalidate_snapshot();
        Ok(self.grid.clone())
    }

    /// Replaces the grid specification while preserving all live terminal sessions.
    ///
    /// When `spec.cells` is empty (e.g. layout-only resize such as `1x1 -> 1x2`), preserves all
    /// existing live shell cell assignments that fit within `rows * cols` and auto-mounts an
    /// active/first live shell into cell `0` if cell `0` would otherwise be empty (`C-16`).
    /// AgentSession PTYs are never allowed into bottom shell grid cells.
    pub fn apply_grid_spec(
        &mut self,
        mut spec: TerminalGridSpec,
    ) -> Result<TerminalGridSpec, TerminalError> {
        spec.validate()?;
        let total = spec.cell_count();
        if spec.cells.is_empty() {
            spec.cells = self
                .grid
                .cells
                .iter()
                .filter(|assignment| {
                    assignment.cell_index < total
                        && self
                            .sessions
                            .get(&assignment.terminal_id)
                            .is_some_and(|m| m.kind.is_shell())
                })
                .cloned()
                .collect();
            self.ensure_cell_zero_populated(&mut spec.cells, total);
        } else {
            spec.cells.retain(|a| {
                a.cell_index < total
                    && self
                        .sessions
                        .get(&a.terminal_id)
                        .is_some_and(|m| m.kind.is_shell())
            });
        }
        spec.cells.sort_by_key(|a| a.cell_index);
        self.grid = spec;
        self.invalidate_snapshot();
        Ok(self.grid.clone())
    }

    fn ensure_cell_zero_populated(
        &self,
        cells: &mut Vec<TerminalCellAssignment>,
        total: usize,
    ) {
        if total == 0 || cells.iter().any(|a| a.cell_index == 0) {
            return;
        }
        let mut candidates: Vec<(&TerminalId, bool, u64)> = self
            .sessions
            .iter()
            .filter(|(id, m)| m.kind.is_shell() && !cells.iter().any(|a| &a.terminal_id == *id))
            .map(|(id, m)| (id, m.session.is_running(), m.created_order))
            .collect();
        candidates.sort_by_key(|(_, running, order)| (!*running, *order));
        if let Some((tid, _, _)) = candidates.first() {
            cells.push(TerminalCellAssignment {
                cell_index: 0,
                terminal_id: (*tid).clone(),
            });
            cells.sort_by_key(|a| a.cell_index);
        }
    }

    /// Enables or disables broadcast-input mode on the grid spec.
    pub fn set_broadcast(&mut self, enabled: bool) {
        if self.grid.broadcast_input != enabled {
            self.grid.broadcast_input = enabled;
            self.invalidate_snapshot();
        }
    }

    /// Attaches or swaps any live shell terminal into `cell_index` without emitting redundant
    /// stale-dimension `SIGWINCH` signals. Any previous occupant is detached (NEVER killed).
    /// Rejects `TerminalKind::AgentSession` terminals.
    pub fn assign_cell(
        &mut self,
        cell_index: usize,
        terminal_id: &TerminalId,
    ) -> Result<(), TerminalError> {
        let total = self.grid.cell_count();
        if cell_index >= total {
            return Err(TerminalError::Grid(TerminalGridError::CellOutOfBounds {
                index: cell_index,
                total,
            }));
        }
        let Some(target) = self.sessions.get(terminal_id) else {
            return Err(TerminalError::NotFound(terminal_id.clone()));
        };
        if !target.kind.is_shell() {
            return Err(TerminalError::AgentNotGridAssignable(terminal_id.clone()));
        }

        let prev_occupant_dims = self
            .grid
            .cells
            .iter()
            .find(|a| a.cell_index == cell_index && &a.terminal_id != terminal_id)
            .and_then(|a| self.sessions.get(&a.terminal_id))
            .map(|m| (m.cols, m.rows));

        if let Some((cols, rows)) = prev_occupant_dims
            && let Some(managed) = self.sessions.get_mut(terminal_id)
        {
            let cols = cols.max(1);
            let rows = rows.max(1);
            if managed.cols != cols || managed.rows != rows {
                if managed.session.is_running() {
                    managed.session.resize(cols, rows)?;
                }
                managed.cols = cols;
                managed.rows = rows;
            }
        }

        self.assign_cell_internal(cell_index, terminal_id);
        self.invalidate_snapshot();
        Ok(())
    }

    /// Swaps the assignments of two cells in the active grid (used by pane drag/swap).
    pub fn swap_cells(&mut self, cell_a: usize, cell_b: usize) -> Result<(), TerminalError> {
        let total = self.grid.cell_count();
        if cell_a >= total {
            return Err(TerminalError::Grid(TerminalGridError::CellOutOfBounds {
                index: cell_a,
                total,
            }));
        }
        if cell_b >= total {
            return Err(TerminalError::Grid(TerminalGridError::CellOutOfBounds {
                index: cell_b,
                total,
            }));
        }
        if cell_a == cell_b {
            return Ok(());
        }
        let id_a = self
            .grid
            .cells
            .iter()
            .find(|a| a.cell_index == cell_a)
            .map(|a| a.terminal_id.clone());
        let id_b = self
            .grid
            .cells
            .iter()
            .find(|a| a.cell_index == cell_b)
            .map(|a| a.terminal_id.clone());
        self.grid
            .cells
            .retain(|a| a.cell_index != cell_a && a.cell_index != cell_b);
        if let Some(tid) = id_a {
            self.grid.cells.push(TerminalCellAssignment {
                cell_index: cell_b,
                terminal_id: tid,
            });
        }
        if let Some(tid) = id_b {
            self.grid.cells.push(TerminalCellAssignment {
                cell_index: cell_a,
                terminal_id: tid,
            });
        }
        self.grid.cells.sort_by_key(|a| a.cell_index);
        self.invalidate_snapshot();
        Ok(())
    }

    /// Attaches or swaps any live shell terminal into `cell_index` and resizes its PTY to `(cols, rows)`.
    /// Rejects `TerminalKind::AgentSession` terminals.
    pub fn assign_cell_with_size(
        &mut self,
        cell_index: usize,
        terminal_id: &TerminalId,
        cols: u16,
        rows: u16,
    ) -> Result<(), TerminalError> {
        let total = self.grid.cell_count();
        if cell_index >= total {
            return Err(TerminalError::Grid(TerminalGridError::CellOutOfBounds {
                index: cell_index,
                total,
            }));
        }
        let Some(target) = self.sessions.get(terminal_id) else {
            return Err(TerminalError::NotFound(terminal_id.clone()));
        };
        if !target.kind.is_shell() {
            return Err(TerminalError::AgentNotGridAssignable(terminal_id.clone()));
        }

        if let Some(managed) = self.sessions.get_mut(terminal_id) {
            let cols = cols.max(1);
            let rows = rows.max(1);
            if managed.cols != cols || managed.rows != rows {
                if managed.session.is_running() {
                    managed.session.resize(cols, rows)?;
                }
                managed.cols = cols;
                managed.rows = rows;
            }
        }

        self.assign_cell_internal(cell_index, terminal_id);
        self.invalidate_snapshot();
        Ok(())
    }

    /// Detaches whatever terminal is assigned to `cell_index` without killing it.
    pub fn detach_cell(&mut self, cell_index: usize) -> Result<Option<TerminalId>, TerminalError> {
        let total = self.grid.cell_count();
        if cell_index >= total {
            return Err(TerminalError::Grid(TerminalGridError::CellOutOfBounds {
                index: cell_index,
                total,
            }));
        }
        let existing = self
            .grid
            .cells
            .iter()
            .position(|a| a.cell_index == cell_index)
            .map(|pos| self.grid.cells.remove(pos).terminal_id);
        if existing.is_some() {
            self.invalidate_snapshot();
        }
        Ok(existing)
    }

    /// Sends input bytes simultaneously to all currently assigned visible bottom-grid
    /// `TerminalKind::Shell` cells. NEVER delivers to `TerminalKind::AgentSession` PTYs.
    pub fn broadcast(&self, data: &[u8]) -> Result<Vec<TerminalId>, TerminalError> {
        let total = self.grid.cell_count();
        let mut delivered = Vec::new();
        for assignment in &self.grid.cells {
            if assignment.cell_index >= total {
                continue;
            }
            if let Some(managed) = self.sessions.get(&assignment.terminal_id)
                && managed.kind.is_shell()
            {
                managed.session.write_input(data)?;
                delivered.push(assignment.terminal_id.clone());
            }
        }
        Ok(delivered)
    }

    /// Transactionally switches a live terminal to a new host/cwd using
    /// **`create -> ready -> swap -> dispose`**.
    pub fn switch_terminal_host(
        &mut self,
        terminal_id: &TerminalId,
        new_host: HostId,
        new_cwd: Option<String>,
    ) -> Result<TerminalSummary, TerminalError> {
        self.switch_terminal_host_with_options(
            terminal_id,
            new_host,
            new_cwd,
            None,
            DEFAULT_SWITCH_READINESS_WINDOW,
        )
    }

    /// Transactional host switch with customizable command override and readiness probe window.
    pub fn switch_terminal_host_with_options(
        &mut self,
        terminal_id: &TerminalId,
        new_host: HostId,
        new_cwd: Option<String>,
        program_override: Option<(String, Vec<String>)>,
        readiness_window: Duration,
    ) -> Result<TerminalSummary, TerminalError> {
        let (cols, rows, kind) = self
            .sessions
            .get(terminal_id)
            .map(|m| (m.cols, m.rows, m.kind.clone()))
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;

        let host_spec = self.resolve_host_spec(&new_host).cloned();
        let ssh_host_key_policy = self.host_key_policy_for(&new_host, host_spec.as_ref());
        let cwd_display = new_cwd.clone().unwrap_or_else(|| {
            if new_host.is_local() {
                dirs::home_dir()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| ".".to_owned())
            } else {
                "~".to_owned()
            }
        });

        // Phase 1: CREATE — spawn replacement PTY without touching the existing live session.
        let new_session = PtySession::spawn_with_notifier(
            PtySpawnConfig {
                host: new_host.clone(),
                host_spec,
                cwd: new_cwd,
                cols,
                rows,
                program_override,
                ssh_host_key_policy,
                kind,
                ..Default::default()
            },
            self.dirty_notifier.clone(),
        )
        .map_err(|err| TerminalError::SwitchHostFailed {
            terminal_id: terminal_id.clone(),
            target_host: new_host.clone(),
            reason: err.to_string(),
        })?;

        // Phase 2: READY — ensure the replacement session did not immediately crash/fail.
        let deadline = Instant::now() + readiness_window;
        loop {
            if !new_session.is_running() {
                let code = new_session.exit_code();
                if code != Some(0) {
                    let _ = new_session.kill();
                    return Err(TerminalError::SwitchHostFailed {
                        terminal_id: terminal_id.clone(),
                        target_host: new_host,
                        reason: format!(
                            "replacement PTY exited before ready (exit_code={code:?})"
                        ),
                    });
                }
                break;
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(SWITCH_POLL_INTERVAL);
        }

        // Phase 3: SWAP — atomically replace the live session while keeping ID & cell binding.
        let old_session = {
            let managed = self
                .sessions
                .get_mut(terminal_id)
                .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
            let old = std::mem::replace(&mut managed.session, Arc::new(new_session));
            managed.host = new_host;
            managed.cwd = cwd_display;
            managed.last_seen_generation = 0;
            old
        };
        self.invalidate_snapshot();

        // Phase 4: DISPOSE — terminate old PTY only after swap succeeded.
        let _ = old_session.kill();
        drop(old_session);

        let attached_cell = self.attached_cell_of(terminal_id);
        Ok(self.sessions[terminal_id].summary(attached_cell))
    }

    pub(super) fn assign_cell_internal(&mut self, cell_index: usize, terminal_id: &TerminalId) {
        self.grid
            .cells
            .retain(|a| a.cell_index != cell_index && &a.terminal_id != terminal_id);
        self.grid.cells.push(TerminalCellAssignment {
            cell_index,
            terminal_id: terminal_id.clone(),
        });
        self.grid.cells.sort_by_key(|a| a.cell_index);
    }
}
