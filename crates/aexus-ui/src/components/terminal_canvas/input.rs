//! Keyboard, mouse, scroll wheel, link click, and CJK IME (`EntityInputHandler`) input handlers
//! for [`super::TerminalCanvasView`].

use std::ops::Range;
use std::sync::atomic::Ordering;

use gpui::{
    Bounds, Context, EntityInputHandler, KeyDownEvent, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, Pixels, Point, ScrollWheelEvent, ShapedLine, SharedString, TextRun,
    UTF16Selection, Window, point, px, size,
};

use super::paint::{FALLBACK_CELL_CHAR_WIDTH_PX, snap_line_height_px, snap_px};
use super::protocol::{
    CellSelection, compute_scrollback_thumb, encode_terminal_key, encode_terminal_mouse_event,
    is_reserved_workbench_chord, macos_line_edit_bytes, mouse_modifier_bits,
    selection_col_in_cells, word_span_in_cells,
};
use super::{HoveredLinkKind, KeyPassThroughMode, TerminalCanvasEvent, TerminalCanvasView};
use crate::components::platform_open::open_url;
use crate::ime::{relative_byte_to_utf16, relative_utf16_to_byte};
use crate::theme::{hsla_color, mono_font, zoom_from_window};

impl TerminalCanvasView {
    pub(super) fn handle_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.focus_handle.is_focused(window) {
            return;
        }
        self.touch_cursor();
        let (mods, key) = (ev.keystroke.modifiers, ev.keystroke.key.as_str());
        if !self.ime_marked_text.is_empty() {
            // Keep composition keystrokes out of ancestor workbench shortcuts.
            cx.stop_propagation();
            if key == "escape" {
                self.ime_marked_text.clear();
                self.ime_selected_utf16 = 0..0;
                cx.notify();
            }
            return;
        }
        // Explicitly allow reserved workbench chords to bubble straight to `AexusWorkbench`
        // without encoding to PTY or calling `cx.stop_propagation()`.
        if is_reserved_workbench_chord(key, mods) {
            return;
        }
        if mods.platform {
            if let Some(b) = macos_line_edit_bytes(key, mods) {
                cx.stop_propagation();
                self.selection = None;
                self.send_user_bytes(b);
                return;
            }
            match key {
                "f" if !mods.shift && !mods.alt => {
                    cx.stop_propagation();
                    cx.emit(TerminalCanvasEvent::FindRequested);
                    return;
                }
                "c" if !mods.shift && !mods.alt => {
                    if self.has_selection() || self.config.key_mode == KeyPassThroughMode::ShellPanel
                    {
                        cx.stop_propagation();
                        let _ = self.copy_selection(cx);
                    }
                    return;
                }
                "v" if !mods.shift && !mods.alt => {
                    cx.stop_propagation();
                    self.paste_clipboard(cx);
                    return;
                }
                "a" if !mods.shift && !mods.alt => {
                    cx.stop_propagation();
                    self.select_all(cx);
                    return;
                }
                "k" if !mods.shift && !mods.alt => {
                    cx.stop_propagation();
                    self.clear_scrollback(cx);
                    return;
                }
                _ => return,
            }
        }
        if mods.control && mods.shift && !mods.alt {
            if key == "c" {
                cx.stop_propagation();
                let _ = self.copy_selection(cx);
                return;
            }
            if key == "v" {
                cx.stop_propagation();
                self.paste_clipboard(cx);
                return;
            }
        }
        if mods.shift
            && !mods.control
            && !mods.alt
            && matches!(key, "pageup" | "pagedown" | "home" | "end")
        {
            let page = self.snapshot().map(|s| s.rows.max(4) as i32).unwrap_or(20);
            if let Ok(r) = self.registry.read() {
                match key {
                    "pageup" => {
                        let _ = r.scroll_display(&self.terminal_id, page);
                    }
                    "pagedown" => {
                        let _ = r.scroll_display(&self.terminal_id, -page);
                    }
                    "home" => {
                        let _ = r.scroll_to_top(&self.terminal_id);
                    }
                    _ => {
                        let _ = r.scroll_to_bottom(&self.terminal_id);
                    }
                }
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }
        if mods.control && !mods.alt {
            if matches!(key, "`" | "~" | "tab") || (mods.shift && key == "g") {
                return;
            }
            if key.len() == 1 && key.as_bytes()[0].is_ascii_alphabetic() {
                let b = key.as_bytes()[0].to_ascii_lowercase() - b'a' + 1;
                if b == 3 {
                    self.selection = None;
                }
                cx.stop_propagation();
                self.send_user_bytes(&[b]);
                cx.notify();
                return;
            }
            let ctrl_punct: Option<&[u8]> = match key {
                "[" => Some(&[0x1b]),
                "\\" => Some(&[0x1c]),
                "]" => Some(&[0x1d]),
                "-" | "_" => Some(&[0x1f]),
                _ => None,
            };
            if let Some(b) = ctrl_punct {
                cx.stop_propagation();
                self.send_user_bytes(b);
                return;
            }
        }
        if let Some(b) = macos_line_edit_bytes(key, mods) {
            cx.stop_propagation();
            self.selection = None;
            self.send_user_bytes(b);
            return;
        }
        if key == "escape"
            && self.has_selection()
            && self.config.key_mode == KeyPassThroughMode::ShellPanel
        {
            cx.stop_propagation();
            self.selection = None;
            cx.notify();
            return;
        }
        // Key support is independent of the destination's VT mode; the
        // accepted key is encoded separately for each broadcast recipient.
        if encode_terminal_key(key, mods, false, false).is_some() {
            cx.stop_propagation();
            self.selection = None;
            self.send_user_key(key, mods);
            cx.notify();
            return;
        }
        if !self.input_handler_active.load(Ordering::Relaxed) {
            if key == "space" {
                cx.stop_propagation();
                self.selection = None;
                self.send_user_bytes(b" ");
                cx.notify();
            } else if let Some(ref ch) = ev.keystroke.key_char
                && !ch.is_empty()
            {
                cx.stop_propagation();
                self.selection = None;
                self.send_user_bytes(ch.as_bytes());
                cx.notify();
            }
        }
    }

