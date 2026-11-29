use std::collections::HashMap;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use aexus_contract::{
    HostId, HostSpec, TerminalCellAssignment, TerminalGridError, TerminalGridSpec, TerminalId,
    TerminalRouteContext, TerminalRoutingLevel, TerminalSummary,
};

use crate::error::TerminalError;
use crate::pty_session::{PtySession, PtySpawnConfig};
use crate::routing::resolve_terminal_target_with_hosts;
use crate::vt_actor::{
    DEFAULT_SCROLLBACK_LINES, DEFAULT_VT_CHANNEL_CAPACITY, TerminalRenderSnapshot,
};

const DEFAULT_SWITCH_READINESS_WINDOW: Duration = Duration::from_millis(60);
const SWITCH_POLL_INTERVAL: Duration = Duration::from_millis(5);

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

/// Request parameters for spawning a new terminal inside [`TerminalRegistry`].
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
    pub program_override: Option<(String, Vec<String>)>,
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
            program_override: None,
        }
    }
}

struct ManagedTerminal {
    id: TerminalId,
    title: String,
    host: HostId,
    cwd: String,
    cols: u16,
    rows: u16,
    session: Arc<PtySession>,
    last_seen_generation: u64,
    created_order: u64,
}

impl ManagedTerminal {
    fn summary(&self, attached_cell: Option<usize>) -> TerminalSummary {
        let snap = self.session.snapshot();
        let title = snap
            .title
            .as_deref()
            .filter(|t| !t.trim().is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| self.title.clone());
        TerminalSummary {
            id: self.id.clone(),
            title,
            host: self.host.clone(),
            cwd: self.cwd.clone(),
            cols: self.cols,
            rows: self.rows,
            running: self.session.is_running(),
            exit_code: self.session.exit_code(),
            attached_cell,
            unread_output: snap.generation > self.last_seen_generation,
        }
    }
}

/// Terminal session registry decoupled from 2D grid layouts (**Structural Fix #4**).
///
/// Resizing or changing `TerminalGridSpec` (`1..=20 × 1..=20`, max 100 logical cells)
/// NEVER kills detached terminals — excess terminals remain alive as background/tab
/// sessions and can be reattached to any grid cell at any time.
pub struct TerminalRegistry {
    sessions: HashMap<TerminalId, ManagedTerminal>,
    grid: TerminalGridSpec,
    hosts: HashMap<HostId, HostSpec>,
    next_order: u64,
}

impl Default for TerminalRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalRegistry {
    pub fn new() -> Self {
        Self {
            sessions: HashMap::new(),
            grid: TerminalGridSpec::default(),
            hosts: HashMap::new(),
            next_order: 1,
        }
    }

    /// Registers or updates a `HostSpec` used for remote SSH terminal spawns and host switches.
    pub fn register_host_spec(&mut self, spec: HostSpec) {
        self.hosts.insert(spec.id.clone(), spec);
    }

    /// Removes a previously registered `HostSpec`.
    pub fn remove_host_spec(&mut self, host_id: &HostId) -> Option<HostSpec> {
        self.hosts.remove(host_id)
    }

    /// Spawns a new live terminal session and optionally attaches it to a grid cell.
    pub fn spawn(&mut self, req: SpawnTerminalRequest) -> Result<TerminalSummary, TerminalError> {
        if let Some(cell_index) = req.cell_index {
            let total = self.grid.cell_count();
            if cell_index >= total {
                return Err(TerminalError::Grid(TerminalGridError::CellOutOfBounds {
                    index: cell_index,
                    total,
                }));
            }
        }

        let cols = req.cols.max(1);
        let rows = req.rows.max(1);
        let host_spec = self.hosts.get(&req.host).cloned();
        let cwd_display = req.cwd.clone().unwrap_or_else(|| {
            if req.host.is_local() {
                dirs::home_dir()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| ".".to_owned())
            } else {
                "~".to_owned()
            }
        });

        let session = PtySession::spawn(PtySpawnConfig {
            host: req.host.clone(),
            host_spec,
            cwd: req.cwd.clone(),
            cols,
            rows,
            scrollback_lines: req.scrollback_lines,
            channel_capacity: req.channel_capacity,
            env: req.env,
            program_override: req.program_override,
        })?;

