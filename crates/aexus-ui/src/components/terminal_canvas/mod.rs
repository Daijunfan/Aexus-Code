//! Shared 120Hz GPU-painted VT100/TrueColor `TerminalCanvasView` GPUI entity powering BOTH
//! Bottom Integrated Shell Terminals (`TerminalGridView`) AND Main-Area Native Coding Agent
//! PTY Tabs (`AgentPtyTabView`).
//!
//! Protocol & UX guarantees:
//! - **Shift+Enter**: encodes `\x1b[13;2u` (Kitty CSI-u) when `snapshot.kitty_keyboard` is true,
//!   else `\x1b\r` (never plain `\r`!).
//! - **Focus In/Out (`?1004h`)**: emits `\x1b[I` / `\x1b[O` when `snapshot.focus_in_out` is true.
//! - **Zoom & Resize**: recalculates `cols × rows` from measured cell metrics and calls
//!   `registry.resize(id, cols, rows)`.

mod input;
mod paint;
mod protocol;

use std::ops::Range;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use aexus_contract::TerminalId;
use aexus_design::{ColorRgba, ThemeTokens};
use aexus_terminal::vt_actor::TerminalSearchMatch;
use aexus_terminal::{TerminalRegistry, TerminalRenderSnapshot};
use gpui::prelude::*;
use gpui::{
    App, AsyncApp, Bounds, ClipboardItem, Context, CursorStyle, ElementInputHandler, EventEmitter,
    FocusHandle, Focusable, HitboxBehavior, MouseButton, MouseDownEvent, Pixels, Point,
    SharedString, Subscription, Task, Window, canvas, div, point, px, size,
};
use tokio::sync::Notify;

use crate::actions::{ClearTerminal, EditorCopy, EditorFind, EditorPaste, EditorSelectAll};
use crate::assets::{codicon, icon};
use crate::event_bridge::spawn_notify_listener;
use crate::theme::{hsla_color, rgba_color, sp, zoom_from_window};

use paint::{FALLBACK_CELL_CHAR_WIDTH_PX, snap_line_height_px};
pub use paint::{
    MIN_TERMINAL_CONTRAST_RATIO, TerminalPaintCaches, TerminalPaintParams, contrast_ratio_hsla,
    ensure_min_contrast_hsla, measure_mono_cell_width, paint_terminal_snapshot,
    relative_luminance_rgba,
};
pub use protocol::{
    CellSelection, DetectedFileLink, DetectedUrlLink, compute_scrollback_thumb, encode_focus_event,
    encode_shift_enter, encode_terminal_key, encode_terminal_mouse_event, find_matches_in_lines,
    format_paste_payload, is_reserved_workbench_chord, macos_line_edit_bytes, mouse_modifier_bits,
    parse_file_link_at_col, parse_url_link_at_col, step_find_match, word_span_in_cells,
};

const CURSOR_BLINK_INTERVAL_MS: u64 = 530;
const CURSOR_SOLID_GRACE_MS: u64 = 480;

/// Controls which keyboard chords are forwarded to the PTY vs allowed to bubble to workbench chrome.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum KeyPassThroughMode {
    /// Bottom shell terminal panel: allows split/pane/grid chords to bubble to `TerminalGridView`.
    ShellPanel,
    /// Main-area native coding agent PTY tab: forwards all TUI controls directly to PTY while
    /// letting reserved workbench `Cmd` chords bubble cleanly.
    AgentPtyTab,
}

/// Configurable presentation and interaction policy for [`TerminalCanvasView`].
#[derive(Clone, Debug)]
pub struct TerminalCanvasConfig {
    pub padding_x_px: f32,
    pub padding_y_px: f32,
    pub font_size_px: f32,
    pub line_height_px: f32,
    pub cursor_visible: bool,
    pub show_scroll_to_bottom_button: bool,
    pub auto_open_urls: bool,
    pub background_override: Option<ColorRgba>,
    pub key_mode: KeyPassThroughMode,
    pub debug_selector: Option<String>,
}

impl Default for TerminalCanvasConfig {
    fn default() -> Self {
        Self::shell_panel()
    }
}

