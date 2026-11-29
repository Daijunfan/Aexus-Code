//! Bottom 2D Terminal Grid (`TerminalGridView`) — Structural Fix #4.
//!
//! Renders an authentic 35px VS Code `TERMINAL` panel header with only 4 monochrome
//! SVG icon buttons (`+`, split/grid popover, trash, close) and an arbitrary
//! `1..=20 × 1..=20` (max 100 cells) 2D grid of live PTY/SSH terminals via GPUI
//! `canvas`, completely decoupled from `TerminalRegistry` so shrinking `4×4 -> 1×1`
//! NEVER kills detached PTYs.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aexus_contract::{
    HostId, ResourceId, TERMINAL_GRID_MAX_CELLS, TERMINAL_GRID_MAX_DIM, TERMINAL_GRID_MIN_DIM,
    TerminalId, TerminalRouteContext, TerminalSummary,
};
use aexus_design::TerminalAnsiPalette;
use aexus_design::geometry::PANEL_HEADER_HEIGHT_PX;
use aexus_terminal::{
    SpawnTerminalRequest, TerminalColor, TerminalGridPreset, TerminalRenderSnapshot,
};
use gpui::prelude::*;
use gpui::{
    App, AsyncApp, Bounds, ClipboardItem, Context, FocusHandle, Focusable, FontWeight, Hsla,
    KeyDownEvent, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point, Rgba,
    ScrollWheelEvent, SharedString, Size, TextRun, UnderlineStyle, Window, canvas, div, fill,
    point, px, rgb, size,
};

use crate::assets::{codicon, icon};
use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, mono_font, rgba_color, ui_font};

const CELL_FONT_SIZE_PX: f32 = 12.5;
const CELL_LINE_HEIGHT_PX: f32 = 17.5;
const FALLBACK_CELL_CHAR_WIDTH_PX: f32 = 7.5;
const POLL_INTERVAL_MS: u64 = 33;
const TERMINAL_TABS_SIDEBAR_WIDTH_PX: f32 = 136.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CellSelection {
    anchor: (usize, usize),
    head: (usize, usize),
}

impl CellSelection {
    fn is_non_empty(&self) -> bool {
        self.anchor != self.head
    }

    fn normalized(&self) -> ((usize, usize), (usize, usize)) {
        if self.anchor <= self.head {
            (self.anchor, self.head)
        } else {
            (self.head, self.anchor)
        }
    }

    fn contains(&self, row: usize, col: usize) -> bool {
        if !self.is_non_empty() {
            return false;
        }
        let ((sr, sc), (er, ec)) = self.normalized();
        if row < sr || row > er {
            return false;
        }
        if sr == er {
            col >= sc && col <= ec
        } else if row == sr {
            col >= sc
        } else if row == er {
            col <= ec
        } else {
            true
        }
    }
}

/// GPUI 2D Terminal Grid view with authentic 35px VS Code header, on-demand grid
/// popover, broadcast mode, 5-level smart routing, transactional host switch, and
/// VS Code right-side terminal tabs sidebar when >1 live PTYs exist.
pub struct TerminalGridView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    focused_cell: usize,
    last_generations: HashMap<TerminalId, u64>,
    last_cell_dims: HashMap<TerminalId, (u16, u16)>,
    scroll_accum_y: HashMap<usize, f32>,
    sel_anchor: HashMap<usize, (usize, usize)>,
    sel_head: HashMap<usize, (usize, usize)>,
    dragging_selection_cell: Option<usize>,
    cell_canvas_bounds: Arc<Mutex<HashMap<usize, Bounds<Pixels>>>>,
    measured_cell_w: Arc<Mutex<f32>>,
    grid_menu_open: bool,
    auto_spawned: bool,
    status_notice: Option<String>,
}

impl TerminalGridView {
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();

