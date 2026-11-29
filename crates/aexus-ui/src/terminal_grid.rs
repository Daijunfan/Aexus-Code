//! Bottom 2D Terminal Grid (`TerminalGridView`) — Structural Fix #4.
//!
//! Renders an arbitrary `1..=20 × 1..=20` (max 100 cells) 2D grid of live PTY/SSH
//! terminals via GPUI `canvas`, completely decoupled from `TerminalRegistry` so
//! shrinking `4×4 -> 1×1` NEVER kills detached PTYs. Detached/background sessions
//! remain live and clickable in the session strip for instant cell reattachment.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{
    HostId, ResourceId, TERMINAL_GRID_MAX_CELLS, TERMINAL_GRID_MAX_DIM, TERMINAL_GRID_MIN_DIM,
    TerminalId, TerminalRouteContext, TerminalSummary,
};
use aexus_design::TerminalAnsiPalette;
use aexus_terminal::{
    SpawnTerminalRequest, TerminalColor, TerminalGridPreset, TerminalRenderSnapshot,
};
use gpui::prelude::*;
use gpui::{
    App, AsyncApp, Bounds, Context, FocusHandle, Focusable, Hsla, KeyDownEvent, Pixels, Point,
    Rgba, SharedString, Size, TextRun, UnderlineStyle, Window, canvas, div, fill, point, px, rgb,
    size,
};

use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, mono_font, rgba_color, ui_font};

const CELL_FONT_SIZE_PX: f32 = 12.0;
const CELL_LINE_HEIGHT_PX: f32 = 16.5;
const CELL_CHAR_WIDTH_PX: f32 = 7.25;
const POLL_INTERVAL_MS: u64 = 33;