impl TerminalCanvasConfig {
    /// Preset for the Bottom Integrated Shell Terminal panel.
    pub fn shell_panel() -> Self {
        Self {
            padding_x_px: 12.0,
            padding_y_px: 4.0,
            font_size_px: 12.5,
            line_height_px: 18.0,
            cursor_visible: true,
            show_scroll_to_bottom_button: true,
            auto_open_urls: true,
            background_override: None,
            key_mode: KeyPassThroughMode::ShellPanel,
            debug_selector: None,
        }
    }

    /// Preset for Main-Area Native Coding Agent PTY Tabs (`editor_bg` full-bleed canvas).
    pub fn agent_pty_tab() -> Self {
        Self {
            padding_x_px: 10.0,
            padding_y_px: 10.0,
            font_size_px: 13.0,
            line_height_px: 19.0,
            cursor_visible: true,
            show_scroll_to_bottom_button: true,
            auto_open_urls: true,
            background_override: None,
            key_mode: KeyPassThroughMode::AgentPtyTab,
            debug_selector: Some("agent-pty-terminal-canvas".to_owned()),
        }
    }
}

/// Events emitted by [`TerminalCanvasView`] to its parent (`AgentPtyTabView` / `TerminalGridView`).
#[derive(Clone, Debug, PartialEq)]
pub enum TerminalCanvasEvent {
    UrlClicked(String),
    FileLinkClicked {
        raw_path: String,
        line_1based: Option<usize>,
        col_1based: Option<usize>,
    },
    ContextMenuRequested {
        position: Point<Pixels>,
        has_selection: bool,
    },
    FindRequested,
    /// Scrollback/visible-line clear was accepted by the terminal registry.
    ScrollbackCleared,
    Focused,
    Blurred,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HoveredLinkKind {
    Url(String),
    File {
        raw_path: String,
        line_1based: Option<usize>,
        col_1based: Option<usize>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HoveredLink {
    row: usize,
    start_col: usize,
    end_col_inclusive: usize,
    kind: HoveredLinkKind,
}

/// Standalone interactive 120Hz GPUI terminal canvas bound to a `TerminalId` and `TerminalRegistry`.
pub struct TerminalCanvasView {
    terminal_id: TerminalId,
    registry: Arc<RwLock<TerminalRegistry>>,
    focus_handle: FocusHandle,
    config: TerminalCanvasConfig,
    theme: ThemeTokens,
    theme_provider: Option<Arc<dyn Fn() -> ThemeTokens + Send + Sync>>,
    dragging_sash_flag: Option<Arc<AtomicBool>>,
    paint_caches: Arc<Mutex<TerminalPaintCaches>>,
    canvas_bounds: Arc<Mutex<Option<Bounds<Pixels>>>>,
    measured_cell_w: Arc<Mutex<f32>>,
    last_scale_bits: Arc<AtomicU32>,
    sent_resize_dims: Arc<Mutex<Option<(u16, u16)>>>,
    scroll_accum_y: f32,
    selection: Option<CellSelection>,
    dragging_selection: bool,
    mouse_dragged: bool,
    dragging_scrollbar_grab: Option<f32>,
    active_mouse_tracking: Option<(u8, (usize, usize))>,
    last_motion_pos: Option<(usize, usize)>,
    hovered_link: Option<HoveredLink>,
    find_matches: Vec<TerminalSearchMatch>,
    find_active_idx: Option<usize>,
    ime_marked_text: String,
    ime_selected_utf16: Range<usize>,
    input_handler_active: Arc<AtomicBool>,
    cursor_blink_visible: bool,
    last_input_at: Instant,
    last_observed_focused: bool,
    blink_task: Option<Task<()>>,
    window_subs_bound: bool,
    _subs: Vec<Subscription>,
}

impl EventEmitter<TerminalCanvasEvent> for TerminalCanvasView {}

impl Focusable for TerminalCanvasView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl TerminalCanvasView {
    pub fn new(
        terminal_id: TerminalId,
        registry: Arc<RwLock<TerminalRegistry>>,
        vt_notify: Arc<Notify>,
        config: TerminalCanvasConfig,
        theme: ThemeTokens,
        cx: &mut Context<Self>,
    ) -> Self {
        spawn_notify_listener(vt_notify, Some(Duration::from_millis(8)), cx, |_v, cx| {
            cx.notify();
        });
        Self {
            terminal_id,
            registry,
            focus_handle: cx.focus_handle(),
            config,
            theme,
            theme_provider: None,
            dragging_sash_flag: None,
            paint_caches: Arc::new(Mutex::new(TerminalPaintCaches::default())),
            canvas_bounds: Arc::new(Mutex::new(None)),
            measured_cell_w: Arc::new(Mutex::new(FALLBACK_CELL_CHAR_WIDTH_PX)),
            last_scale_bits: Arc::new(AtomicU32::new(1.0_f32.to_bits())),
            sent_resize_dims: Arc::new(Mutex::new(None)),
            scroll_accum_y: 0.0,
            selection: None,
            dragging_selection: false,
            mouse_dragged: false,
            dragging_scrollbar_grab: None,
            active_mouse_tracking: None,
            last_motion_pos: None,
            hovered_link: None,
            find_matches: Vec::new(),
            find_active_idx: None,
            ime_marked_text: String::new(),
            ime_selected_utf16: 0..0,
            input_handler_active: Arc::new(AtomicBool::new(false)),
            cursor_blink_visible: true,
            last_input_at: Instant::now(),
            last_observed_focused: false,
            blink_task: None,
            window_subs_bound: false,
            _subs: Vec::new(),
        }
    }

    pub fn with_theme_provider(mut self, provider: Arc<dyn Fn() -> ThemeTokens + Send + Sync>) -> Self {
        self.theme_provider = Some(provider);
        self
    }
    pub fn with_dragging_sash_flag(mut self, flag: Arc<AtomicBool>) -> Self {
        self.dragging_sash_flag = Some(flag);
        self
    }
    pub fn terminal_id(&self) -> &TerminalId { &self.terminal_id }
    pub fn config(&self) -> &TerminalCanvasConfig { &self.config }
    pub fn has_selection(&self) -> bool {
        self.selection.is_some_and(|s| {
            // Equal endpoints are valid for an explicit one-cell selection,
            // but not for an ordinary mouse-down awaiting click/drag resolution.
            s.is_non_empty() || !self.dragging_selection || self.mouse_dragged
        })
    }
    pub fn current_dims(&self) -> Option<(u16, u16)> { self.sent_resize_dims.lock().ok().and_then(|g| *g) }
    pub fn focus(&self, window: &mut Window) { window.focus(&self.focus_handle); }

    pub fn set_terminal_id(&mut self, id: TerminalId, cx: &mut Context<Self>) {
        if self.terminal_id != id {
            self.terminal_id = id;
            self.selection = None;
            self.hovered_link = None;
            self.active_mouse_tracking = None;
            self.last_motion_pos = None;
            self.dragging_selection = false;
            self.mouse_dragged = false;
            self.dragging_scrollbar_grab = None;
            self.scroll_accum_y = 0.0;
            self.ime_marked_text.clear();
            self.ime_selected_utf16 = 0..0;
            self.find_matches.clear();
            self.find_active_idx = None;
            if let Ok(mut g) = self.sent_resize_dims.lock() { *g = None; }
            cx.notify();
        }
    }
    pub fn set_config(&mut self, config: TerminalCanvasConfig, cx: &mut Context<Self>) { self.config = config; cx.notify(); }
    pub fn set_theme(&mut self, theme: ThemeTokens, cx: &mut Context<Self>) { self.theme = theme; cx.notify(); }
    pub fn set_find_highlights(&mut self, matches: Vec<TerminalSearchMatch>, active: Option<usize>, cx: &mut Context<Self>) {
        self.find_matches = matches;
        self.find_active_idx = active;
        cx.notify();
    }
    fn active_theme(&self) -> ThemeTokens { self.theme_provider.as_ref().map(|p| (p)()).unwrap_or(self.theme) }
    fn snapshot(&self) -> Option<Arc<TerminalRenderSnapshot>> { self.registry.read().ok()?.snapshot(&self.terminal_id).ok() }
    /// Send protocol-only traffic (mouse, wheel and focus reports) to this PTY.
    fn send_bytes(&self, data: &[u8]) { if let Ok(r) = self.registry.read() { let _ = r.write(&self.terminal_id, data); } }

    /// Broadcast only accepted user input, after the canvas has resolved local
    /// shortcuts and IME. Each destination can encode against its own VT state.
    fn send_user_input(&self, send: impl Fn(&TerminalRegistry, &TerminalId) -> bool) {
        let Ok(reg) = self.registry.read() else { return };
        if !send(&reg, &self.terminal_id) {
            return;
        }
        if self.config.key_mode != KeyPassThroughMode::ShellPanel {
            return;
        }
        let grid = reg.grid();
        let total = grid.cell_count();
        if !grid.broadcast_input
            || !grid.cells.iter().any(|a| a.cell_index < total && a.terminal_id == self.terminal_id)
            || !reg.get(&self.terminal_id).is_some_and(|s| s.kind.is_shell())
        {
            return;
        }
        for assignment in &grid.cells {
            if assignment.cell_index >= total || assignment.terminal_id == self.terminal_id {
                continue;
            }
            if reg.get(&assignment.terminal_id).is_some_and(|s| s.kind.is_shell() && s.running) {
                // A disconnected peer must not prevent delivery to later panes.
                send(&reg, &assignment.terminal_id);
            }
        }
    }

    fn send_user_bytes(&self, bytes: &[u8]) {
        if !bytes.is_empty() {
            self.send_user_input(|reg, id| reg.write(id, bytes).is_ok());
        }
    }

    fn send_user_key(&self, key: &str, mods: gpui::Modifiers) {
        self.send_user_input(|reg, id| {
            let (app_cursor, kitty_keyboard) = reg.snapshot(id)
                .map(|s| (s.app_cursor, s.kitty_keyboard))
                .unwrap_or((false, false));
            encode_terminal_key(key, mods, app_cursor, kitty_keyboard)
                .is_some_and(|bytes| reg.write(id, bytes).is_ok())
        });
    }

    fn send_focus_if_enabled(&self, focused: bool) {
        if self.snapshot().is_some_and(|s| s.focus_in_out) { self.send_bytes(encode_focus_event(focused)); }
    }
    fn touch_cursor(&mut self) { self.cursor_blink_visible = true; self.last_input_at = Instant::now(); }

    /// End local transient gestures without discarding an already committed selection.
    fn cancel_transient_input(&mut self) {
        self.input_handler_active.store(false, Ordering::Relaxed);
        self.ime_marked_text.clear();
        self.ime_selected_utf16 = 0..0;
        if self.dragging_selection && !self.has_selection() {
            self.selection = None;
        }
        self.dragging_selection = false;
        self.mouse_dragged = false;
        self.dragging_scrollbar_grab = None;
        self.hovered_link = None;
        self.last_motion_pos = None;
        self.scroll_accum_y = 0.0;
        if let Some((button, (col, row))) = self.active_mouse_tracking.take()
            && let Some(snap) = self.snapshot()
            && snap.mouse_tracking_active()
            && let Some(bytes) = encode_terminal_mouse_event(button, col, row, false, snap.sgr_mouse)
        {
            // A focus switch may swallow the platform mouse-up event.
            self.send_bytes(&bytes);
        }
    }

    fn sync_observed_focus(&mut self, focused: bool, cx: &mut Context<Self>) {
        if focused == self.last_observed_focused {
            return;
        }
        self.last_observed_focused = focused;
        if focused {
            self.touch_cursor();
            self.ensure_blink_timer(cx);
            self.send_focus_if_enabled(true);
            cx.emit(TerminalCanvasEvent::Focused);
        } else {
            self.cancel_transient_input();
            self.stop_blink_timer();
            self.send_focus_if_enabled(false);
            cx.emit(TerminalCanvasEvent::Blurred);
        }
    }

    fn ensure_blink_timer(&mut self, cx: &mut Context<Self>) {
        if self.blink_task.is_some() {
            return;
        }
        self.blink_task = Some(cx.spawn(async move |this, cx: &mut AsyncApp| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(CURSOR_BLINK_INTERVAL_MS))
                    .await;
                if this
                    .update(cx, |v, cx| {
                        if v.last_input_at.elapsed() >= Duration::from_millis(CURSOR_SOLID_GRACE_MS)
                        {
                            v.cursor_blink_visible = !v.cursor_blink_visible;
                            cx.notify();
                        }
                    })
                    .is_err()
                {
                    break;
                }
            }
        }));
    }