    pub(super) fn handle_mouse_down(&mut self, ev: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus_handle);
        if let Ok(mut reg) = self.registry.write() {
            let _ = reg.mark_seen(&self.terminal_id);
        }
        let zoom = zoom_from_window(window);
        let Some(snap) = self.snapshot() else { return };
        if let Some(bounds) = self.canvas_bounds.lock().ok().and_then(|g| *g)
            && !snap.alt_screen
            && snap.history_size > 0
        {
            let (bw, bh) = (f32::from(bounds.size.width), f32::from(bounds.size.height));
            let (rx, ry) = (
                f32::from(ev.position.x - bounds.origin.x),
                f32::from(ev.position.y - bounds.origin.y),
            );
            if rx >= bw - (10.0 * zoom).max(10.0)
                && let Some((top, th)) = compute_scrollback_thumb(
                    snap.history_size,
                    snap.rows as usize,
                    snap.display_offset,
                    bh,
                )
            {
                let grab = if ry >= top && ry <= top + th {
                    ry - top
                } else {
                    let progress = ((ry - th * 0.5) / (bh - th).max(1.0)).clamp(0.0, 1.0);
                    let delta = ((1.0 - progress) * snap.history_size as f32).round() as i32
                        - snap.display_offset as i32;
                    if delta != 0
                        && let Ok(r) = self.registry.read()
                    {
                        let _ = r.scroll_display(&self.terminal_id, delta);
                    }
                    th * 0.5
                };
                self.dragging_scrollbar_grab = Some(grab);
                self.dragging_selection = false;
                cx.notify();
                return;
            }
        }
        let Some((row, col)) = self.hit_test_coord(ev.position, zoom) else {
            self.selection = None;
            cx.notify();
            return;
        };
        if !ev.modifiers.shift && snap.mouse_tracking_active() {
            let (c1, r1) = (col + 1, row + 1);
            if let Some(b) = encode_terminal_mouse_event(
                mouse_modifier_bits(ev.modifiers),
                c1,
                r1,
                true,
                snap.sgr_mouse,
            ) {
                self.send_bytes(&b);
            }
            self.active_mouse_tracking = Some((0, (c1, r1)));
            return;
        }
        let col = snap.rows_data.get(row)
            .map_or(col, |r| selection_col_in_cells(&r.cells, col));
        let stable = (row as isize - snap.display_offset as isize, col);
        self.mouse_dragged = false;
        match ev.click_count {
            2 => {
                let (s, e) = snap
                    .rows_data
                    .get(row)
                    .and_then(|r| word_span_in_cells(&r.cells, col))
                    .unwrap_or((col, col));
                self.selection = Some(CellSelection {
                    anchor: (stable.0, s),
                    head: (stable.0, e),
                });
                self.dragging_selection = false;
            }
            3.. => {
                let last = snap
                    .rows_data
                    .get(row)
                    .map(|r| r.cells.len().saturating_sub(1))
                    .unwrap_or(79);
                self.selection = Some(CellSelection {
                    anchor: (stable.0, 0),
                    head: (stable.0, last),
                });
                self.dragging_selection = false;
            }
            _ => {
                let anchor = if ev.modifiers.shift {
                    self.selection.map(|s| s.anchor).unwrap_or(stable)
                } else {
                    stable
                };
                self.selection = Some(CellSelection { anchor, head: stable });
                self.dragging_selection = true;
                self.mouse_dragged = false;
            }
        }
        cx.notify();
    }

    pub(super) fn handle_mouse_move(&mut self, ev: &MouseMoveEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self
            .dragging_sash_flag
            .as_ref()
            .is_some_and(|f| f.load(Ordering::Relaxed))
        {
            return;
        }
        let zoom = zoom_from_window(window);
        if let Some((btn, last)) = self.active_mouse_tracking {
            if let Some(snap) = self.snapshot()
                && (snap.mouse_drag || snap.mouse_motion)
                && let Some((r, c)) = self.hit_test_coord(ev.position, zoom)
            {
                let next = (c + 1, r + 1);
                if next != last {
                    self.active_mouse_tracking = Some((btn, next));
                    if let Some(b) = encode_terminal_mouse_event(
                        (btn + 32) | mouse_modifier_bits(ev.modifiers),
                        next.0,
                        next.1,
                        true,
                        snap.sgr_mouse,
                    ) {
                        self.send_bytes(&b);
                    }
                }
            }
            return;
        }
        if let Some(grab) = self.dragging_scrollbar_grab {
            if !ev.dragging() {
                self.dragging_scrollbar_grab = None;
                cx.notify();
                return;
            }
            if let Some(bounds) = self.canvas_bounds.lock().ok().and_then(|g| *g)
                && let Some(snap) = self.snapshot()
                && !snap.alt_screen
                && snap.history_size > 0
            {
                let bh = f32::from(bounds.size.height);
                if let Some((_, th)) = compute_scrollback_thumb(
                    snap.history_size,
                    snap.rows as usize,
                    snap.display_offset,
                    bh,
                ) {
                    let progress = ((f32::from(ev.position.y - bounds.origin.y) - grab)
                        / (bh - th).max(1.0))
                    .clamp(0.0, 1.0);
                    let delta = ((1.0 - progress) * snap.history_size as f32).round() as i32
                        - snap.display_offset as i32;
                    if delta != 0
                        && let Ok(r) = self.registry.read()
                    {
                        let _ = r.scroll_display(&self.terminal_id, delta);
                        cx.notify();
                    }
                }
            }
            return;
        }
        if self.dragging_selection {
            if !ev.dragging() {
                if !self.has_selection() {
                    self.selection = None;
                }
                self.dragging_selection = false;
                self.mouse_dragged = false;
                cx.notify();
                return;
            }
            if let Some((r, c)) = self.hit_test_coord(ev.position, zoom)
                && let Some(snap) = self.snapshot()
            {
                let c = snap.rows_data.get(r)
                    .map_or(c, |row| selection_col_in_cells(&row.cells, c));
                let next = (r as isize - snap.display_offset as isize, c);
                if let Some(ref mut sel) = self.selection
                    && sel.head != next
                {
                    sel.head = next;
                    self.mouse_dragged = true;
                    cx.notify();
                }
            }
            return;
        }
        let Some((row, col)) = self.hit_test_coord(ev.position, zoom) else {
            self.last_motion_pos = None;
            if self.hovered_link.take().is_some() {
                cx.notify();
            }
            return;
        };
        if let Some(snap) = self.snapshot() {
            if !ev.modifiers.shift && snap.mouse_motion && self.last_motion_pos != Some((col + 1, row + 1)) {
                self.last_motion_pos = Some((col + 1, row + 1));
                if let Some(b) = encode_terminal_mouse_event(
                    (3 + 32) | mouse_modifier_bits(ev.modifiers),
                    col + 1,
                    row + 1,
                    true,
                    snap.sgr_mouse,
                ) {
                    self.send_bytes(&b);
                }
            }
            let next_link = self.detect_link_at(row, col, &snap);
            if self.hovered_link != next_link {
                self.hovered_link = next_link;
                cx.notify();
            }
        }
    }

    pub(super) fn handle_mouse_up(&mut self, ev: &MouseUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        let zoom = zoom_from_window(window);
        if let Some((btn, last)) = self.active_mouse_tracking {
            // The right-button release must reach the TUI too, but a different
            // button's release must not end the active press.
            let released = match ev.button {
                gpui::MouseButton::Left => 0,
                gpui::MouseButton::Right => 2,
                _ => return,
            };
            if btn != released {
                return;
            }
            self.active_mouse_tracking = None;
            if let Some(snap) = self.snapshot()
                && snap.mouse_tracking_active()
            {
                let (c1, r1) = self
                    .hit_test_coord(ev.position, zoom)
                    .map(|(r, c)| (c + 1, r + 1))
                    .unwrap_or(last);
                if let Some(b) = encode_terminal_mouse_event(
                    btn | mouse_modifier_bits(ev.modifiers),
                    c1,
                    r1,
                    false,
                    snap.sgr_mouse,
                ) {
                    self.send_bytes(&b);
                }
            }
            return;
        }
        if ev.button != gpui::MouseButton::Left {
            return;
        }
        if self.dragging_scrollbar_grab.take().is_some() {
            cx.notify();
            return;
        }
        let was_dragged = self.mouse_dragged;
        self.mouse_dragged = false;
        if self.dragging_selection {
            self.dragging_selection = false;
            if !was_dragged && self.selection.is_some_and(|s| !s.is_non_empty()) {
                self.selection = None;
                let primary_mod = if cfg!(target_os = "macos") {
                    ev.modifiers.platform
                } else {
                    ev.modifiers.control || ev.modifiers.platform
                };
                if !was_dragged
                    && let Some((r, c)) = self.hit_test_coord(ev.position, zoom)
                    && let Some(snap) = self.snapshot()
                    && let Some(link) = self.detect_link_at(r, c, &snap)
                {
                    match link.kind {
                        HoveredLinkKind::Url(url) if primary_mod => {
                            if self.config.auto_open_urls {
                                open_url(url.clone());
                            }
                            cx.emit(TerminalCanvasEvent::UrlClicked(url));
                        }
                        HoveredLinkKind::File {
                            raw_path,
                            line_1based,
                            col_1based,
                        } if primary_mod || line_1based.is_some() => {
                            cx.emit(TerminalCanvasEvent::FileLinkClicked {
                                raw_path,
                                line_1based,
                                col_1based,
                            });
                        }
                        _ => {}
                    }
                }
                cx.notify();
            }
        }
    }

    pub(super) fn handle_scroll_wheel(
        &mut self,
        ev: &ScrollWheelEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let zoom = zoom_from_window(window);
        let scale = window.scale_factor().max(1.0);
        let line_h = snap_line_height_px(self.config.line_height_px * zoom.clamp(0.5, 3.0), scale);
        let vertical = f32::from(ev.delta.pixel_delta(px(line_h)).y);
        if vertical == 0.0 {
            return;
        }
        // Consume even fractional vertical trackpad events; otherwise an
        // ancestor scroll surface may move before the accumulator reaches a row.
        cx.stop_propagation();
        self.scroll_accum_y += vertical;
        let delta = (self.scroll_accum_y / line_h).trunc() as i32;
        if delta == 0 {
            return;
        }
        self.scroll_accum_y -= delta as f32 * line_h;
        let hit = self
            .hit_test_coord(ev.position, zoom)
            .map(|(r, c)| (c + 1, r + 1))
            .unwrap_or((1, 1));
        if let Some(snap) = self.snapshot() {
            if snap.mouse_tracking_active() && !ev.modifiers.shift {
                let btn = (if delta > 0 { 64 } else { 65 }) | mouse_modifier_bits(ev.modifiers);
                if let Some(seq) =
                    encode_terminal_mouse_event(btn, hit.0, hit.1, true, snap.sgr_mouse)
                {
                    self.send_bytes(&seq.repeat(delta.unsigned_abs().clamp(1, 5) as usize));
                }
            } else if snap.alt_screen {
                let seq: &[u8] = match (delta > 0, snap.app_cursor) {
                    (true, true) => b"\x1bOA",
                    (true, false) => b"\x1b[A",
                    (false, true) => b"\x1bOB",
                    (false, false) => b"\x1b[B",
                };
                self.send_bytes(&seq.repeat(delta.unsigned_abs().clamp(1, 5) as usize));
            } else if let Ok(r) = self.registry.read() {
                let _ = r.scroll_display(&self.terminal_id, delta);
            }
        }
        cx.notify();
    }
}