/// GPUI 2D Terminal Grid view with broadcast mode, 5-level smart routing,
/// transactional host switch, and detached live PTY strip.
pub struct TerminalGridView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    focused_cell: usize,
    last_generations: HashMap<TerminalId, u64>,
    last_cell_dims: HashMap<TerminalId, (u16, u16)>,
    host_picker_open: bool,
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
            host_picker_open: false,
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
        self.sync_host_specs_into_registry();
        let route_ctx = self.build_route_context();
        let target_cell = self.first_open_or_focused_cell();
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

    fn switch_focused_host(&mut self, target_host: HostId, cx: &mut Context<Self>) {
        self.host_picker_open = false;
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

    fn handle_key_down(&mut self, ev: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let mods = ev.keystroke.modifiers;
        let key = ev.keystroke.key.as_str();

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

    #[allow(clippy::too_many_arguments)]
    fn render_toolbar(
        &self,
        rows: u8,
        cols: u8,
        broadcast: bool,
        live_count: usize,
        total_sessions: usize,
        focused_host: Option<String>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.ctx.theme();
        let current_dims = (rows, cols);

        let mut bar = div()
            .id("terminal-grid-toolbar")
            .h(px(30.0))
            .w_full()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(6.0))
            .px(px(8.0))
            .bg(rgba_color(t.surface_1))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .text_xs();

        // Left group: Grid presets + custom steppers
        let mut left = div().flex().items_center().gap(px(4.0));
        for preset in TerminalGridPreset::ALL {
            let active = preset.dims() == current_dims;
            let label = preset.label().replace('x', "×");
            left = left.child(
                div()
                    .id(SharedString::from(format!("grid-preset-{}", preset.label())))
                    .px(px(6.0))
                    .py(px(2.0))
                    .rounded(px(4.0))
                    .cursor_pointer()
                    .bg(if active {
                        rgba_color(t.accent_primary_button)
                    } else {
                        rgba_color(t.surface_2)
                    })
                    .text_color(if active {
                        rgba_color(t.text_strong)
                    } else {
                        rgba_color(t.text_secondary)
                    })
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.apply_preset(preset, cx);
                    }))
                    .child(label),
            );
        }

        // Custom rows/cols steppers
        left = left.child(
            div()
                .flex()
                .items_center()
                .gap(px(3.0))
                .ml(px(4.0))
                .px(px(5.0))
                .py(px(1.0))
                .rounded(px(4.0))
                .bg(rgba_color(t.surface_sunken))
                .border_1()
                .border_color(rgba_color(t.border_hairline))
                .child(
                    div()
                        .id("grid-rows-dec")
                        .px(px(3.0))
                        .cursor_pointer()
                        .text_color(rgba_color(t.text_muted))
                        .on_click(cx.listener(|this, _, _w, cx| this.adjust_grid_dim(-1, 0, cx)))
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
                        .on_click(cx.listener(|this, _, _w, cx| this.adjust_grid_dim(1, 0, cx)))
                        .child("+"),
                )
                .child(div().text_color(rgba_color(t.text_muted)).child("×"))
                .child(
                    div()
                        .id("grid-cols-dec")
                        .px(px(3.0))
                        .cursor_pointer()
                        .text_color(rgba_color(t.text_muted))
                        .on_click(cx.listener(|this, _, _w, cx| this.adjust_grid_dim(0, -1, cx)))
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
                        .on_click(cx.listener(|this, _, _w, cx| this.adjust_grid_dim(0, 1, cx)))
                        .child("+"),
                ),
        );

        // Right group: + Terminal, Broadcast, All Hosts, Host Switch, Live counter
        let mut right = div().flex().items_center().gap(px(5.0));

        right = right.child(
            div()
                .id("term-spawn-smart")
                .px(px(7.0))
                .py(px(2.0))
                .rounded(px(4.0))
                .cursor_pointer()
                .bg(rgba_color(t.accent_primary_button))
                .text_color(rgba_color(t.text_strong))
                .on_click(cx.listener(|this, _, _w, cx| this.spawn_smart_terminal(cx)))
                .child("+ Terminal"),
        );

        right = right.child(
            div()
                .id("term-broadcast-toggle")
                .px(px(7.0))
                .py(px(2.0))
                .rounded(px(4.0))
                .cursor_pointer()
                .border_1()
                .border_color(if broadcast {
                    rgba_color(t.accent)
                } else {
                    rgba_color(t.border_hairline)
                })
                .bg(if broadcast {
                    rgba_color(t.accent.with_alpha(0.22))
                } else {
                    rgba_color(t.surface_2)
                })
                .text_color(if broadcast {
                    rgba_color(t.accent)
                } else {
                    rgba_color(t.text_secondary)
                })
                .on_click(cx.listener(|this, _, _w, cx| this.toggle_broadcast(cx)))
                .child(if broadcast {
                    "Broadcast: ON"
                } else {
                    "Broadcast"
                }),
        );

        right = right.child(
            div()
                .id("term-open-all-hosts")
                .px(px(7.0))
                .py(px(2.0))
                .rounded(px(4.0))
                .cursor_pointer()
                .bg(rgba_color(t.cloud_pill_bg))
                .border_1()
                .border_color(rgba_color(t.cloud_pill_border))
                .text_color(rgba_color(t.cloud_pill_fg))
                .on_click(cx.listener(|this, _, _w, cx| this.open_all_cloud_hosts(cx)))
                .child("All Hosts"),
        );

        let host_label = focused_host.unwrap_or_else(|| "local".to_owned());
        right = right.child(
            div()
                .id("term-host-switch-btn")
                .px(px(7.0))
                .py(px(2.0))
                .rounded(px(4.0))
                .cursor_pointer()
                .bg(rgba_color(t.surface_2))
                .border_1()
                .border_color(rgba_color(t.border_hairline))
                .text_color(rgba_color(t.text_primary))
                .on_click(cx.listener(|this, _, _w, cx| {
                    this.host_picker_open = !this.host_picker_open;
                    cx.notify();
                }))
                .child(format!("Host: {host_label} ▾")),
        );

        right = right.child(
            div()
                .text_color(rgba_color(t.text_muted))
                .child(format!("{live_count}/{total_sessions} live")),
        );

        bar = bar.child(left).child(right);
        bar
    }

    fn render_session_strip(
        &self,
        sessions: &[TerminalSummary],
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.ctx.theme();
        let mut strip = div()
            .id("terminal-session-strip")
            .h(px(24.0))
            .w_full()
            .flex()
            .items_center()
            .gap(px(4.0))
            .px(px(8.0))
            .bg(rgba_color(t.surface_sunken))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .overflow_x_hidden()
            .text_xs();

        strip = strip.child(
            div()
                .text_color(rgba_color(t.text_muted))
                .mr(px(4.0))
                .child("PTYs:"),
        );

        if sessions.is_empty() {
            strip = strip.child(
                div()
                    .text_color(rgba_color(t.text_muted))
                    .child("None — click + Terminal to spawn"),
            );
        } else {
            for summary in sessions {
                let term_id = summary.id.clone();
                let kill_id = summary.id.clone();
                let is_attached = summary.attached_cell.is_some();
                let is_focused = summary.attached_cell == Some(self.focused_cell);
                let dot_color = if summary.running {
                    rgba_color(t.success)
                } else {
                    rgba_color(t.text_muted)
                };
                let cell_tag = match summary.attached_cell {
                    Some(c) => format!("#{}", c + 1),
                    None => "bg".to_owned(),
                };

                strip = strip.child(
                    div()
                        .id(SharedString::from(format!("pty-pill-{}", summary.id)))
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .px(px(6.0))
                        .py(px(1.0))
                        .rounded(px(4.0))
                        .cursor_pointer()
                        .bg(if is_focused {
                            rgba_color(t.surface_2)
                        } else if is_attached {
                            rgba_color(t.surface_1)
                        } else {
                            rgba_color(t.surface_0)
                        })
                        .border_1()
                        .border_color(if is_focused {
                            rgba_color(t.accent)
                        } else {
                            rgba_color(t.border_hairline)
                        })
                        .on_click(cx.listener(move |this, _, _w, cx| {
                            this.assign_session_to_focused_cell(term_id.clone(), cx);
                        }))
                        .child(div().w(px(6.0)).h(px(6.0)).rounded_full().bg(dot_color))
                        .child(
                            div()
                                .text_color(rgba_color(t.text_primary))
                                .child(summary.title.clone()),
                        )
                        .child(
                            div()
                                .text_color(rgba_color(t.accent))
                                .child(summary.host.as_str().to_owned()),
                        )
                        .child(
                            div()
                                .text_color(rgba_color(t.text_muted))
                                .child(cell_tag),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("pty-kill-{}", summary.id)))
                                .px(px(2.0))
                                .text_color(rgba_color(t.text_muted))
                                .on_click(cx.listener(move |this, _, _w, cx| {
                                    this.kill_session(kill_id.clone(), cx);
                                }))
                                .child("×"),
                        ),
                );
            }
        }

        if let Some(ref notice) = self.status_notice {
            strip = strip.child(
                div()
                    .ml_auto()
                    .text_color(rgba_color(t.text_muted))
                    .child(notice.clone()),
            );
        }

        strip
    }

    fn render_host_picker(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let hosts = self.ctx.remote.list_hosts();

        let mut bar = div()
            .id("terminal-host-picker")
            .w_full()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(4.0))
            .px(px(8.0))
            .py(px(4.0))
            .bg(rgba_color(t.surface_3))
            .border_b_1()
            .border_color(rgba_color(t.border_hairline))
            .text_xs();

        bar = bar.child(
            div()
                .text_color(rgba_color(t.text_muted))
                .child("Switch focused cell host:"),
        );

        bar = bar.child(
            div()
                .id("switch-host-local")
                .px(px(6.0))
                .py(px(2.0))
                .rounded(px(4.0))
                .cursor_pointer()
                .bg(rgba_color(t.surface_2))
                .text_color(rgba_color(t.text_primary))
                .on_click(cx.listener(|this, _, _w, cx| {
                    this.switch_focused_host(HostId::local(), cx);
                }))
                .child("local"),
        );

        for host in hosts.into_iter().take(12) {
            let hid = host.id.clone();
            let label = host.alias.clone();
            bar = bar.child(
                div()
                    .id(SharedString::from(format!("switch-host-{}", host.id)))
                    .px(px(6.0))
                    .py(px(2.0))
                    .rounded(px(4.0))
                    .cursor_pointer()
                    .bg(rgba_color(t.cloud_pill_bg))
                    .text_color(rgba_color(t.cloud_pill_fg))
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.switch_focused_host(hid.clone(), cx);
                    }))
                    .child(label),
            );
        }

        bar
    }

    fn render_cell(
        &self,
        cell_index: usize,
        assignment: Option<TerminalId>,
        snapshot: Option<Arc<TerminalRenderSnapshot>>,
        summary: Option<TerminalSummary>,
        palette: TerminalAnsiPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_focused = cell_index == self.focused_cell;
        let term_bg = rgba_color(palette.background);

        let header_title = summary
            .as_ref()
            .map(|s| format!("{} · {}", s.title, s.host.as_str()))
            .unwrap_or_else(|| format!("Cell #{} (empty)", cell_index + 1));

        let mut cell = div()
            .id(SharedString::from(format!("term-cell-{cell_index}")))
            .flex_1()
            .h_full()
            .min_w(px(60.0))
            .min_h(px(48.0))
            .flex()
            .flex_col()
            .bg(term_bg)
            .border_1()
            .border_color(if is_focused {
                rgba_color(t.border_focus)
            } else {
                rgba_color(t.border_subtle)
            })
            .on_click(cx.listener(move |this, _, window, cx| {
                this.focused_cell = cell_index;
                window.focus(&this.focus_handle);
                cx.notify();
            }));

        // Slim cell header
        cell = cell.child(
            div()
                .h(px(20.0))
                .w_full()
                .px(px(6.0))
                .flex()
                .items_center()
                .justify_between()
                .bg(rgba_color(t.surface_1))
                .border_b_1()
                .border_color(rgba_color(t.border_subtle))
                .text_xs()
                .child(
                    div()
                        .text_color(if is_focused {
                            rgba_color(t.text_strong)
                        } else {
                            rgba_color(t.text_muted)
                        })
                        .child(header_title),
                )
                .child(
                    div()
                        .text_color(rgba_color(t.text_muted))
                        .child(format!("#{}", cell_index + 1)),
                ),
        );

        // Terminal canvas body
        if let (Some(term_id), Some(snap)) = (assignment, snapshot) {
            let terminals_ref = self.ctx.terminals.clone();
            let last_dims = self.last_cell_dims.get(&term_id).copied();
            let term_id_for_resize = term_id.clone();
            let (snap_cols, snap_rows) = (snap.cols, snap.rows);

            cell = cell.child(
                div().flex_1().w_full().h_full().p(px(4.0)).child(
                    canvas(
                        move |bounds, _window, _cx| {
                            let w_px: f32 = bounds.size.width.into();
                            let h_px: f32 = bounds.size.height.into();
                            let target_cols = ((w_px / CELL_CHAR_WIDTH_PX).floor() as u16).max(20);
                            let target_rows = ((h_px / CELL_LINE_HEIGHT_PX).floor() as u16).max(4);
                            if last_dims != Some((target_cols, target_rows))
                                && (snap_cols != target_cols || snap_rows != target_rows)
                                && let Ok(mut reg) = terminals_ref.write()
                            {
                                let _ = reg.resize(&term_id_for_resize, target_cols, target_rows);
                            }
                            bounds
                        },
                        move |bounds, _prepaint_bounds, window, cx| {
                            paint_terminal_snapshot(bounds, &snap, palette, is_focused, window, cx);
                        },
                    )
                    .size_full(),
                ),
            );
        } else {
            cell = cell.child(
                div()
                    .flex_1()
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_xs()
                    .text_color(rgba_color(t.text_muted))
                    .child("Empty cell — click + Terminal or any PTY pill above"),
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
        let t = self.ctx.theme();
        let (rows, cols, broadcast, assignments, sessions, live_count, snapshots) = {
            if let Ok(reg) = self.ctx.terminals.read() {
                let grid = reg.grid().clone();
                let sessions = reg.list();
                let live_count = reg.live_count();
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
                    live_count,
                    snaps,
                )
            } else {
                (1, 1, false, Vec::new(), Vec::new(), 0, HashMap::new())
            }
        };

        let summary_by_id: HashMap<TerminalId, TerminalSummary> = sessions
            .iter()
            .cloned()
            .map(|s| (s.id.clone(), s))
            .collect();

        let focused_host = assignments
            .iter()
            .find(|a| a.cell_index == self.focused_cell)
            .and_then(|a| summary_by_id.get(&a.terminal_id))
            .map(|s| s.host.as_str().to_owned());

        let mut root = div()
            .id("terminal-grid-root")
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(t.bottom_panel_bg))
            .font(ui_font())
            .child(self.render_toolbar(
                rows,
                cols,
                broadcast,
                live_count,
                sessions.len(),
                focused_host,
                cx,
            ))
            .child(self.render_session_strip(&sessions, cx));

        if self.host_picker_open {
            root = root.child(self.render_host_picker(cx));
        }

        // 2D Grid container (rows × cols)
        let mut grid_el = div()
            .id("terminal-grid-matrix")
            .flex_1()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .p(px(2.0));

        for r in 0..(rows as usize) {
            let mut row_el = div().flex_1().w_full().flex().flex_row().gap(px(2.0));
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
                    assigned,
                    snap,
                    sum,
                    t.terminal,
                    cx,
                ));
            }
            grid_el = grid_el.child(row_el);
        }

        root.child(grid_el)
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

