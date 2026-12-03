//! Grid preset application, multi-host grid spawning (`TerminalGridSpec::optimal_dims`),
//! broadcast toggle, pane cycling/maximize, panel maximize, and transactional host switching.

use std::collections::HashSet;

use aexus_contract::{
    HostId, PanelId, TERMINAL_GRID_MAX_CELLS, TERMINAL_GRID_MAX_DIM, TERMINAL_GRID_MIN_DIM,
    TerminalGridSpec, TerminalId, TerminalKind,
};
use aexus_design::geometry::{STATUS_STRIP_HEIGHT_PX, TITLEBAR_HEIGHT_PX};
use aexus_terminal::{SpawnTerminalRequest, TerminalGridPreset};
use gpui::{Context, Window};

use crate::state::UiRefreshEvent;

use super::TerminalGridView;

impl TerminalGridView {
    pub(super) fn auto_assign_open_terminals(&mut self, cx: &mut Context<Self>) {
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            let total = reg.grid().cell_count();
            let shell_ids: Vec<TerminalId> =
                reg.list_shells().into_iter().map(|s| s.id).collect();
            for (idx, tid) in shell_ids.into_iter().take(total).enumerate() {
                let _ = reg.assign_cell(idx, &tid);
            }
            self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        }
        cx.notify();
    }

    pub(super) fn open_all_cloud_hosts(&mut self, cx: &mut Context<Self>) {
        self.grid_menu_open = false;
        self.sync_host_specs_into_registry();
        let hosts = self.ctx.remote_service.list_hosts();
        if hosts.is_empty() {
            self.ctx.set_status_notice("No cloud hosts configured", false);
            cx.notify();
            return;
        }
        let mut unique_hosts = Vec::with_capacity(hosts.len());
        let mut seen = HashSet::new();
        for host in hosts {
            if seen.insert(host.id.clone()) {
                unique_hosts.push(host);
            }
        }
        let count = unique_hosts.len().min(TERMINAL_GRID_MAX_CELLS);
        let (rows, cols) = TerminalGridSpec::optimal_dims(count);

        let mut spawned = 0usize;
        let mut reused = 0usize;
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            if let Err(err) = reg.set_grid(rows, cols) {
                self.ctx
                    .set_status_notice(format!("Grid resize failed: {err}"), true);
                cx.notify();
                return;
            }
            let existing_live: Vec<(TerminalId, HostId)> = reg
                .list_shells()
                .into_iter()
                .filter(|s| s.running)
                .map(|s| (s.id, s.host))
                .collect();
            let mut claimed: HashSet<TerminalId> = HashSet::new();

            for (idx, host) in unique_hosts.into_iter().take(count).enumerate() {
                if let Some((existing_tid, _)) = existing_live
                    .iter()
                    .find(|(tid, hid)| *hid == host.id && !claimed.contains(tid))
                {
                    claimed.insert(existing_tid.clone());
                    if reg.assign_cell(idx, existing_tid).is_ok() {
                        reused += 1;
                        continue;
                    }
                }
                let req = SpawnTerminalRequest {
                    host: host.id.clone(),
                    cwd: host.default_dir.clone(),
                    title: Some(host.alias.clone()),
                    cols: 80,
                    rows: 24,
                    cell_index: Some(idx),
                    kind: TerminalKind::Shell,
                    ..Default::default()
                };
                if let Ok(sum) = reg.spawn(req) {
                    claimed.insert(sum.id);
                    spawned += 1;
                }
            }
        }

        self.focused_cell = 0;
        self.maximized_cell = None;
        let msg = if reused > 0 {
            format!("Cloud hosts in {rows}×{cols} grid ({reused} reused, {spawned} spawned)")
        } else {
            format!("Opened {spawned} cloud hosts in {rows}×{cols} grid")
        };
        self.ctx.set_status_notice(msg, false);
        self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        cx.notify();
    }

    pub(super) fn set_exact_grid_dims(&mut self, rows: u8, cols: u8, cx: &mut Context<Self>) {
        let rows = rows.clamp(TERMINAL_GRID_MIN_DIM, TERMINAL_GRID_MAX_DIM);
        let cols = cols.clamp(TERMINAL_GRID_MIN_DIM, TERMINAL_GRID_MAX_DIM);
        if (rows as usize) * (cols as usize) > TERMINAL_GRID_MAX_CELLS {
            self.ctx.set_status_notice(
                format!("Max {TERMINAL_GRID_MAX_CELLS} logical grid cells"),
                false,
            );
            cx.notify();
            return;
        }
        let route_ctx = self.build_route_context();
        self.sync_host_specs_into_registry();
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            match reg.set_grid(rows, cols) {
                Ok(spec) => {
                    let total = spec.cell_count();
                    let detached: Vec<TerminalId> = reg
                        .list_shells()
                        .into_iter()
                        .filter(|s| s.attached_cell.is_none() && s.running)
                        .map(|s| s.id)
                        .collect();
                    let mut det_iter = detached.into_iter();
                    for cell_idx in 0..total {
                        let occupied = reg.grid().cells.iter().any(|a| a.cell_index == cell_idx);
                        if !occupied {
                            if let Some(existing_id) = det_iter.next() {
                                let _ = reg.assign_cell(cell_idx, &existing_id);
                            } else if total <= 9 {
                                let _ =
                                    reg.spawn_from_route(&route_ctx, None, 80, 24, Some(cell_idx));
                            }
                        }
                    }
                    self.focused_cell = self.focused_cell.min(total.saturating_sub(1));
                    self.maximized_cell = None;
                    self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
                }
                Err(err) => {
                    self.ctx.set_status_notice(err.to_string(), true);
                }
            }
        }
        cx.notify();
    }

    pub(super) fn apply_preset(&mut self, preset: TerminalGridPreset, cx: &mut Context<Self>) {
        let (rows, cols) = preset.dims();
        self.set_exact_grid_dims(rows, cols, cx);
    }

    pub(super) fn adjust_grid_dim(
        &mut self,
        delta_rows: i8,
        delta_cols: i8,
        cx: &mut Context<Self>,
    ) {
        let (cur_r, cur_c) = (
            self.projection.snapshot.grid.rows,
            self.projection.snapshot.grid.cols,
        );
        let next_rows = (cur_r as i16 + delta_rows as i16)
            .clamp(TERMINAL_GRID_MIN_DIM as i16, TERMINAL_GRID_MAX_DIM as i16)
            as u8;
        let next_cols = (cur_c as i16 + delta_cols as i16)
            .clamp(TERMINAL_GRID_MIN_DIM as i16, TERMINAL_GRID_MAX_DIM as i16)
            as u8;
        self.set_exact_grid_dims(next_rows, next_cols, cx);
    }

    pub(super) fn toggle_broadcast(&mut self, cx: &mut Context<Self>) {
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            let next = !reg.grid().broadcast_input;
            reg.set_broadcast(next);
            self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        }
        cx.notify();
    }

    pub(super) fn toggle_grid_menu(&mut self, cx: &mut Context<Self>) {
        self.context_menu = None;
        self.grid_menu_open = !self.grid_menu_open;
        self.matrix_hover = None;
        cx.notify();
    }

    pub(super) fn cycle_focused_pane(
        &mut self,
        delta: isize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let total = self.projection.snapshot.grid.cell_count();
        if total <= 1 {
            return;
        }
        let next = (self.focused_cell as isize + delta).rem_euclid(total as isize) as usize;
        self.focused_cell = next;
        if self.maximized_cell.is_some() {
            self.maximized_cell = Some(next);
        }
        self.focus_active_terminal(window, cx);
        cx.notify();
    }

    pub(super) fn toggle_maximize_cell(&mut self, cell_index: usize, cx: &mut Context<Self>) {
        self.context_menu = None;
        self.focused_cell = cell_index;
        if self.maximized_cell == Some(cell_index) {
            self.maximized_cell = None;
        } else {
            self.maximized_cell = Some(cell_index);
        }
        cx.notify();
    }

    pub(super) fn toggle_maximize_panel(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let win_h: f32 = window.bounds().size.height.into();
        let max_target = (win_h - TITLEBAR_HEIGHT_PX - STATUS_STRIP_HEIGHT_PX - 72.0).max(260.0);

        if let Ok(mut layout) = self.ctx.layout.write() {
            let mem = layout.active_memory_mut();
            mem.bottom_open = true;
            if let Some(prev_h) = self.saved_unmaximized_height.take() {
                mem.bottom_height = prev_h.clamp(120.0, max_target);
            } else if mem.bottom_height >= max_target - 24.0 {
                mem.bottom_height = 240.0;
            } else {
                self.saved_unmaximized_height = Some(mem.bottom_height);
                mem.bottom_height = max_target;
            }
            layout.bump_epoch();
        }
        self.ctx.persist_layout();
        self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
        cx.notify();
    }

    pub(crate) fn is_panel_maximized(&self, window: &Window) -> bool {
        if self.saved_unmaximized_height.is_some() {
            return true;
        }
        let win_h: f32 = window.bounds().size.height.into();
        let max_target = (win_h - TITLEBAR_HEIGHT_PX - STATUS_STRIP_HEIGHT_PX - 72.0).max(260.0);
        self.ctx
            .layout
            .read()
            .map(|l| l.active_memory().bottom_height >= max_target - 24.0)
            .unwrap_or(false)
    }

    pub(super) fn close_bottom_panel(&mut self, cx: &mut Context<Self>) {
        self.grid_menu_open = false;
        self.context_menu = None;
        self.find.open = false;
        self.find.matches.clear();
        self.find.active_idx = None;
        self.clear_canvas_find_highlights(cx);
        self.ctx.set_panel_open(PanelId::Bottom, false);
        self.ctx.request_editor_focus();
        cx.notify();
    }

    pub(super) fn switch_focused_host(&mut self, target_host: HostId, cx: &mut Context<Self>) {
        self.grid_menu_open = false;
        let Some(term_id) = self.focused_terminal_id() else {
            self.ctx
                .set_status_notice("Select or spawn a terminal pane first", false);
            cx.notify();
            return;
        };
        self.sync_host_specs_into_registry();
        let target_cwd = if target_host.is_local() {
            self.ctx
                .current_workspace()
                .filter(|w| w.root.is_local())
                .map(|w| w.root.path)
        } else {
            self.ctx
                .remote_service
                .get_host(&target_host)
                .and_then(|h| h.default_dir)
        };

        let res = self
            .ctx
            .terminal_registry
            .write()
            .map_err(|_| "terminal registry lock poisoned".to_owned())
            .and_then(|mut reg| {
                reg.switch_terminal_host(&term_id, target_host, target_cwd)
                    .map_err(|e| e.to_string())
            });

        match res {
            Ok(summary) => {
                self.ctx.set_status_notice(
                    format!("Switched {} → {}", summary.title, summary.host.as_str()),
                    false,
                );
                self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
            }
            Err(err) => {
                self.ctx
                    .set_status_notice(format!("Host switch failed: {err}"), true);
            }
        }
        cx.notify();
    }
}