    fn stop_blink_timer(&mut self) {
        self.blink_task = None;
        self.cursor_blink_visible = true;
    }

    pub fn copy_selection(&self, cx: &mut Context<Self>) -> Option<String> {
        let sel = self.selection.filter(|_| self.has_selection())?;
        let ((sr, sc), (er, ec)) = sel.normalized();
        let text = self
            .registry
            .read()
            .ok()?
            .extract_grid_text_range(&self.terminal_id, sr as i32, sc, er as i32, ec)?;
        if !text.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
        }
        Some(text)
    }

    pub fn paste_clipboard(&mut self, cx: &mut Context<Self>) {
        if let Some(text) = cx.read_from_clipboard().and_then(|c| c.text())
            && !text.is_empty()
        {
            self.selection = None;
            self.touch_cursor();
            self.send_user_input(|reg, id| {
                let bracketed = reg.snapshot(id).is_ok_and(|s| s.bracketed_paste);
                reg.write(id, &format_paste_payload(&text, bracketed)).is_ok()
            });
            cx.notify();
        }
    }

    pub fn select_all(&mut self, cx: &mut Context<Self>) {
        if let Some(snap) = self.snapshot() {
            self.selection = Some(CellSelection {
                anchor: (-(snap.history_size as isize), 0),
                head: (
                    (snap.rows as isize).saturating_sub(1),
                    (snap.cols as usize).saturating_sub(1),
                ),
            });
            cx.notify();
        }
    }

    pub fn clear_selection(&mut self, cx: &mut Context<Self>) {
        if self.selection.take().is_some() {
            cx.notify();
        }
    }

    pub fn scroll_to_bottom(&mut self, cx: &mut Context<Self>) {
        if let Ok(r) = self.registry.read() {
            let _ = r.scroll_to_bottom(&self.terminal_id);
        }
        cx.notify();
    }

    pub fn clear_scrollback(&mut self, cx: &mut Context<Self>) {
        let cleared = self.registry.read().is_ok_and(|r| r.clear(&self.terminal_id).is_ok());
        if cleared {
            self.selection = None;
            self.dragging_selection = false;
            self.mouse_dragged = false;
            self.find_matches.clear();
            self.find_active_idx = None;
            self.hovered_link = None;
            cx.emit(TerminalCanvasEvent::ScrollbackCleared);
        }
        cx.notify();
    }

    fn hit_test_coord(&self, pos: Point<Pixels>, zoom: f32) -> Option<(usize, usize)> {
        let bounds = self.canvas_bounds.lock().ok().and_then(|g| *g)?;
        if !bounds.contains(&pos) {
            return None;
        }
        let cell_w = self
            .measured_cell_w
            .lock()
            .ok()
            .map(|g| *g)
            .unwrap_or(FALLBACK_CELL_CHAR_WIDTH_PX)
            .max(2.0);
        // Use the same Retina-snapped line height as render/prepaint/IME geometry.
        let scale = f32::from_bits(self.last_scale_bits.load(Ordering::Relaxed)).max(1.0);
        let line_h = snap_line_height_px(self.config.line_height_px * zoom.clamp(0.5, 3.0), scale);
        let origin_x = paint::snap_px(f32::from(bounds.origin.x), scale);
        let origin_y = paint::snap_px(f32::from(bounds.origin.y), scale);
        let col = ((f32::from(pos.x) - origin_x).max(0.0) / cell_w).floor() as usize;
        let row = ((f32::from(pos.y) - origin_y).max(0.0) / line_h).floor() as usize;
        let snap = self.snapshot()?;
        (row < snap.rows as usize && col < snap.cols as usize).then_some((row, col))
    }

    fn detect_link_at(&self, row: usize, col: usize, snap: &TerminalRenderSnapshot) -> Option<HoveredLink> {
        let cells = &snap.rows_data.get(row)?.cells;
        if let Some(u) = parse_url_link_at_col(cells, col) {
            return Some(HoveredLink {
                row,
                start_col: u.start_col,
                end_col_inclusive: u.end_col_inclusive,
                kind: HoveredLinkKind::Url(u.url),
            });
        }
        let f = parse_file_link_at_col(cells, col)?;
        Some(HoveredLink {
            row,
            start_col: f.start_col,
            end_col_inclusive: f.end_col_inclusive,
            kind: HoveredLinkKind::File {
                raw_path: f.raw_path,
                line_1based: f.line_1based,
                col_1based: f.col_1based,
            },
        })
    }

}