fn paint_terminal_snapshot(
    bounds: Bounds<Pixels>,
    snap: &TerminalRenderSnapshot,
    palette: TerminalAnsiPalette,
    is_focused: bool,
    window: &mut Window,
    cx: &mut App,
) {
    let font = mono_font();
    let default_bg: Rgba = rgba_color(palette.background);
    window.paint_quad(fill(bounds, default_bg));

    let max_h: f32 = bounds.size.height.into();
    let visible_rows = ((max_h / CELL_LINE_HEIGHT_PX).floor() as usize).max(1);

    for (row_idx, row_snap) in snap.rows_data.iter().take(visible_rows).enumerate() {
        let y = bounds.origin.y + px(row_idx as f32 * CELL_LINE_HEIGHT_PX);

        // Build contiguous runs for this row and paint non-default cell backgrounds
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

            // Paint explicit cell background when non-default or inverted
            if cell.inverse || cell.bg != TerminalColor::DefaultBg {
                let cell_x = bounds.origin.x + px(col_idx as f32 * CELL_CHAR_WIDTH_PX);
                let cell_w = if cell.wide {
                    CELL_CHAR_WIDTH_PX * 2.0
                } else {
                    CELL_CHAR_WIDTH_PX
                };
                let cell_bounds = Bounds {
                    origin: Point::new(cell_x, y),
                    size: Size::new(px(cell_w), px(CELL_LINE_HEIGHT_PX)),
                };
                window.paint_quad(fill(cell_bounds, bg_color));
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
        let cx_px = bounds.origin.x + px(snap.cursor_col as f32 * CELL_CHAR_WIDTH_PX);
        let cy_px = bounds.origin.y + px(snap.cursor_row as f32 * CELL_LINE_HEIGHT_PX);
        let cursor_color = if is_focused {
            hsla_color(palette.cursor.with_alpha(0.75))
        } else {
            hsla_color(palette.cursor.with_alpha(0.30))
        };
        let cursor_bounds = Bounds {
            origin: point(cx_px, cy_px),
            size: size(px(CELL_CHAR_WIDTH_PX), px(CELL_LINE_HEIGHT_PX)),
        };
        window.paint_quad(fill(cursor_bounds, cursor_color));
    }
}