        // Background 33ms poll task: only triggers cx.notify() when a visible
        // terminal's snapshot generation advances, avoiding idle redraws.
        let poll_ctx = ctx.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let mut ui_rx = poll_ctx.ui_events.subscribe();
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(POLL_INTERVAL_MS))
                    .await;

                let mut event_dirty = false;
                while let Ok(ev) = ui_rx.try_recv() {
                    if matches!(
                        ev,
                        UiRefreshEvent::TerminalChanged
                            | UiRefreshEvent::ThemeChanged
                            | UiRefreshEvent::HostsChanged
                            | UiRefreshEvent::LayoutChanged
                    ) {
                        event_dirty = true;
                    }
                }

                let keep_running = this
                    .update(cx, |view, cx| {
                        let gen_changed = view.poll_visible_generations();
                        if gen_changed || event_dirty {
                            cx.notify();
                        }
                    })
                    .is_ok();
                if !keep_running {
                    break;
                }
            }
        })
        .detach();

        Self {
            ctx,
            focus_handle,
            focused_cell: 0,
            last_generations: HashMap::new(),
            last_cell_dims: HashMap::new(),
            scroll_accum_y: HashMap::new(),
            sel_anchor: HashMap::new(),
            sel_head: HashMap::new(),
            dragging_selection_cell: None,
            cell_canvas_bounds: Arc::new(Mutex::new(HashMap::new())),
            measured_cell_w: Arc::new(Mutex::new(FALLBACK_CELL_CHAR_WIDTH_PX)),
            grid_menu_open: false,
            auto_spawned: false,
            status_notice: None,
        }
    }

    fn poll_visible_generations(&mut self) -> bool {
        let Ok(reg) = self.ctx.terminals.read() else {
            return false;
        };
        let grid = reg.grid();
        let total = grid.cell_count();
        let mut changed = false;
        for assignment in &grid.cells {
            if assignment.cell_index >= total {
                continue;
            }
            if let Ok(snap) = reg.snapshot(&assignment.terminal_id) {
                let prev = self
                    .last_generations
                    .insert(assignment.terminal_id.clone(), snap.generation);
                if prev != Some(snap.generation) {
                    changed = true;
                }
            }
        }
        changed
    }

    fn sync_host_specs_into_registry(&self) {
        let hosts = self.ctx.remote.list_hosts();
        if let Ok(mut reg) = self.ctx.terminals.write() {
            for host in hosts {
                reg.register_host_spec(host);
            }
        }
    }

    fn build_route_context(&self) -> TerminalRouteContext {
        let active_host = self
            .ctx
            .active_host
            .read()
            .ok()
            .map(|h| h.clone())
            .filter(|h| !h.is_local());

        let active_file_workspace = self
            .ctx
            .docs
            .active_document()
            .and_then(|id| self.ctx.docs.get(&id))
            .and_then(|buf| buf.read().ok().map(|b| b.resource().clone()))
            .map(|res| {
                if res.is_local() {
                    let parent = std::path::Path::new(&res.path)
                        .parent()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or(res.path);
                    ResourceId::local(parent)
                } else {
                    res
                }
            })
            .or_else(|| self.ctx.current_workspace().map(|w| w.root));

        let fallback_cwd = self
            .ctx
            .current_workspace()
            .filter(|w| w.root.is_local())
            .map(|w| w.root.path)
            .unwrap_or_else(|| {
                dirs::home_dir()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| ".".to_owned())
            });

        TerminalRouteContext {
            sidebar_selected_host: active_host.clone(),
            active_cloud_host: active_host,
            active_session_cwd: None,
            active_file_workspace,
            fallback_cwd,
        }
    }

    fn focused_terminal_id(&self) -> Option<TerminalId> {
        let reg = self.ctx.terminals.read().ok()?;
        reg.grid()
            .cells
            .iter()
            .find(|a| a.cell_index == self.focused_cell)
            .map(|a| a.terminal_id.clone())
    }

    fn first_open_or_focused_cell(&self) -> usize {
        let Ok(reg) = self.ctx.terminals.read() else {
            return 0;
        };
        let grid = reg.grid();
        let total = grid.cell_count();
        for idx in 0..total {
            if !grid.cells.iter().any(|a| a.cell_index == idx) {
                return idx;
            }
        }
        self.focused_cell.min(total.saturating_sub(1))
    }

    fn spawn_smart_terminal(&mut self, cx: &mut Context<Self>) {
        self.spawn_smart_terminal_in_cell(None, cx);
    }

    fn spawn_smart_terminal_in_cell(&mut self, explicit_cell: Option<usize>, cx: &mut Context<Self>) {
        self.sync_host_specs_into_registry();
        let route_ctx = self.build_route_context();
        let target_cell = explicit_cell.unwrap_or_else(|| self.first_open_or_focused_cell());
        let res = self
            .ctx
            .terminals
            .write()
            .map_err(|_| "terminal registry lock poisoned".to_owned())
            .and_then(|mut reg| {
                reg.spawn_from_route(&route_ctx, None, 80, 24, Some(target_cell))
                    .map_err(|e| e.to_string())
            });

        match res {
            Ok((summary, level)) => {
                self.focused_cell = target_cell;
                self.status_notice = Some(format!(
                    "Spawned {} ({}) via L{}",
                    summary.title,
                    summary.host.as_str(),
                    level.level()
                ));
                self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
            }
            Err(err) => {
                self.status_notice = Some(format!("Spawn failed: {err}"));
            }
        }
        cx.notify();
    }

    fn open_all_cloud_hosts(&mut self, cx: &mut Context<Self>) {
        self.grid_menu_open = false;
        self.sync_host_specs_into_registry();
        let hosts = self.ctx.remote.list_hosts();
        if hosts.is_empty() {
            self.status_notice = Some("No cloud hosts configured".to_owned());
            cx.notify();
            return;
        }
        let count = hosts.len().min(TERMINAL_GRID_MAX_CELLS);
        let cols = (count as f64).sqrt().ceil() as u8;
        let cols = cols.clamp(TERMINAL_GRID_MIN_DIM, TERMINAL_GRID_MAX_DIM);
        let rows = ((count as f64) / (cols as f64)).ceil() as u8;
        let rows = rows.clamp(TERMINAL_GRID_MIN_DIM, TERMINAL_GRID_MAX_DIM);

        let mut spawned = 0usize;
        if let Ok(mut reg) = self.ctx.terminals.write() {
            if let Err(err) = reg.set_grid(rows, cols) {
                self.status_notice = Some(format!("Grid resize failed: {err}"));
                cx.notify();
                return;
            }
            for (idx, host) in hosts.into_iter().take(count).enumerate() {
                let req = SpawnTerminalRequest {
                    host: host.id.clone(),
                    cwd: host.default_dir.clone(),
                    title: Some(host.alias.clone()),
                    cols: 80,
                    rows: 24,
                    cell_index: Some(idx),
                    ..Default::default()
                };
                if reg.spawn(req).is_ok() {
                    spawned += 1;
                }
            }
        }

        self.focused_cell = 0;
        self.status_notice = Some(format!("Opened {spawned} cloud hosts in {rows}×{cols} grid"));
        self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        cx.notify();
    }

    fn apply_preset(&mut self, preset: TerminalGridPreset, cx: &mut Context<Self>) {
        if let Ok(mut reg) = self.ctx.terminals.write() {
            match reg.apply_preset(preset) {
                Ok(spec) => {
                    let max_idx = spec.cell_count().saturating_sub(1);
                    if self.focused_cell > max_idx {
                        self.focused_cell = max_idx;
                    }
                    self.status_notice = None;
                    self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
                }
                Err(err) => {
                    self.status_notice = Some(err.to_string());
                }
            }
        }
        cx.notify();
    }

    fn adjust_grid_dim(&mut self, delta_rows: i8, delta_cols: i8, cx: &mut Context<Self>) {
        if let Ok(mut reg) = self.ctx.terminals.write() {
            let current = reg.grid();
            let next_rows = (current.rows as i16 + delta_rows as i16)
                .clamp(TERMINAL_GRID_MIN_DIM as i16, TERMINAL_GRID_MAX_DIM as i16)
                as u8;
            let next_cols = (current.cols as i16 + delta_cols as i16)
                .clamp(TERMINAL_GRID_MIN_DIM as i16, TERMINAL_GRID_MAX_DIM as i16)
                as u8;
            if (next_rows as usize) * (next_cols as usize) > TERMINAL_GRID_MAX_CELLS {
                self.status_notice =
                    Some(format!("Max {TERMINAL_GRID_MAX_CELLS} logical grid cells"));
                cx.notify();
                return;
            }
            match reg.set_grid(next_rows, next_cols) {
                Ok(spec) => {
                    let max_idx = spec.cell_count().saturating_sub(1);
                    if self.focused_cell > max_idx {
                        self.focused_cell = max_idx;
                    }
                    self.status_notice = None;
                    self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
                }
                Err(err) => {
                    self.status_notice = Some(err.to_string());
                }
            }
        }
        cx.notify();
    }

    fn toggle_broadcast(&mut self, cx: &mut Context<Self>) {
        if let Ok(mut reg) = self.ctx.terminals.write() {
            let next = !reg.grid().broadcast_input;
            reg.set_broadcast(next);
            self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        }
        cx.notify();
    }

    fn assign_session_to_focused_cell(&mut self, terminal_id: TerminalId, cx: &mut Context<Self>) {
        if let Ok(mut reg) = self.ctx.terminals.write() {
            let total = reg.grid().cell_count();
            let cell = self.focused_cell.min(total.saturating_sub(1));
            if let Err(err) = reg.assign_cell(cell, &terminal_id) {
                self.status_notice = Some(err.to_string());
            } else {
                let _ = reg.mark_seen(&terminal_id);
                self.status_notice = None;
                self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
            }
        }
        cx.notify();
    }

    fn kill_session(&mut self, terminal_id: TerminalId, cx: &mut Context<Self>) {
        if let Ok(mut reg) = self.ctx.terminals.write() {
            let _ = reg.kill(&terminal_id);
            self.last_generations.remove(&terminal_id);
            self.last_cell_dims.remove(&terminal_id);
            self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        }
        cx.notify();
    }

    fn kill_focused_terminal(&mut self, cx: &mut Context<Self>) {
        if let Some(tid) = self.focused_terminal_id() {
            self.kill_session(tid, cx);
        }
    }

    fn close_bottom_panel(&mut self, cx: &mut Context<Self>) {
        self.grid_menu_open = false;
        if let Ok(mut layout) = self.ctx.layout.write() {
            layout.active_memory_mut().bottom_open = false;
            layout.bump_epoch();
        }
        self.ctx.persist_layout();
        self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
        cx.notify();
    }

    fn switch_focused_host(&mut self, target_host: HostId, cx: &mut Context<Self>) {
        self.grid_menu_open = false;
        let Some(term_id) = self.focused_terminal_id() else {
            self.status_notice = Some("Select or spawn a terminal cell first".to_owned());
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
                .remote
                .get_host(&target_host)
                .and_then(|h| h.default_dir)
        };

        let res = self
            .ctx
            .terminals
            .write()
            .map_err(|_| "terminal registry lock poisoned".to_owned())
            .and_then(|mut reg| {
                reg.switch_terminal_host(&term_id, target_host.clone(), target_cwd)
                    .map_err(|e| e.to_string())
            });

        match res {
            Ok(summary) => {
                self.status_notice = Some(format!(
                    "Switched {} -> {}",
                    summary.title,
                    summary.host.as_str()
                ));
                self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
            }
            Err(err) => {
                self.status_notice = Some(format!("Host switch kept live PTY: {err}"));
            }
        }
        cx.notify();
    }

    fn send_bytes(&self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let Ok(reg) = self.ctx.terminals.read() else {
            return;
        };
        if reg.grid().broadcast_input {
            let _ = reg.broadcast(bytes);
        } else if let Some(assignment) = reg
            .grid()
            .cells
            .iter()
            .find(|a| a.cell_index == self.focused_cell)
        {
            let _ = reg.write(&assignment.terminal_id, bytes);
        }
    }

    fn cell_selection(&self, cell_index: usize) -> Option<CellSelection> {
        let anchor = *self.sel_anchor.get(&cell_index)?;
        let head = *self.sel_head.get(&cell_index)?;
        let sel = CellSelection { anchor, head };
        sel.is_non_empty().then_some(sel)
    }

    fn clear_cell_selection(&mut self, cell_index: usize) {
        self.sel_anchor.remove(&cell_index);
        self.sel_head.remove(&cell_index);
    }

    fn hit_test_cell_coord(&self, cell_index: usize, pos: Point<Pixels>) -> Option<(usize, usize)> {
        let bounds = self
            .cell_canvas_bounds
            .lock()
            .ok()
            .and_then(|g| g.get(&cell_index).copied())?;
        let cell_w = self
            .measured_cell_w
            .lock()
            .ok()
            .map(|g| *g)
            .unwrap_or(FALLBACK_CELL_CHAR_WIDTH_PX)
            .max(2.0);
        let rel_x: f32 = (pos.x - bounds.origin.x).into();
        let rel_y: f32 = (pos.y - bounds.origin.y).into();
        let col = (rel_x.max(0.0) / cell_w).floor() as usize;
        let row = (rel_y.max(0.0) / CELL_LINE_HEIGHT_PX).floor() as usize;
        Some((row, col))
    }

    fn handle_cell_scroll_wheel(
        &mut self,
        cell_index: usize,
        term_id: &TerminalId,
        ev: &ScrollWheelEvent,
        cx: &mut Context<Self>,
    ) {
        let dy: f32 = ev.delta.pixel_delta(px(CELL_LINE_HEIGHT_PX)).y.into();
        let accum = self.scroll_accum_y.entry(cell_index).or_insert(0.0);
        *accum += dy;
        let delta_lines = (*accum / CELL_LINE_HEIGHT_PX).trunc() as i32;
        if delta_lines != 0 {
            *accum -= (delta_lines as f32) * CELL_LINE_HEIGHT_PX;
            if let Ok(reg) = self.ctx.terminals.read() {
                let _ = reg.scroll_display(term_id, delta_lines);
            }
            cx.notify();
        }
    }

    fn handle_cell_mouse_down(
        &mut self,
        cell_index: usize,
        ev: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.focused_cell = cell_index;
        self.grid_menu_open = false;
        window.focus(&self.focus_handle);
        if let Some(coord) = self.hit_test_cell_coord(cell_index, ev.position) {
            self.sel_anchor.insert(cell_index, coord);
            self.sel_head.insert(cell_index, coord);
            self.dragging_selection_cell = Some(cell_index);
        } else {
            self.clear_cell_selection(cell_index);
            self.dragging_selection_cell = None;
        }
        cx.notify();
    }

    fn handle_mouse_move(
        &mut self,
        ev: &MouseMoveEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(cell_index) = self.dragging_selection_cell else {
            return;
        };
        if !ev.dragging() {
            self.dragging_selection_cell = None;
            return;
        }
        if let Some(coord) = self.hit_test_cell_coord(cell_index, ev.position)
            && self.sel_head.get(&cell_index).copied() != Some(coord)
        {
            self.sel_head.insert(cell_index, coord);
            cx.notify();
        }
    }

    fn handle_mouse_up(
        &mut self,
        _ev: &MouseUpEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(cell_index) = self.dragging_selection_cell.take()
            && self.sel_anchor.get(&cell_index) == self.sel_head.get(&cell_index)
        {
            self.clear_cell_selection(cell_index);
            cx.notify();
        }
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let mods = ev.keystroke.modifiers;
        let key = ev.keystroke.key.as_str();

        if key == "escape" && self.grid_menu_open {
            self.grid_menu_open = false;
            cx.notify();
            return;
        }

        // Cmd+C: copy active terminal selection if present
        if mods.platform && key == "c" {
            if let Some(sel) = self.cell_selection(self.focused_cell)
                && let Some(term_id) = self.focused_terminal_id()
            {
                let ((sr, sc), (er, ec)) = sel.normalized();
                let extracted = self
                    .ctx
                    .terminals
                    .read()
                    .ok()
                    .and_then(|reg| reg.extract_text_range(&term_id, sr, sc, er, ec));
                if let Some(text) = extracted
                    && !text.is_empty()
                {
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                    self.clear_cell_selection(self.focused_cell);
                    cx.notify();
                }
            }
            return;
        }

        // Cmd+V / Ctrl+Shift+V paste from clipboard
        if (mods.platform && key == "v") || (mods.control && mods.shift && key == "v") {
            if let Some(item) = cx.read_from_clipboard()
                && let Some(text) = item.text()
            {
                self.send_bytes(text.as_bytes());
            }
            return;
        }

        // Let workbench-level Cmd shortcuts propagate (Cmd+J, Cmd+B, Cmd+P, etc.)
        if mods.platform {
            return;
        }

        // Ctrl+<letter> control sequences (Ctrl+C -> 0x03, Ctrl+D -> 0x04, etc.)
        if mods.control && !mods.alt {
            if key.len() == 1 {
                let b = key.as_bytes()[0].to_ascii_lowercase();
                if b.is_ascii_lowercase() {
                    let ctrl_byte = b - b'a' + 1;
                    self.send_bytes(&[ctrl_byte]);
                    return;
                }
            }
            if key == "[" {
                self.send_bytes(&[0x1b]);
                return;
            }
            if key == "\\" {
                self.send_bytes(&[0x1c]);
                return;
            }
        }

        let seq: Option<&[u8]> = match key {
            "enter" => Some(b"\r"),
            "backspace" => Some(&[0x7f]),
            "tab" => Some(b"\t"),
            "escape" => Some(&[0x1b]),
            "up" => Some(b"\x1b[A"),
            "down" => Some(b"\x1b[B"),
            "right" => Some(b"\x1b[C"),
            "left" => Some(b"\x1b[D"),
            "home" => Some(b"\x1b[H"),
            "end" => Some(b"\x1b[F"),
            "pageup" => Some(b"\x1b[5~"),
            "pagedown" => Some(b"\x1b[6~"),
            "delete" => Some(b"\x1b[3~"),
            "space" => Some(b" "),
            _ => None,
        };

        if let Some(bytes) = seq {
            self.send_bytes(bytes);
            return;
        }

        if let Some(ref ch) = ev.keystroke.key_char
            && !ch.is_empty()
        {
            self.send_bytes(ch.as_bytes());
        }
    }

    fn render_panel_header(
        &self,
        rows: u8,
        cols: u8,
        broadcast: bool,
        has_focused_pty: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.ctx.theme();
        let hover_bg = rgba_color(t.command_center_hover_bg);
        let icon_color = hsla_color(t.text_primary);
        let muted_icon = hsla_color(t.text_muted);

        // Left: Single uppercase TERMINAL tab with 1px focus underline + optional subtle grid/broadcast badge
        let mut left = div().flex().items_center().gap(px(10.0)).h_full();
        left = left.child(
            div()
                .h_full()
                .flex()
                .items_center()
                .border_b_1()
                .border_color(rgba_color(t.border_focus))
                .text_size(px(11.0))
                .text_color(rgba_color(t.text_primary))
                .child("TERMINAL"),
        );

        if rows > 1 || cols > 1 {
            left = left.child(
                div()
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.text_muted))
                    .child(format!("{rows}×{cols}")),
            );
        }

        if broadcast {
            left = left.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .px(px(6.0))
                    .h(px(18.0))
                    .rounded(px(999.0))
                    .bg(rgba_color(t.border_focus.with_alpha(0.16)))
                    .text_size(px(10.0))
                    .text_color(rgba_color(t.border_focus))
                    .child(codicon(icon::BROADCAST, 11.0, hsla_color(t.border_focus)))
                    .child("Broadcast"),
            );
        }

        // Right: ONLY 4 crisp 22×22px monochrome SVG icon buttons
        let right = div()
            .flex()
            .items_center()
            .gap(px(4.0))
            // 1. New Terminal (+)
            .child(
                div()
                    .id("term-header-new")
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.spawn_smart_terminal(cx);
                        window.focus(&this.focus_handle);
                    }))
                    .child(codicon(icon::ADD, 16.0, icon_color)),
            )
            // 2. Grid / Split Menu Toggle
            .child(
                div()
                    .id("term-header-grid-menu")
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .when(self.grid_menu_open, |el| el.bg(hover_bg))
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.grid_menu_open = !this.grid_menu_open;
                        cx.notify();
                    }))
                    .child(codicon(
                        icon::SPLIT_HORIZONTAL,
                        16.0,
                        if self.grid_menu_open || rows > 1 || cols > 1 {
                            hsla_color(t.border_focus)
                        } else {
                            icon_color
                        },
                    )),
            )
            // 3. Kill Active Terminal
            .child(
                div()
                    .id("term-header-kill")
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.kill_focused_terminal(cx);
                    }))
                    .child(codicon(
                        icon::TRASH,
                        16.0,
                        if has_focused_pty {
                            icon_color
                        } else {
                            muted_icon
                        },
                    )),
            )
            // 4. Close Bottom Panel
            .child(
                div()
                    .id("term-header-close")
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.close_bottom_panel(cx);
                    }))
                    .child(codicon(icon::CLOSE, 16.0, icon_color)),
            );

        div()
            .id("terminal-panel-header")
            .h(px(PANEL_HEADER_HEIGHT_PX))
            .w_full()
            .flex_shrink_0()
            .pl(px(16.0))
            .pr(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .bg(rgba_color(t.bottom_panel_bg))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .child(left)
            .child(right)
    }

    fn render_grid_popover(
        &self,
        rows: u8,
        cols: u8,
        broadcast: bool,
        focused_host: Option<String>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.ctx.theme();
        let popover_bg = if t.appearance.is_dark() {
            rgb(0x252526)
        } else {
            rgb(0xF8F8F8)
        };
        let hover_bg = rgba_color(t.list_hover_bg);
        let current_dims = (rows, cols);
        let hosts = self.ctx.remote.list_hosts();

        let mut preset_row = div().flex().flex_wrap().items_center().gap(px(4.0));
        for preset in TerminalGridPreset::ALL {
            let active = preset.dims() == current_dims;
            let label = preset.label().replace('x', "×");
            preset_row = preset_row.child(
                div()
                    .id(SharedString::from(format!("grid-preset-{}", preset.label())))
                    .px(px(7.0))
                    .h(px(22.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(4.0))
                    .cursor_pointer()
                    .text_size(px(11.0))
                    .bg(if active {
                        rgba_color(t.accent_primary_button)
                    } else {
                        rgba_color(t.surface_2)
                    })
                    .text_color(if active {
                        rgb(0xFFFFFF)
                    } else {
                        rgba_color(t.text_primary)
                    })
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.apply_preset(preset, cx);
                    }))
                    .child(label),
            );
        }

        // Custom rows/cols steppers
        let steppers = div()
            .flex()
            .items_center()
            .justify_between()
            .text_size(px(11.0))
            .child(
                div()
                    .text_color(rgba_color(t.text_muted))
                    .child("Custom Grid"),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .px(px(6.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(t.surface_sunken))
                    .border_1()
                    .border_color(rgba_color(t.border_subtle))
                    .child(
                        div()
                            .id("grid-rows-dec")
                            .px(px(3.0))
                            .cursor_pointer()
                            .text_color(rgba_color(t.text_muted))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.adjust_grid_dim(-1, 0, cx);
                            }))
                            .child("-"),
                    )
                    .child(
                        div()
                            .text_color(rgba_color(t.text_primary))
                            .child(format!("R{rows}")),
                    )
                    .child(
                        div()
                            .id("grid-rows-inc")
                            .px(px(3.0))
                            .cursor_pointer()
                            .text_color(rgba_color(t.text_muted))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.adjust_grid_dim(1, 0, cx);
                            }))
                            .child("+"),
                    )
                    .child(div().text_color(rgba_color(t.text_muted)).child("×"))
                    .child(
                        div()
                            .id("grid-cols-dec")
                            .px(px(3.0))
                            .cursor_pointer()
                            .text_color(rgba_color(t.text_muted))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.adjust_grid_dim(0, -1, cx);
                            }))
                            .child("-"),
                    )
                    .child(
                        div()
                            .text_color(rgba_color(t.text_primary))
                            .child(format!("C{cols}")),
                    )
                    .child(
                        div()
                            .id("grid-cols-inc")
                            .px(px(3.0))
                            .cursor_pointer()
                            .text_color(rgba_color(t.text_muted))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.adjust_grid_dim(0, 1, cx);
                            }))
                            .child("+"),
                    ),
            );

        // Broadcast toggle & Open All Cloud Hosts
        let broadcast_row = div()
            .id("term-popover-broadcast")
            .h(px(26.0))
            .px(px(6.0))
            .rounded(px(4.0))
            .flex()
            .items_center()
            .justify_between()
            .cursor_pointer()
            .hover(move |s| s.bg(hover_bg))
            .on_click(cx.listener(|this, _, _w, cx| this.toggle_broadcast(cx)))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .text_size(px(12.0))
                    .text_color(rgba_color(t.text_primary))
                    .child(codicon(
                        icon::BROADCAST,
                        14.0,
                        if broadcast {
                            hsla_color(t.border_focus)
                        } else {
                            hsla_color(t.text_muted)
                        },
                    ))
                    .child("Broadcast Input"),
            )
            .child(
                div()
                    .text_size(px(10.0))
                    .px(px(5.0))
                    .py(px(1.0))
                    .rounded(px(3.0))
                    .bg(if broadcast {
                        rgba_color(t.border_focus.with_alpha(0.20))
                    } else {
                        rgba_color(t.surface_2)
                    })
                    .text_color(if broadcast {
                        rgba_color(t.border_focus)
                    } else {
                        rgba_color(t.text_muted)
                    })
                    .child(if broadcast { "ON" } else { "OFF" }),
            );

        let all_hosts_row = div()
            .id("term-popover-all-hosts")
            .h(px(26.0))
            .px(px(6.0))
            .rounded(px(4.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .cursor_pointer()
            .hover(move |s| s.bg(hover_bg))
            .text_size(px(12.0))
            .text_color(rgba_color(t.text_primary))
            .on_click(cx.listener(|this, _, _w, cx| this.open_all_cloud_hosts(cx)))
            .child(codicon(icon::CLOUD, 14.0, hsla_color(t.accent)))
            .child("Open All Cloud Hosts");

        // Host switcher list
        let current_host = focused_host.unwrap_or_else(|| "local".to_owned());
        let mut host_pills = div().flex().flex_wrap().items_center().gap(px(4.0));
        host_pills = host_pills.child(
            div()
                .id("switch-host-local")
                .h(px(22.0))
                .px(px(7.0))
                .rounded(px(4.0))
                .flex()
                .items_center()
                .gap(px(4.0))
                .cursor_pointer()
                .text_size(px(11.0))
                .bg(if current_host == "local" {
                    rgba_color(t.list_active_selection_bg)
                } else {
                    rgba_color(t.surface_2)
                })
                .text_color(if current_host == "local" {
                    rgba_color(t.list_active_selection_fg)
                } else {
                    rgba_color(t.text_primary)
                })
                .on_click(cx.listener(|this, _, _w, cx| {
                    this.switch_focused_host(HostId::local(), cx);
                }))
                .child(codicon(icon::TERMINAL, 12.0, hsla_color(t.text_muted)))
                .child("local"),
        );

        for host in hosts.into_iter().take(8) {
            let hid = host.id.clone();
            let is_cur = current_host == host.id.as_str();
            host_pills = host_pills.child(
                div()
                    .id(SharedString::from(format!("switch-host-{}", host.id)))
                    .h(px(22.0))
                    .px(px(7.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .cursor_pointer()
                    .text_size(px(11.0))
                    .bg(if is_cur {
                        rgba_color(t.list_active_selection_bg)
                    } else {
                        rgba_color(t.surface_2)
                    })
                    .text_color(if is_cur {
                        rgba_color(t.list_active_selection_fg)
                    } else {
                        rgba_color(t.text_primary)
                    })
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.switch_focused_host(hid.clone(), cx);
                    }))
                    .child(codicon(icon::SERVER, 12.0, hsla_color(t.accent)))
                    .child(host.alias),
            );
        }

        let mut popover = div()
            .id("terminal-grid-popover")
            .absolute()
            .top(px(PANEL_HEADER_HEIGHT_PX + 2.0))
            .right(px(8.0))
            .bottom(px(6.0))
            .w(px(268.0))
            .overflow_y_scroll()
            .p(px(10.0))
            .rounded(px(6.0))
            .bg(popover_bg)
            .border_1()
            .border_color(rgba_color(t.input_border))
            .shadow_md()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .text_size(px(10.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(t.text_muted))
                    .child("GRID LAYOUT"),
            )
            .child(preset_row)
            .child(steppers)
            .child(div().h(px(1.0)).w_full().bg(rgba_color(t.border_subtle)))
            .child(broadcast_row)
            .child(all_hosts_row)
            .child(div().h(px(1.0)).w_full().bg(rgba_color(t.border_subtle)))
            .child(
                div()
                    .text_size(px(10.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(t.text_muted))
                    .child("SWITCH ACTIVE HOST"),
            )
            .child(host_pills);

        if let Some(ref notice) = self.status_notice {
            popover = popover.child(
                div()
                    .text_size(px(10.0))
                    .text_color(rgba_color(t.text_muted))
                    .child(notice.clone()),
            );
        }

        popover
    }

    fn render_terminal_tabs_sidebar(
        &self,
        sessions: &[TerminalSummary],
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.ctx.theme();
        let hover_bg = rgba_color(t.list_hover_bg);

        let mut sidebar = div()
            .id("terminal-tabs-sidebar")
            .w(px(TERMINAL_TABS_SIDEBAR_WIDTH_PX))
            .h_full()
            .flex_shrink_0()
            .border_l_1()
            .border_color(rgba_color(t.border_subtle))
            .bg(rgba_color(t.bottom_panel_bg))
            .py(px(4.0))
            .flex()
            .flex_col()
            .gap(px(1.0))
            .overflow_y_scroll();

        for summary in sessions {
            let term_id = summary.id.clone();
            let kill_id = summary.id.clone();
            let is_focused = summary.attached_cell == Some(self.focused_cell);
            let label = if summary.host.is_local() {
                summary.title.clone()
            } else {
                format!("{} ({})", summary.title, summary.host.as_str())
            };

            let row_fg = if is_focused {
                rgba_color(t.list_active_selection_fg)
            } else {
                rgba_color(t.text_primary)
            };
            let icon_fg = if is_focused {
                hsla_color(t.list_active_selection_fg)
            } else if summary.host.is_local() {
                hsla_color(t.text_muted)
            } else {
                hsla_color(t.accent)
            };

            sidebar = sidebar.child(
                div()
                    .id(SharedString::from(format!("term-tab-row-{}", summary.id)))
                    .h(px(22.0))
                    .w_full()
                    .px(px(8.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(4.0))
                    .cursor_pointer()
                    .when(is_focused, |el| {
                        el.bg(rgba_color(t.list_active_selection_bg))
                    })
                    .when(!is_focused, |el| el.hover(move |s| s.bg(hover_bg)))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.assign_session_to_focused_cell(term_id.clone(), cx);
                        window.focus(&this.focus_handle);
                    }))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .min_w_0()
                            .flex_1()
                            .child(codicon(
                                if summary.host.is_local() {
                                    icon::TERMINAL
                                } else {
                                    icon::SERVER
                                },
                                14.0,
                                icon_fg,
                            ))
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(row_fg)
                                    .truncate()
                                    .child(label),
                            ),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("term-tab-kill-{}", summary.id)))
                            .w(px(18.0))
                            .h(px(18.0))
                            .rounded(px(3.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .flex_shrink_0()
                            .hover(|s| s.bg(rgba_color(t.command_center_hover_bg)))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                this.kill_session(kill_id.clone(), cx);
                            }))
                            .child(codicon(icon::TRASH, 12.0, hsla_color(t.text_muted))),
                    ),
            );
        }

        sidebar
    }

    #[allow(clippy::too_many_arguments)]
    fn render_cell(
        &self,
        cell_index: usize,
        is_multi_pane: bool,
        assignment: Option<TerminalId>,
        snapshot: Option<Arc<TerminalRenderSnapshot>>,
        summary: Option<TerminalSummary>,
        palette: TerminalAnsiPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_focused = cell_index == self.focused_cell;
        let term_bg = rgba_color(t.bottom_panel_bg);

        let mut cell = div()
            .id(SharedString::from(format!("term-cell-{cell_index}")))
            .flex_1()
            .h_full()
            .min_w(px(60.0))
            .min_h(px(48.0))
            .flex()
            .flex_col()
            .bg(term_bg)
            .when(is_multi_pane, |el| {
                el.border_1().border_color(if is_focused {
                    rgba_color(t.border_focus)
                } else {
                    rgba_color(t.border_subtle)
                })
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.handle_cell_mouse_down(cell_index, ev, window, cx);
                }),
            );

        if let Some(ref tid) = assignment {
            let tid_for_wheel = tid.clone();
            cell = cell.on_scroll_wheel(cx.listener(
                move |this, ev: &ScrollWheelEvent, _window, cx| {
                    this.handle_cell_scroll_wheel(cell_index, &tid_for_wheel, ev, cx);
                },
            ));
        }

        // Multi-pane mode only: slim 22px pane header (hidden completely in 1×1 mode!)
        if is_multi_pane {
            let header_title = summary
                .as_ref()
                .map(|s| {
                    if s.host.is_local() {
                        s.title.clone()
                    } else {
                        format!("{} · {}", s.title, s.host.as_str())
                    }
                })
                .unwrap_or_else(|| format!("Pane #{}", cell_index + 1));

            cell = cell.child(
                div()
                    .h(px(22.0))
                    .w_full()
                    .px(px(8.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .bg(rgba_color(t.bottom_panel_bg))
                    .border_b_1()
                    .border_color(rgba_color(t.border_subtle))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .text_size(px(11.0))
                            .text_color(if is_focused {
                                rgba_color(t.text_primary)
                            } else {
                                rgba_color(t.text_muted)
                            })
                            .child(codicon(
                                icon::TERMINAL,
                                12.0,
                                if is_focused {
                                    hsla_color(t.border_focus)
                                } else {
                                    hsla_color(t.text_muted)
                                },
                            ))
                            .child(header_title),
                    ),
            );
        }

        // Terminal canvas body
        if let (Some(term_id), Some(snap)) = (assignment, snapshot) {
            let terminals_ref = self.ctx.terminals.clone();
            let last_dims = self.last_cell_dims.get(&term_id).copied();
            let term_id_for_resize = term_id.clone();
            let term_id_for_bottom = term_id.clone();
            let (snap_cols, snap_rows) = (snap.cols, snap.rows);
            let display_offset = snap.display_offset;
            let mut effective_palette = palette;
            effective_palette.background = t.bottom_panel_bg;
            let selection = self.cell_selection(cell_index);
            let is_dark = t.appearance.is_dark();
            let bounds_map = self.cell_canvas_bounds.clone();
            let measured_w_ref = self.measured_cell_w.clone();

            let mut canvas_wrap = div()
                .relative()
                .flex_1()
                .w_full()
                .h_full()
                .px(px(12.0))
                .py(px(4.0))
                .child(
                    canvas(
                        move |bounds, window, _cx| {
                            let cell_w = measure_mono_cell_width(window);
                            if let Ok(mut g) = measured_w_ref.lock() {
                                *g = cell_w;
                            }
                            if let Ok(mut g) = bounds_map.lock() {
                                g.insert(cell_index, bounds);
                            }
                            let w_px: f32 = bounds.size.width.into();
                            let h_px: f32 = bounds.size.height.into();
                            let target_cols = ((w_px / cell_w).floor() as u16).max(20);
                            let target_rows =
                                ((h_px / CELL_LINE_HEIGHT_PX).floor() as u16).max(4);
                            if last_dims != Some((target_cols, target_rows))
                                && (snap_cols != target_cols || snap_rows != target_rows)
                                && let Ok(mut reg) = terminals_ref.write()
                            {
                                let _ = reg.resize(&term_id_for_resize, target_cols, target_rows);
                            }
                            cell_w
                        },
                        move |bounds, cell_w, window, cx| {
                            paint_terminal_snapshot(
                                bounds,
                                cell_w,
                                &snap,
                                effective_palette,
                                is_focused,
                                selection,
                                is_dark,
                                window,
                                cx,
                            );
                        },
                    )
                    .size_full(),
                );

            if display_offset > 0 {
                canvas_wrap = canvas_wrap.child(
                    div()
                        .id(SharedString::from(format!(
                            "term-scroll-bottom-{cell_index}"
                        )))
                        .absolute()
                        .bottom(px(8.0))
                        .right(px(14.0))
                        .px(px(9.0))
                        .py(px(3.0))
                        .rounded(px(999.0))
                        .cursor_pointer()
                        .bg(rgba_color(t.surface_3))
                        .border_1()
                        .border_color(rgba_color(t.input_border))
                        .shadow_sm()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .text_size(px(11.0))
                        .text_color(rgba_color(t.text_primary))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _window, cx| {
                                cx.stop_propagation();
                                if let Ok(reg) = this.ctx.terminals.read() {
                                    let _ = reg.scroll_to_bottom(&term_id_for_bottom);
                                }
                                cx.notify();
                            }),
                        )
                        .child(format!("Scrolled ↑ {display_offset} lines"))
                        .child(codicon(
                            icon::CHEVRON_DOWN,
                            11.0,
                            hsla_color(t.text_muted),
                        )),
                );
            }

            cell = cell.child(canvas_wrap);
        } else {
            cell = cell.child(
                div()
                    .id(SharedString::from(format!("term-empty-spawn-{cell_index}")))
                    .flex_1()
                    .w_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap(px(6.0))
                    .cursor_pointer()
                    .text_size(px(12.0))
                    .text_color(rgba_color(t.text_muted))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.focused_cell = cell_index;
                        this.spawn_smart_terminal_in_cell(Some(cell_index), cx);
                        window.focus(&this.focus_handle);
                    }))
                    .child(codicon(icon::TERMINAL, 14.0, hsla_color(t.text_muted)))
                    .child("Click to start terminal"),
            );
        }

        cell
    }
}