impl TerminalCanvasView {
    fn ime_cursor_geometry(
        &self,
        window: &Window,
        fallback: Option<Bounds<Pixels>>,
    ) -> Option<(Bounds<Pixels>, Point<Pixels>, f32, f32)> {
        let snap = self.snapshot()?;
        let bounds = self.canvas_bounds.lock().ok().and_then(|g| *g).or(fallback)?;
        let cw = self.measured_cell_w.lock().ok()
            .map(|g| *g).unwrap_or(FALLBACK_CELL_CHAR_WIDTH_PX).max(2.0);
        let scale = window.scale_factor().max(1.0);
        let lh = snap_line_height_px(
            self.config.line_height_px * zoom_from_window(window).clamp(0.5, 3.0),
            scale,
        );
        let ox = snap_px(f32::from(bounds.origin.x), scale);
        let oy = snap_px(f32::from(bounds.origin.y), scale);
        let cursor = point(
            px(snap_px(ox + snap.cursor_col as f32 * cw, scale)),
            px(snap_px(oy + snap.cursor_row as f32 * lh, scale)),
        );
        Some((bounds, cursor, cw, lh))
    }

    fn shape_ime_preedit(&self, window: &mut Window) -> Option<ShapedLine> {
        if self.ime_marked_text.is_empty() {
            return None;
        }
        let font_px = (self.config.font_size_px * zoom_from_window(window).clamp(0.5, 3.0)).max(7.0);
        let run = TextRun {
            len: self.ime_marked_text.len(),
            font: mono_font(),
            color: hsla_color(self.active_theme().terminal.foreground),
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        Some(window.text_system().shape_line(
            SharedString::from(self.ime_marked_text.clone()),
            px(font_px),
            &[run],
            None,
        ))
    }
}

impl EntityInputHandler for TerminalCanvasView {
    fn text_for_range(
        &mut self,
        r16: Range<usize>,
        adj: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let s = relative_utf16_to_byte(&self.ime_marked_text, r16.start);
        let e = relative_utf16_to_byte(&self.ime_marked_text, r16.end).max(s);
        *adj = Some(
            relative_byte_to_utf16(&self.ime_marked_text, s)
                ..relative_byte_to_utf16(&self.ime_marked_text, e),
        );
        Some(self.ime_marked_text[s..e].to_owned())
    }

    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.ime_selected_utf16.clone(),
            reversed: false,
        })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        (!self.ime_marked_text.is_empty()).then(|| 0..self.ime_marked_text.encode_utf16().count())
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        if !self.ime_marked_text.is_empty() {
            self.ime_marked_text.clear();
            self.ime_selected_utf16 = 0..0;
            cx.notify();
        }
    }

    fn replace_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.ime_marked_text.clear();
        self.ime_selected_utf16 = 0..0;
        // The platform input handler belongs to a rendered frame and can
        // briefly outlive its focus. Never commit into the previous PTY.
        if !self.focus_handle.is_focused(window) {
            cx.notify();
            return;
        }
        self.touch_cursor();
        if !text.is_empty() {
            self.selection = None;
            self.send_user_bytes(text.as_bytes());
        }
        cx.notify();
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        new_text: &str,
        sel: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.focus_handle.is_focused(window) {
            self.ime_marked_text.clear();
            self.ime_selected_utf16 = 0..0;
            cx.notify();
            return;
        }
        self.touch_cursor();
        self.ime_marked_text = new_text.to_owned();
        let len16 = self.ime_marked_text.encode_utf16().count();
        let selected = sel.unwrap_or(len16..len16);
        let start = relative_utf16_to_byte(&self.ime_marked_text, selected.start);
        let end = relative_utf16_to_byte(&self.ime_marked_text, selected.end).max(start);
        self.ime_selected_utf16 = relative_byte_to_utf16(&self.ime_marked_text, start)
            ..relative_byte_to_utf16(&self.ime_marked_text, end);
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        range: Range<usize>,
        elem_bounds: Bounds<Pixels>,
        window: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let (bounds, cursor, cw, lh) = self.ime_cursor_geometry(window, Some(elem_bounds))?;
        let (offset, width) = if let Some(shaped) = self.shape_ime_preedit(window) {
            let start = relative_utf16_to_byte(&self.ime_marked_text, range.start);
            let end = relative_utf16_to_byte(&self.ime_marked_text, range.end).max(start);
            let x0 = shaped.x_for_index(start);
            let x1 = shaped.x_for_index(end);
            (f32::from(x0), f32::from(x1 - x0).max(cw))
        } else {
            (0.0, cw)
        };
        let left = f32::from(bounds.origin.x);
        let top = f32::from(bounds.origin.y);
        let right = f32::from(bounds.origin.x + bounds.size.width).max(left);
        let bottom = f32::from(bounds.origin.y + bounds.size.height).max(top);
        let x = (f32::from(cursor.x) + offset).clamp(left, (right - cw).max(left));
        let y = f32::from(cursor.y).clamp(top, (bottom - lh).max(top));
        Some(Bounds::new(
            point(px(x), px(y)),
            size(px(width.min((right - x).max(1.0))), px(lh)),
        ))
    }

    fn character_index_for_point(
        &mut self,
        position: Point<Pixels>,
        window: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        let (bounds, cursor, _, lh) = self.ime_cursor_geometry(window, None)?;
        if !bounds.contains(&position) || position.y < cursor.y || position.y >= cursor.y + px(lh) {
            return None;
        }
        let shaped = self.shape_ime_preedit(window)?;
        let x = position.x - cursor.x;
        if x < px(0.0) || x > shaped.width {
            return None;
        }
        let index = shaped.index_for_x(x).unwrap_or(self.ime_marked_text.len());
        Some(relative_byte_to_utf16(&self.ime_marked_text, index))
    }
}