impl Render for TerminalCanvasView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.window_subs_bound {
            self.window_subs_bound = true;
            let fh = self.focus_handle.clone();
            self._subs.extend([
                cx.on_focus(&fh, window, |this, window, cx| {
                    this.sync_observed_focus(window.is_window_active(), cx);
                    cx.notify();
                }),
                cx.on_blur(&fh, window, |this, _, cx| {
                    // The input handler may have been registered even while the
                    // platform window was inactive, so clear transient state
                    // even if the focus-transition flag is already false.
                    if !this.last_observed_focused {
                        this.cancel_transient_input();
                    }
                    this.sync_observed_focus(false, cx);
                    this.stop_blink_timer();
                    cx.notify();
                }),
                cx.observe_window_activation(window, |this, window, cx| {
                    let active = this.focus_handle.is_focused(window) && window.is_window_active();
                    this.sync_observed_focus(active, cx);
                    cx.notify();
                }),
            ]);
        }

        let focused = self.focus_handle.is_focused(window) && window.is_window_active();
        // GPUI's focus callbacks run after drawing. If render observes the
        // transition first, publish the same entity event as the callback.
        self.sync_observed_focus(focused, cx);
        if focused {
            self.ensure_blink_timer(cx);
        } else {
            self.stop_blink_timer();
        }

        let t = self.active_theme();
        let is_dark = t.appearance.is_dark();
        let scale = window.scale_factor().max(1.0);
        self.last_scale_bits.store(scale.to_bits(), Ordering::Relaxed);
        let zoom = zoom_from_window(window).clamp(0.5, 3.0);
        let cell_font_px = (self.config.font_size_px * zoom).max(7.0);
        let cell_line_h_px = snap_line_height_px(self.config.line_height_px * zoom, scale);
        let mut palette = t.terminal;
        palette.background = self.config.background_override.unwrap_or(match self.config.key_mode {
            KeyPassThroughMode::AgentPtyTab => t.editor_bg,
            KeyPassThroughMode::ShellPanel => t.panel_bg,
        });
        if !is_dark {
            palette.cursor = t.border_focus;
        }

        let snap = self
            .snapshot()
            .unwrap_or_else(|| Arc::new(TerminalRenderSnapshot::empty(80, 24)));
        let display_offset = snap.display_offset;
        let show_scroll_btn =
            self.config.show_scroll_to_bottom_button && !snap.alt_screen && display_offset > 0;
        let (snap_cols, snap_rows) = (snap.cols, snap.rows);
        let (snap_alt_screen, snap_history_size) = (snap.alt_screen, snap.history_size);
        let pad_right_px = (self.config.padding_x_px * zoom).max(0.0);
        let (reg_ref, tid_resize, sent_ref) = (
            Arc::clone(&self.registry),
            self.terminal_id.clone(),
            Arc::clone(&self.sent_resize_dims),
        );
        let (bounds_ref, cw_ref, caches_pre, caches_paint) = (
            Arc::clone(&self.canvas_bounds),
            Arc::clone(&self.measured_cell_w),
            Arc::clone(&self.paint_caches),
            Arc::clone(&self.paint_caches),
        );
        let (sash_ref, fh_ime, entity, active_flag) = (
            self.dragging_sash_flag.clone(),
            self.focus_handle.clone(),
            cx.entity(),
            Arc::clone(&self.input_handler_active),
        );
        let selection = self.selection.filter(|_| self.has_selection());
        let link_ul = self
            .hovered_link
            .as_ref()
            .map(|l| (l.row, l.start_col, l.end_col_inclusive));
        let find_hl = (!self.find_matches.is_empty())
            .then(|| (self.find_matches.clone(), self.find_active_idx));
        let ime_marked = (!self.ime_marked_text.is_empty()).then(|| self.ime_marked_text.clone());
        let (cursor_vis_cfg, blink_vis, is_drag_sb, accent_hsla) = (
            self.config.cursor_visible,
            self.cursor_blink_visible,
            self.dragging_scrollbar_grab.is_some(),
            hsla_color(t.border_focus),
        );
        let selector = self
            .config
            .debug_selector
            .clone()
            .unwrap_or_else(|| format!("terminal-canvas-{}", self.terminal_id.as_str()));

        let mut root = div()
            .id(SharedString::from(format!(
                "term-canvas-{}",
                self.terminal_id.as_str()
            )))
            .debug_selector(move || selector.clone())
            .key_context("Terminal")
            .track_focus(&self.focus_handle)
            .relative()
            .size_full()
            .min_h_0()
            .overflow_hidden()
            .bg(rgba_color(palette.background))
            .px(sp(self.config.padding_x_px))
            .py(sp(self.config.padding_y_px))
            .cursor(if self.dragging_scrollbar_grab.is_some() {
                CursorStyle::Arrow
            } else if self.hovered_link.is_some() {
                CursorStyle::PointingHand
            } else {
                CursorStyle::IBeam
            })
            .on_action(cx.listener(|this, _: &ClearTerminal, window, cx| {
                if !this.focus_handle.is_focused(window) {
                    cx.propagate();
                    return;
                }
                this.clear_scrollback(cx);
            }))
            .on_action(cx.listener(|this, _: &EditorCopy, window, cx| {
                if !this.focus_handle.is_focused(window) {
                    cx.propagate();
                    return;
                }
                let _ = this.copy_selection(cx);
            }))
            .on_action(cx.listener(|this, _: &EditorPaste, window, cx| {
                if !this.focus_handle.is_focused(window) {
                    cx.propagate();
                    return;
                }
                this.paste_clipboard(cx);
            }))
            .on_action(cx.listener(|this, _: &EditorSelectAll, window, cx| {
                if !this.focus_handle.is_focused(window) {
                    cx.propagate();
                    return;
                }
                this.select_all(cx);
            }))
            .on_action(cx.listener(|this, _: &EditorFind, window, cx| {
                if !this.focus_handle.is_focused(window) {
                    cx.propagate();
                    return;
                }
                cx.emit(TerminalCanvasEvent::FindRequested);
            }))
            .on_key_down(cx.listener(Self::handle_key_down))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::handle_mouse_down))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                    window.focus(&this.focus_handle);
                    let z = zoom_from_window(window);
                    if !ev.modifiers.shift
                        && let Some(s) = this.snapshot()
                        && s.mouse_tracking_active()
                        && let Some((r, c)) = this.hit_test_coord(ev.position, z)
                    {
                        if let Some(b) = encode_terminal_mouse_event(
                            2 | mouse_modifier_bits(ev.modifiers),
                            c + 1,
                            r + 1,
                            true,
                            s.sgr_mouse,
                        ) {
                            this.send_bytes(&b);
                        }
                        this.active_mouse_tracking = Some((2, (c + 1, r + 1)));
                        return;
                    }
                    cx.emit(TerminalCanvasEvent::ContextMenuRequested {
                        position: ev.position,
                        has_selection: this.has_selection(),
                    });
                }),
            )
            .on_mouse_move(cx.listener(Self::handle_mouse_move))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::handle_mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::handle_mouse_up))
            .on_mouse_up(MouseButton::Right, cx.listener(Self::handle_mouse_up))
            .on_mouse_up_out(MouseButton::Right, cx.listener(Self::handle_mouse_up))
            .on_scroll_wheel(cx.listener(Self::handle_scroll_wheel))
            .child(
                canvas(
                    move |bounds, window, _| {
                        let cw = measure_mono_cell_width(window, cell_font_px, &caches_pre);
                        if let Ok(mut g) = cw_ref.lock() {
                            *g = cw;
                        }
                        if let Ok(mut g) = bounds_ref.lock() {
                            *g = Some(bounds);
                        }
                        if !sash_ref.as_ref().is_some_and(|f| f.load(Ordering::Relaxed)) {
                            let cols = ((f32::from(bounds.size.width) / cw).floor() as u16).max(20);
                            let rows =
                                ((f32::from(bounds.size.height) / cell_line_h_px).floor() as u16)
                                    .max(3);
                            let dims = (cols, rows);
                            if (snap_cols != cols || snap_rows != rows)
                                && sent_ref.lock().ok().and_then(|g| *g) != Some(dims)
                                && let Ok(mut reg) = reg_ref.write()
                                && reg.resize(&tid_resize, cols, rows).is_ok()
                                && let Ok(mut sent) = sent_ref.lock()
                            {
                                *sent = Some(dims);
                            }
                        }
                        let bw = f32::from(bounds.size.width).max(0.0);
                        let bh = f32::from(bounds.size.height).max(0.0);
                        let sb_hitbox = (!snap_alt_screen
                            && snap_history_size > 0
                            && bw > 0.5
                            && bh > 0.5
                            && compute_scrollback_thumb(
                                snap_history_size,
                                snap_rows as usize,
                                display_offset,
                                bh,
                            )
                            .is_some())
                        .then(|| {
                            let sb_w = (10.0 * zoom).max(10.0).min(bw);
                            window.insert_hitbox(
                                Bounds::new(
                                    point(
                                        bounds.origin.x + bounds.size.width - px(sb_w),
                                        bounds.origin.y,
                                    ),
                                    size(px(sb_w + pad_right_px), bounds.size.height),
                                ),
                                HitboxBehavior::Normal,
                            )
                        });
                        (cw, sb_hitbox)
                    },
                    move |bounds, (cell_w, sb_hitbox), window, cx| {
                        if let Some(ref sb_hb) = sb_hitbox {
                            window.set_cursor_style(CursorStyle::Arrow, sb_hb);
                        }
                        if fh_ime.is_focused(window) {
                            window.handle_input(
                                &fh_ime,
                                ElementInputHandler::new(bounds, entity.clone()),
                                cx,
                            );
                            active_flag.store(true, Ordering::Relaxed);
                        } else {
                            active_flag.store(false, Ordering::Relaxed);
                        }
                        paint_terminal_snapshot(
                            TerminalPaintParams {
                                bounds,
                                cell_w,
                                cell_font_px,
                                cell_line_h_px,
                                snap: &snap,
                                palette,
                                cursor_visible_override: cursor_vis_cfg,
                                cursor_has_focus: focused,
                                cursor_blink_visible: blink_vis,
                                selection,
                                find_highlights: find_hl.as_ref().map(|(m, a)| (m.as_slice(), *a)),
                                link_underline: link_ul,
                                ime_marked: ime_marked.as_deref(),
                                accent_hsla,
                                is_dark,
                                zoom,
                                is_dragging_scrollbar: is_drag_sb,
                            },
                            &caches_paint,
                            window,
                            cx,
                        );
                    },
                )
                .size_full(),
            );

        if show_scroll_btn {
            root = root.child(
                div()
                    .id("terminal-canvas-scroll-bottom")
                    .absolute()
                    .bottom(sp(8.0))
                    .right(sp(14.0))
                    .px(sp(8.0))
                    .py(sp(4.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(t.menu_bg))
                    .border_1()
                    .border_color(rgba_color(t.menu_border))
                    .shadow_sm()
                    .cursor_pointer()
                    .hover(|s| s.bg(rgba_color(t.list_hover_bg)))
                    .active(|s| s.bg(rgba_color(t.toolbar_active_bg)))
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_primary))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.scroll_to_bottom(cx);
                            window.focus(&this.focus_handle);
                        }),
                    )
                    .child(format!("Scroll to bottom ({display_offset})"))
                    .child(codicon(icon::CHEVRON_DOWN, 12.0, hsla_color(t.text_primary))),
            );
        }

        root
    }
}