impl Focusable for TerminalGridView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for TerminalGridView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Auto-spawn a local shell once when the terminal panel first renders with 0 live PTYs.
        if !self.auto_spawned {
            let is_empty = self
                .ctx
                .terminals
                .read()
                .map(|r| r.list().is_empty())
                .unwrap_or(false);
            self.auto_spawned = true;
            if is_empty {
                self.spawn_smart_terminal(cx);
            }
        }

        let t = self.ctx.theme();
        let (rows, cols, broadcast, assignments, sessions, snapshots) = {
            if let Ok(reg) = self.ctx.terminals.read() {
                let grid = reg.grid().clone();
                let sessions = reg.list();
                let mut snaps = HashMap::new();
                for a in &grid.cells {
                    if let Ok(s) = reg.snapshot(&a.terminal_id) {
                        snaps.insert(a.terminal_id.clone(), s);
                    }
                }
                (
                    grid.rows,
                    grid.cols,
                    grid.broadcast_input,
                    grid.cells,
                    sessions,
                    snaps,
                )
            } else {
                (1, 1, false, Vec::new(), Vec::new(), HashMap::new())
            }
        };

        let summary_by_id: HashMap<TerminalId, TerminalSummary> = sessions
            .iter()
            .cloned()
            .map(|s| (s.id.clone(), s))
            .collect();

        let focused_assignment = assignments.iter().find(|a| a.cell_index == self.focused_cell);
        let focused_host = focused_assignment
            .and_then(|a| summary_by_id.get(&a.terminal_id))
            .map(|s| s.host.as_str().to_owned());
        let has_focused_pty = focused_assignment.is_some();

        let is_multi_pane = rows > 1 || cols > 1;
        let show_tabs_sidebar = sessions.len() > 1;

        let mut root = div()
            .id("terminal-grid-root")
            .relative()
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .on_mouse_move(cx.listener(Self::handle_mouse_move))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::handle_mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::handle_mouse_up))
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(t.bottom_panel_bg))
            .font(ui_font())
            .child(self.render_panel_header(rows, cols, broadcast, has_focused_pty, cx));

        // 2D Grid container (rows × cols)
        let mut grid_el = div()
            .id("terminal-grid-matrix")
            .flex_1()
            .h_full()
            .min_w_0()
            .flex()
            .flex_col()
            .when(is_multi_pane, |el| el.gap(px(1.0)));

        for r in 0..(rows as usize) {
            let mut row_el = div()
                .flex_1()
                .w_full()
                .min_h_0()
                .flex()
                .flex_row()
                .when(is_multi_pane, |el| el.gap(px(1.0)));
            for c in 0..(cols as usize) {
                let cell_idx = r * (cols as usize) + c;
                let assigned = assignments
                    .iter()
                    .find(|a| a.cell_index == cell_idx)
                    .map(|a| a.terminal_id.clone());
                let snap = assigned
                    .as_ref()
                    .and_then(|id| snapshots.get(id).cloned());
                let sum = assigned
                    .as_ref()
                    .and_then(|id| summary_by_id.get(id).cloned());
                row_el = row_el.child(self.render_cell(
                    cell_idx,
                    is_multi_pane,
                    assigned,
                    snap,
                    sum,
                    t.terminal,
                    cx,
                ));
            }
            grid_el = grid_el.child(row_el);
        }

        let mut body = div()
            .flex_1()
            .w_full()
            .min_h_0()
            .flex()
            .flex_row()
            .child(grid_el);

        if show_tabs_sidebar {
            body = body.child(self.render_terminal_tabs_sidebar(&sessions, cx));
        }

        root = root.child(body);

        if self.grid_menu_open {
            root = root.child(self.render_grid_popover(rows, cols, broadcast, focused_host, cx));
        }

        root
    }
}