        let id = TerminalId::generate();
        let order = self.next_order;
        self.next_order = self.next_order.saturating_add(1);

        let title = req
            .title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| format!("Terminal {order}"));

        let managed = ManagedTerminal {
            id: id.clone(),
            title,
            host: req.host,
            cwd: cwd_display,
            cols,
            rows,
            session: Arc::new(session),
            last_seen_generation: 0,
            created_order: order,
        };

        self.sessions.insert(id.clone(), managed);

        if let Some(cell_index) = req.cell_index {
            self.assign_cell_internal(cell_index, &id);
        }

        let attached_cell = self.attached_cell_of(&id);
        Ok(self.sessions[&id].summary(attached_cell))
    }

    /// Resolves target host/cwd via 5-level smart routing and spawns a terminal there.
    pub fn spawn_from_route(
        &mut self,
        ctx: &TerminalRouteContext,
        title: Option<String>,
        cols: u16,
        rows: u16,
        cell_index: Option<usize>,
    ) -> Result<(TerminalSummary, TerminalRoutingLevel), TerminalError> {
        let (host, cwd, level) = resolve_terminal_target_with_hosts(ctx, Some(&self.hosts));
        let summary = self.spawn(SpawnTerminalRequest {
            host,
            cwd: Some(cwd),
            title,
            cols,
            rows,
            cell_index,
            ..Default::default()
        })?;
        Ok((summary, level))
    }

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
                assignment.cell_index < total && self.sessions.contains_key(&assignment.terminal_id)
            })
            .cloned()
            .collect();
        self.grid = next_spec;
        Ok(self.grid.clone())
    }

    /// Replaces the grid specification while preserving all live terminal sessions.
    pub fn apply_grid_spec(
        &mut self,
        mut spec: TerminalGridSpec,
    ) -> Result<TerminalGridSpec, TerminalError> {
        spec.validate()?;
        spec.cells
            .retain(|a| self.sessions.contains_key(&a.terminal_id));
        self.grid = spec;
        Ok(self.grid.clone())
    }

    /// Enables or disables broadcast-input mode on the grid spec.
    pub fn set_broadcast(&mut self, enabled: bool) {
        self.grid.broadcast_input = enabled;
    }

    /// Attaches or swaps any live terminal into `cell_index` and resizes its PTY cleanly.
    /// Any previous occupant of `cell_index` is detached (NEVER killed).
    pub fn assign_cell(
        &mut self,
        cell_index: usize,
        terminal_id: &TerminalId,
    ) -> Result<(), TerminalError> {
        let (cols, rows) = self
            .sessions
            .get(terminal_id)
            .map(|m| (m.cols, m.rows))
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        self.assign_cell_with_size(cell_index, terminal_id, cols, rows)
    }

    /// Attaches or swaps any live terminal into `cell_index` and resizes its PTY to `(cols, rows)`.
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
        if !self.sessions.contains_key(terminal_id) {
            return Err(TerminalError::NotFound(terminal_id.clone()));
        }

        self.assign_cell_internal(cell_index, terminal_id);

        if let Some(managed) = self.sessions.get_mut(terminal_id) {
            let cols = cols.max(1);
            let rows = rows.max(1);
            managed.cols = cols;
            managed.rows = rows;
            if managed.session.is_running() {
                managed.session.resize(cols, rows)?;
            }
        }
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
        Ok(existing)
    }

    /// Transactionally switches a live terminal to a new host/cwd using
    /// **`create -> ready -> swap -> dispose`**.
    ///
    /// If spawning or readiness fails, the original live terminal stays 100% intact
    /// (same PTY, same VT snapshot, same grid cell assignment) and an error is returned.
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
        let (cols, rows) = self
            .sessions
            .get(terminal_id)
            .map(|m| (m.cols, m.rows))
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;

        let host_spec = self.hosts.get(&new_host).cloned();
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
        let new_session = PtySession::spawn(PtySpawnConfig {
            host: new_host.clone(),
            host_spec,
            cwd: new_cwd,
            cols,
            rows,
            program_override,
            ..Default::default()
        })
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

        // Phase 4: DISPOSE — terminate old PTY only after swap succeeded.
        let _ = old_session.kill();
        drop(old_session);

        let attached_cell = self.attached_cell_of(terminal_id);
        Ok(self.sessions[terminal_id].summary(attached_cell))
    }

    /// Writes input bytes to a single terminal by ID.
    pub fn write(&self, terminal_id: &TerminalId, data: &[u8]) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        managed.session.write_input(data)
    }

    /// Sends input bytes simultaneously to all currently assigned visible grid cells.
    /// Returns the IDs of terminals that received the broadcast.
    pub fn broadcast(&self, data: &[u8]) -> Result<Vec<TerminalId>, TerminalError> {
        let total = self.grid.cell_count();
        let mut delivered = Vec::new();
        for assignment in &self.grid.cells {
            if assignment.cell_index >= total {
                continue;
            }
            if let Some(managed) = self.sessions.get(&assignment.terminal_id) {
                managed.session.write_input(data)?;
                delivered.push(assignment.terminal_id.clone());
            }
        }
        Ok(delivered)
    }

    /// Resizes a terminal's PTY and VT grid.
    pub fn resize(
        &mut self,
        terminal_id: &TerminalId,
        cols: u16,
        rows: u16,
    ) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get_mut(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        let cols = cols.max(1);
        let rows = rows.max(1);
        managed.cols = cols;
        managed.rows = rows;
        managed.session.resize(cols, rows)
    }

    /// Returns the latest immutable VT render snapshot for a terminal.
    pub fn snapshot(
        &self,
        terminal_id: &TerminalId,
    ) -> Result<Arc<TerminalRenderSnapshot>, TerminalError> {
        let managed = self
            .sessions
            .get(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        Ok(managed.session.snapshot())
    }

    /// Scrolls a terminal's visible viewport by `delta_lines` (positive = up into scrollback
    /// history, negative = down toward live bottom).
    pub fn scroll_display(
        &self,
        id: &TerminalId,
        delta_lines: i32,
    ) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        managed.session.scroll_display(delta_lines);
        Ok(())
    }

    /// Scrolls a terminal's visible viewport back to the live bottom (`display_offset == 0`).
    pub fn scroll_to_bottom(&self, id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        managed.session.scroll_to_bottom();
        Ok(())
    }

    /// Extracts selected text from the terminal's latest render snapshot between inclusive
    /// cell coordinates `(start_row, start_col)` and `(end_row, end_col)`.
    pub fn extract_text_range(
        &self,
        id: &TerminalId,
        start_row: usize,
        start_col: usize,
        end_row: usize,
        end_col: usize,
    ) -> Option<String> {
        let managed = self.sessions.get(id)?;
        let snap = managed.session.snapshot();
        Some(snap.extract_text_range(start_row, start_col, end_row, end_col))
    }

    /// Marks the terminal's current snapshot generation as seen (clears `unread_output`).
    pub fn mark_seen(&mut self, terminal_id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get_mut(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        managed.last_seen_generation = managed.session.snapshot().generation;
        Ok(())
    }

    /// Reads the last `max_lines` lines from a terminal's scrollback + screen.
    pub fn read_recent_lines(
        &self,
        terminal_id: &TerminalId,
        max_lines: usize,
    ) -> Result<Vec<String>, TerminalError> {
        let managed = self
            .sessions
            .get(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        Ok(managed.session.read_recent_lines(max_lines))
    }

    /// Explicitly kills and removes a terminal session from the registry.
    pub fn kill(&mut self, terminal_id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .remove(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        self.grid
            .cells
            .retain(|assignment| &assignment.terminal_id != terminal_id);
        managed.session.kill()
    }

    /// Returns a summary for a single terminal if present.
    pub fn get(&self, terminal_id: &TerminalId) -> Option<TerminalSummary> {
        let attached_cell = self.attached_cell_of(terminal_id);
        self.sessions.get(terminal_id).map(|m| m.summary(attached_cell))
    }

    /// Lists all terminals in creation order (both attached and detached background sessions).
    pub fn list(&self) -> Vec<TerminalSummary> {
        let mut entries: Vec<&ManagedTerminal> = self.sessions.values().collect();
        entries.sort_by_key(|m| m.created_order);
        entries
            .into_iter()
            .map(|m| {
                let cell = self.attached_cell_of(&m.id);
                m.summary(cell)
            })
            .collect()
    }

    /// Total number of terminal sessions currently managed (attached + detached).
    pub fn session_count(&self) -> usize {
        self.sessions.len()
    }

    /// Number of currently running (alive) terminal sessions.
    pub fn live_count(&self) -> usize {
        self.sessions
            .values()
            .filter(|m| m.session.is_running())
            .count()
    }

    fn attached_cell_of(&self, terminal_id: &TerminalId) -> Option<usize> {
        self.grid
            .cells
            .iter()
            .find(|a| &a.terminal_id == terminal_id)
            .map(|a| a.cell_index)
    }

    fn assign_cell_internal(&mut self, cell_index: usize, terminal_id: &TerminalId) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_scroll_and_extract_text_range() {
        let mut registry = TerminalRegistry::new();
        let unknown = TerminalId::generate();

        assert!(matches!(
            registry.scroll_display(&unknown, 5),
            Err(TerminalError::NotFound(_))
        ));
        assert!(matches!(
            registry.scroll_to_bottom(&unknown),
            Err(TerminalError::NotFound(_))
        ));
        assert_eq!(registry.extract_text_range(&unknown, 0, 0, 0, 5), None);

        #[cfg(not(windows))]
        let program_override = Some((
            "/bin/sh".to_owned(),
            vec![
                "-c".to_owned(),
                "printf 'Alpha Beta\\r\\nGamma Delta\\r\\nEpsilon Zeta\\r\\n'; i=1; while [ $i -le 40 ]; do printf 'HIST_%02d\\r\\n' $i; i=$((i+1)); done; sleep 2".to_owned(),
            ],
        ));
        #[cfg(windows)]
        let program_override = Some((
            "cmd.exe".to_owned(),
            vec![
                "/C".to_owned(),
                "echo Alpha Beta & echo Gamma Delta & echo Epsilon Zeta & for /L %i in (1,1,40) do @echo HIST_%i & ping -n 3 127.0.0.1 >nul".to_owned(),
            ],
        ));

        let summary = registry
            .spawn(SpawnTerminalRequest {
                cols: 60,
                rows: 10,
                program_override,
                ..Default::default()
            })
            .expect("spawn test terminal");

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let snap = registry.snapshot(&summary.id).expect("snapshot");
            if snap.visible_text().contains("HIST_40") && snap.history_size > 0 {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }

        let snap_bottom = registry.snapshot(&summary.id).expect("snapshot at bottom");
        assert!(snap_bottom.history_size > 0);
        assert_eq!(snap_bottom.display_offset, 0);

        // Find the row containing HIST_40 and extract a single-line and multi-line range.
        let row_40 = snap_bottom
            .rows_data
            .iter()
            .position(|r| r.text.contains("HIST_40"))
            .expect("HIST_40 visible in bottom snapshot");
        assert_eq!(
            registry.extract_text_range(&summary.id, row_40, 0, row_40, 6),
            Some("HIST_40".to_owned())
        );
        if row_40 >= 1 {
            let multi = registry
                .extract_text_range(&summary.id, row_40 - 1, 0, row_40, 6)
                .expect("multi-line extract");
            assert!(
                multi.contains("HIST_39\nHIST_40"),
                "expected multi-line extraction to contain HIST_39\\nHIST_40, got: {multi:?}"
            );
        }

        // Scroll up via registry and verify display_offset updates.
        registry
            .scroll_display(&summary.id, 15)
            .expect("scroll_display");
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            let snap = registry.snapshot(&summary.id).expect("snapshot");
            if snap.display_offset == 15 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let snap_scrolled = registry.snapshot(&summary.id).expect("scrolled snapshot");
        assert_eq!(snap_scrolled.display_offset, 15);
        assert!(!snap_scrolled.cursor_visible);

        // Scroll back to bottom via registry.
        registry
            .scroll_to_bottom(&summary.id)
            .expect("scroll_to_bottom");
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            let snap = registry.snapshot(&summary.id).expect("snapshot");
            if snap.display_offset == 0 {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let snap_back = registry.snapshot(&summary.id).expect("bottom snapshot");
        assert_eq!(snap_back.display_offset, 0);

        registry.kill(&summary.id).expect("kill test terminal");
    }
}