fn resolve_terminal_color(
    color: TerminalColor,
    palette: &TerminalAnsiPalette,
    is_fg: bool,
) -> Hsla {
    let default_fg = [
        palette.foreground.r(),
        palette.foreground.g(),
        palette.foreground.b(),
    ];
    let default_bg = [
        palette.background.r(),
        palette.background.g(),
        palette.background.b(),
    ];
    let ansi16 = palette.as_ansi16();

    match color {
        TerminalColor::DefaultFg => hsla_color(palette.foreground),
        TerminalColor::DefaultBg => hsla_color(palette.background),
        TerminalColor::Indexed(idx) if idx < 16 => hsla_color(ansi16[idx as usize]),
        other => {
            let [r, g, b] = other.to_rgb(default_fg, default_bg);
            let packed = ((r as u32) << 16) | ((g as u32) << 8) | (b as u32);
            let _ = is_fg;
            rgb(packed).into()
        }
    }
}

fn measure_mono_cell_width(window: &mut Window) -> f32 {
    let run = TextRun {
        len: 1,
        font: mono_font(),
        color: Hsla::white(),
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let w: f32 = window
        .text_system()
        .shape_line(SharedString::from("M"), px(CELL_FONT_SIZE_PX), &[run], None)
        .width
        .into();
    if w.is_finite() && w > 2.0 {
        w
    } else {
        FALLBACK_CELL_CHAR_WIDTH_PX
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_terminal_snapshot(
    bounds: Bounds<Pixels>,
    cell_w: f32,
    snap: &TerminalRenderSnapshot,
    palette: TerminalAnsiPalette,
    is_focused: bool,
    selection: Option<CellSelection>,
    is_dark: bool,
    window: &mut Window,
    cx: &mut App,
) {
    let font = mono_font();
    let default_bg: Rgba = rgba_color(palette.background);
    let sel_bg: Hsla = if is_dark {
        rgb(0x264F78).into()
    } else {
        rgb(0xADD6FF).into()
    };
    window.paint_quad(fill(bounds, default_bg));

    let max_h: f32 = bounds.size.height.into();
    let visible_rows = ((max_h / CELL_LINE_HEIGHT_PX).floor() as usize).max(1);

    for (row_idx, row_snap) in snap.rows_data.iter().take(visible_rows).enumerate() {
        let y = bounds.origin.y + px(row_idx as f32 * CELL_LINE_HEIGHT_PX);

        let mut line_text = String::with_capacity(row_snap.cells.len());
        let mut runs: Vec<TextRun> = Vec::new();
        let mut run_fg: Option<Hsla> = None;
        let mut run_underline = false;
        let mut run_len = 0usize;

        for (col_idx, cell) in row_snap.cells.iter().enumerate() {
            if cell.wide_spacer {
                continue;
            }
            let (fg_color, bg_color) = if cell.inverse {
                (
                    resolve_terminal_color(cell.bg, &palette, false),
                    resolve_terminal_color(cell.fg, &palette, true),
                )
            } else {
                (
                    resolve_terminal_color(cell.fg, &palette, true),
                    resolve_terminal_color(cell.bg, &palette, false),
                )
            };

            let is_selected = selection.is_some_and(|sel| sel.contains(row_idx, col_idx));
            if is_selected || cell.inverse || cell.bg != TerminalColor::DefaultBg {
                let cell_x = bounds.origin.x + px(col_idx as f32 * cell_w);
                let quad_w = if cell.wide { cell_w * 2.0 } else { cell_w };
                let cell_bounds = Bounds {
                    origin: Point::new(cell_x, y),
                    size: Size::new(px(quad_w), px(CELL_LINE_HEIGHT_PX)),
                };
                window.paint_quad(fill(cell_bounds, if is_selected { sel_bg } else { bg_color }));
            }

            let ch = if cell.ch == '\0' { ' ' } else { cell.ch };
            let ch_len = ch.len_utf8();
            line_text.push(ch);

            if run_fg == Some(fg_color) && run_underline == cell.underline {
                run_len += ch_len;
            } else {
                if run_len > 0
                    && let Some(prev_fg) = run_fg
                {
                    runs.push(TextRun {
                        len: run_len,
                        font: font.clone(),
                        color: prev_fg,
                        background_color: None,
                        underline: run_underline.then(|| UnderlineStyle {
                            thickness: px(1.0),
                            color: Some(prev_fg),
                            wavy: false,
                        }),
                        strikethrough: None,
                    });
                }
                run_fg = Some(fg_color);
                run_underline = cell.underline;
                run_len = ch_len;
            }
        }

        if run_len > 0
            && let Some(prev_fg) = run_fg
        {
            runs.push(TextRun {
                len: run_len,
                font: font.clone(),
                color: prev_fg,
                background_color: None,
                underline: run_underline.then(|| UnderlineStyle {
                    thickness: px(1.0),
                    color: Some(prev_fg),
                    wavy: false,
                }),
                strikethrough: None,
            });
        }

        if !line_text.trim_end().is_empty() && !runs.is_empty() {
            let shaped = window.text_system().shape_line(
                SharedString::from(line_text),
                px(CELL_FONT_SIZE_PX),
                &runs,
                None,
            );
            let _ = shaped.paint(
                point(bounds.origin.x, y),
                px(CELL_LINE_HEIGHT_PX),
                window,
                cx,
            );
        }
    }

    // Paint cursor block highlight
    if snap.cursor_visible && snap.cursor_row < visible_rows {
        let cx_px = bounds.origin.x + px(snap.cursor_col as f32 * cell_w);
        let cy_px = bounds.origin.y + px(snap.cursor_row as f32 * CELL_LINE_HEIGHT_PX);
        let cursor_color = if is_focused {
            hsla_color(palette.cursor.with_alpha(0.75))
        } else {
            hsla_color(palette.cursor.with_alpha(0.30))
        };
        let cursor_bounds = Bounds {
            origin: point(cx_px, cy_px),
            size: size(px(cell_w), px(CELL_LINE_HEIGHT_PX)),
        };
        window.paint_quad(fill(cursor_bounds, cursor_color));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cell_selection_normalizes_reverse_drag_and_contains_bounds() {
        let sel = CellSelection {
            anchor: (3, 10),
            head: (1, 5),
        };
        assert!(sel.is_non_empty());
        assert_eq!(sel.normalized(), ((1, 5), (3, 10)));
        assert!(!sel.contains(1, 4));
        assert!(sel.contains(1, 5));
        assert!(sel.contains(2, 0));
        assert!(sel.contains(3, 10));
        assert!(!sel.contains(3, 11));
    }
}
