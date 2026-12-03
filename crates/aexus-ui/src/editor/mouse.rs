//! Mouse click/drag selection, gutter selection, scrollbar drag, Cmd-click links,
//! Alt-click multi-cursor, and smooth 120Hz scroll wheel handling.

use std::path::PathBuf;

use gpui::{Context, MouseDownEvent, MouseMoveEvent, MouseUpEvent, ScrollWheelEvent, Window, px};

use crate::components::platform_open::open_url;
use crate::ime::{SecondarySelection, normalize_secondary_selections};

use super::helpers::{EditorLinkTarget, detect_link_at_byte, merge_drag_span, word_range_at};
use super::minimap::minimap_slider_geometry;
use super::shape_cache::MAX_HORIZONTAL_SCROLL_PX;
use super::{DragSelectionMode, EditorContextMenu, EditorView, ScrollbarDrag};

impl EditorView {
    pub(super) fn handle_right_mouse_down(
        &mut self,
        ev: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        cx.stop_propagation();
        let prev_marked = self.ime.marked_bytes.clone();
        let orig_len = self
            .ime_preedit
            .as_ref()
            .map(|s| s.original_replaced_text.len())
            .unwrap_or(0);
        let hit_raw = self.hit_test_byte_offset(ev.position, window);
        let _ = self.rollback_code_ime_preedit();
        window.focus(&self.focus_handle);
        if let Some(raw_off) = hit_raw {
            let byte_off =
                Self::adjust_byte_for_rolled_back_preedit(raw_off, prev_marked.as_ref(), orig_len);
            let inside_sel = (!self.ime.selected_bytes.is_empty()
                && byte_off >= self.ime.selected_bytes.start
                && byte_off <= self.ime.selected_bytes.end)
                || self.extra_selections.iter().any(|s| {
                    !s.range.is_empty() && byte_off >= s.range.start && byte_off <= s.range.end
                });
            if !inside_sel {
                self.extra_selections.clear();
                self.extra_goal_cols_px.clear();
                if let Some(doc_id) = self.active_doc_id()
                    && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
                    && let Ok(buf) = buf_lock.read()
                {
                    self.ime.set_caret(buf.clamp_char_boundary(byte_off));
                } else {
                    self.ime.set_caret(byte_off);
                }
                self.publish_cursor_status();
            }
        }
        self.context_menu = Some(EditorContextMenu { pos: ev.position });
        cx.notify();
    }

    pub(super) fn handle_mouse_down(
        &mut self,
        ev: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.context_menu = None;
        if self.goto_open {
            self.goto_open = false;
            self.goto_origin = None;
        }
        window.focus(&self.focus_handle);
        self.sync_active_doc_state();

        let prev_marked = self.ime.marked_bytes.clone();
        let orig_len = self
            .ime_preedit
            .as_ref()
            .map(|s| s.original_replaced_text.len())
            .unwrap_or(0);

        let maybe_metrics = self.metrics.lock().ok().map(|g| g.clone());
        if let Some(ref m) = maybe_metrics {
            let rel_x: f32 = (ev.position.x - m.canvas_bounds.origin.x).into();
            let rel_y: f32 = (ev.position.y - m.canvas_bounds.origin.y).into();
            let canvas_w: f32 = m.canvas_bounds.size.width.into();
            let canvas_h: f32 = m.canvas_bounds.size.height.into();

            // 1. Vertical scrollbar hit-test
            if rel_x >= (canvas_w - m.v_track_w)
                && let Some((track_h, thumb_top, thumb_h)) = self.v_scrollbar_geometry(m)
            {
                let grab_offset_y = if rel_y >= thumb_top && rel_y <= thumb_top + thumb_h {
                    rel_y - thumb_top
                } else {
                    let centered_top =
                        (rel_y - thumb_h * 0.5).clamp(0.0, (track_h - thumb_h).max(1.0));
                    let progress = centered_top / (track_h - thumb_h).max(1.0);
                    let line_h = m.line_h.max(1.0);
                    let max_scroll_y = (m.total_lines.saturating_sub(1) as f32) * line_h;
                    self.set_scroll_y_px(progress * max_scroll_y, m.total_lines, line_h);
                    thumb_h * 0.5
                };
                self.scrollbar_drag = Some(ScrollbarDrag::Vertical { grab_offset_y });
                self.dragging_selection = false;
                self.drag_mode = DragSelectionMode::Char;
                self.drag_anchor_span = None;
                self.dragging_gutter_line = None;
                cx.notify();
                return;
            }

            // 1b. Minimap click & drag-to-scroll hit-test
            if m.minimap_w > 1.0
                && rel_x >= (canvas_w - m.v_track_w - m.minimap_w)
                && rel_x < (canvas_w - m.v_track_w)
            {
                let (slider_top, slider_h, content_h) = minimap_slider_geometry(
                    canvas_h,
                    m.total_lines,
                    m.visible_lines,
                    self.top_line,
                    self.scroll_sub_y_px,
                    m.line_h,
                    self.zoom_factor(),
                );
                let usable = (content_h - slider_h).max(1.0);
                let grab_offset_y = if rel_y >= slider_top && rel_y <= slider_top + slider_h {
                    rel_y - slider_top
                } else {
                    let centered_top = (rel_y - slider_h * 0.5).clamp(0.0, usable);
                    let progress = (centered_top / usable).clamp(0.0, 1.0);
                    let line_h = m.line_h.max(1.0);
                    let max_scroll_y = (m.total_lines.saturating_sub(1) as f32) * line_h;
                    self.set_scroll_y_px(progress * max_scroll_y, m.total_lines, line_h);
                    slider_h * 0.5
                };
                self.scrollbar_drag = Some(ScrollbarDrag::Minimap { grab_offset_y });
                self.dragging_selection = false;
                self.drag_mode = DragSelectionMode::Char;
                self.drag_anchor_span = None;
                self.dragging_gutter_line = None;
                cx.notify();
                return;
            }

            // 2. Horizontal scrollbar hit-test
            if rel_y >= (canvas_h - m.h_track_h)
                && rel_x >= m.gutter_w
                && let Some((track_w, max_scroll_x, thumb_left, thumb_w)) =
                    self.h_scrollbar_geometry(m)
            {
                let local_x = rel_x - m.gutter_w;
                let grab_offset_x = if local_x >= thumb_left && local_x <= thumb_left + thumb_w {
                    local_x - thumb_left
                } else {
                    let centered_left =
                        (local_x - thumb_w * 0.5).clamp(0.0, (track_w - thumb_w).max(1.0));
                    let progress = centered_left / (track_w - thumb_w).max(1.0);
                    self.scroll_x_px =
                        (progress * max_scroll_x).clamp(0.0, MAX_HORIZONTAL_SCROLL_PX);
                    thumb_w * 0.5
                };
                self.scrollbar_drag = Some(ScrollbarDrag::Horizontal { grab_offset_x });
                self.dragging_selection = false;
                self.dragging_gutter_line = None;
                cx.notify();
                return;
            }

            // 3. Gutter full-line click & drag selection
            if rel_x < m.gutter_w
                && let Some(doc_id) = self.active_doc_id()
            {
                let _ = self.rollback_code_ime_preedit();
                if let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
                    && let Ok(buf) = buf_lock.read()
                    && let Some(clicked_line) =
                        self.hit_test_line(ev.position, buf.len_lines().max(1))
                {
                    let line_range = buf
                        .line_byte_range_with_newline(clicked_line)
                        .unwrap_or(0..0);
                    drop(buf);
                    self.ime.marked_bytes = None;
                    self.extra_selections.clear();
                    self.extra_goal_cols_px.clear();
                    self.ime.selected_bytes = line_range;
                    self.ime.selection_reversed = false;
                    self.dragging_gutter_line = Some(clicked_line);
                    self.dragging_selection = false;
                    self.goal_col_px = None;
                    self.touch_caret();
                    self.publish_cursor_status();
                    cx.notify();
                    return;
                }
            }
        }

        let Some(raw_target_byte) = self.hit_test_byte_offset(ev.position, window) else {
            return;
        };
        let _ = self.rollback_code_ime_preedit();
        let target_byte = if let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            buf.clamp_char_boundary(Self::adjust_byte_for_rolled_back_preedit(
                raw_target_byte,
                prev_marked.as_ref(),
                orig_len,
            ))
        } else {
            Self::adjust_byte_for_rolled_back_preedit(
                raw_target_byte,
                prev_marked.as_ref(),
                orig_len,
            )
        };

        self.seal_mc_typing_group();
        if let Some(doc_id) = self.active_doc_id() {
            self.ctx.doc_store.break_undo_coalescing(&doc_id);
        }
        self.ime.marked_bytes = None;
        self.goal_col_px = None;
        self.extra_goal_cols_px.clear();

        // Cmd+Click (macOS) / Ctrl+Click opens URL (via `platform_open::open_url`) or local file
        let link_mod = if cfg!(target_os = "macos") {
            ev.modifiers.platform && !ev.modifiers.alt && !ev.modifiers.control
        } else {
            ev.modifiers.control && !ev.modifiers.alt && !ev.modifiers.platform
        };
        if link_mod
            && ev.click_count == 1
            && let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            let ws_root = self
                .ctx
                .current_workspace()
                .filter(|ws| ws.root.is_local())
                .map(|ws| PathBuf::from(&ws.root.path));
            if let Some((_, target)) = detect_link_at_byte(&buf, target_byte, ws_root.as_deref()) {
                drop(buf);
                match target {
                    EditorLinkTarget::Url(url) => {
                        let _ = open_url(url);
                    }
                    EditorLinkTarget::LocalFile { path, line, col } => {
                        if let Some(c) = col
                            && let Ok(mut ui) = self.ctx.ui_state.write()
                        {
                            ui.cursor_status.pending_jump_col = Some(c.max(1));
                        }
                        let _ = self.ctx.open_file_at_line(&path, line);
                    }
                }
                self.dragging_selection = false;
                self.drag_anchor_byte = None;
                self.drag_mode = DragSelectionMode::Char;
                self.drag_anchor_span = None;
                cx.notify();
                return;
            }
        }

        // Alt+Click toggles secondary multi-cursor
        if ev.modifiers.alt && ev.click_count == 1 {
            self.push_multicursor_history();
            if let Some(pos) = self
                .extra_selections
                .iter()
                .position(|s| s.range == (target_byte..target_byte))
            {
                self.extra_selections.remove(pos);
            } else if self.ime.selected_bytes != (target_byte..target_byte) {
                self.extra_selections.push(SecondarySelection {
                    range: self.ime.selected_bytes.clone(),
                    reversed: self.ime.selection_reversed,
                });
                self.ime.set_caret(target_byte);
                normalize_secondary_selections(
                    &self.ime.selected_bytes,
                    &mut self.extra_selections,
                );
            }
            self.dragging_selection = false;
            self.drag_anchor_byte = None;
            self.drag_mode = DragSelectionMode::Char;
            self.drag_anchor_span = None;
            self.touch_caret();
            self.publish_cursor_status();
            cx.notify();
            return;
        }

        self.extra_selections.clear();
        match ev.click_count {
            2 => {
                let word_span = self.active_doc_id().and_then(|doc_id| {
                    let buf_lock = self.ctx.doc_store.get(&doc_id)?;
                    let buf = buf_lock.read().ok()?;
                    let wr = word_range_at(&buf, target_byte);
                    self.ime.selected_bytes = wr.clone();
                    self.ime.selection_reversed = false;
                    Some(wr)
                });
                if let Some(span) = word_span {
                    self.dragging_selection = true;
                    self.drag_mode = DragSelectionMode::Word;
                    self.drag_anchor_byte = Some(span.start);
                    self.drag_anchor_span = Some(span);
                } else {
                    self.dragging_selection = false;
                    self.drag_mode = DragSelectionMode::Char;
                    self.drag_anchor_byte = None;
                    self.drag_anchor_span = None;
                }
            }
            3.. => {
                let line_span = self.active_doc_id().and_then(|doc_id| {
                    let buf_lock = self.ctx.doc_store.get(&doc_id)?;
                    let buf = buf_lock.read().ok()?;
                    let (line, _) = buf.byte_to_line_col(target_byte);
                    let lr = buf
                        .line_byte_range_with_newline(line)
                        .unwrap_or(target_byte..target_byte);
                    self.ime.selected_bytes = lr.clone();
                    self.ime.selection_reversed = false;
                    Some(lr)
                });
                if let Some(span) = line_span {
                    self.dragging_selection = true;
                    self.drag_mode = DragSelectionMode::Line;
                    self.drag_anchor_byte = Some(span.start);
                    self.drag_anchor_span = Some(span);
                } else {
                    self.dragging_selection = false;
                    self.drag_mode = DragSelectionMode::Char;
                    self.drag_anchor_byte = None;
                    self.drag_anchor_span = None;
                }
            }
            _ => {
                self.drag_mode = DragSelectionMode::Char;
                self.drag_anchor_span = None;
                if ev.modifiers.shift {
                    let anchor = self.ime.anchor_byte();
                    self.set_selection_from_anchor(anchor, target_byte);
                    self.drag_anchor_byte = Some(anchor);
                    self.dragging_selection = true;
                } else {
                    self.ime.set_caret(target_byte);
                    self.drag_anchor_byte = Some(target_byte);
                    self.dragging_selection = true;
                }
            }
        }
        self.touch_caret();
        self.publish_cursor_status();
        cx.notify();
    }

    pub(super) fn handle_mouse_move(
        &mut self,
        ev: &MouseMoveEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let maybe_metrics = self.metrics.lock().ok().map(|g| g.clone());

        if !ev.dragging() {
            self.dragging_selection = false;
            self.drag_anchor_byte = None;
            self.drag_mode = DragSelectionMode::Char;
            self.drag_anchor_span = None;
            self.dragging_gutter_line = None;
            self.scrollbar_drag = None;
            let mut changed = false;
            if let Some(ref m) = maybe_metrics {
                let rel_x: f32 = (ev.position.x - m.canvas_bounds.origin.x).into();
                let rel_y: f32 = (ev.position.y - m.canvas_bounds.origin.y).into();
                let w: f32 = m.canvas_bounds.size.width.into();
                let h: f32 = m.canvas_bounds.size.height.into();
                let hv = rel_x >= (w - m.v_track_w) && m.total_lines > m.visible_lines;
                let hm = m.minimap_w > 1.0
                    && rel_x >= (w - m.v_track_w - m.minimap_w)
                    && rel_x < (w - m.v_track_w);
                let hh = !m.word_wrap
                    && rel_y >= (h - m.h_track_h)
                    && rel_x >= m.gutter_w
                    && rel_x < (w - m.v_track_w - m.minimap_w);
                if hv != self.hover_v_scrollbar
                    || hh != self.hover_h_scrollbar
                    || hm != self.hover_minimap
                {
                    self.hover_v_scrollbar = hv;
                    self.hover_h_scrollbar = hh;
                    self.hover_minimap = hm;
                    changed = true;
                }
            }

            let link_mod = if cfg!(target_os = "macos") {
                ev.modifiers.platform && !ev.modifiers.alt && !ev.modifiers.control
            } else {
                ev.modifiers.control && !ev.modifiers.alt && !ev.modifiers.platform
            };
            let next_link = if link_mod
                && !self.hover_v_scrollbar
                && !self.hover_h_scrollbar
                && let Some(doc_id) = self.active_doc_id()
                && let Some(byte_off) = self.hit_test_byte_offset(ev.position, window)
                && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
                && let Ok(buf) = buf_lock.read()
            {
                let ws_root = self
                    .ctx
                    .current_workspace()
                    .filter(|ws| ws.root.is_local())
                    .map(|ws| PathBuf::from(&ws.root.path));
                detect_link_at_byte(&buf, byte_off, ws_root.as_deref())
                    .map(|(range, target)| (doc_id, range, target))
            } else {
                None
            };
            if next_link != self.hovered_link {
                self.hovered_link = next_link;
                changed = true;
            }
            if changed {
                cx.notify();
            }
            return;
        }

        // 1. Scrollbar drag
        if let Some(drag) = self.scrollbar_drag
            && let Some(ref m) = maybe_metrics
        {
            match drag {
                ScrollbarDrag::Vertical { grab_offset_y } => {
                    if let Some((track_h, _, thumb_h)) = self.v_scrollbar_geometry(m) {
                        let rel_y: f32 = (ev.position.y - m.canvas_bounds.origin.y).into();
                        let usable = (track_h - thumb_h).max(1.0);
                        let progress = ((rel_y - grab_offset_y) / usable).clamp(0.0, 1.0);
                        let line_h = m.line_h.max(1.0);
                        let max_scroll_y = (m.total_lines.saturating_sub(1) as f32) * line_h;
                        let old_y = self.scroll_y_px(line_h);
                        self.set_scroll_y_px(progress * max_scroll_y, m.total_lines, line_h);
                        if (self.scroll_y_px(line_h) - old_y).abs() > 0.1 {
                            cx.notify();
                        }
                    }
                }
                ScrollbarDrag::Horizontal { grab_offset_x } => {
                    if let Some((track_w, max_scroll_x, _, thumb_w)) = self.h_scrollbar_geometry(m)
                    {
                        let rel_x: f32 = (ev.position.x - m.canvas_bounds.origin.x).into();
                        let local_x = rel_x - m.gutter_w;
                        let usable = (track_w - thumb_w).max(1.0);
                        let progress = ((local_x - grab_offset_x) / usable).clamp(0.0, 1.0);
                        let next_x = (progress * max_scroll_x).clamp(0.0, MAX_HORIZONTAL_SCROLL_PX);
                        if (next_x - self.scroll_x_px).abs() > 0.25 {
                            self.scroll_x_px = next_x;
                            cx.notify();
                        }
                    }
                }
                ScrollbarDrag::Minimap { grab_offset_y } => {
                    let canvas_h: f32 = m.canvas_bounds.size.height.into();
                    let rel_y: f32 = (ev.position.y - m.canvas_bounds.origin.y).into();
                    let (_, slider_h, content_h) = minimap_slider_geometry(
                        canvas_h,
                        m.total_lines,
                        m.visible_lines,
                        self.top_line,
                        self.scroll_sub_y_px,
                        m.line_h,
                        self.zoom_factor(),
                    );
                    let usable = (content_h - slider_h).max(1.0);
                    let progress = ((rel_y - grab_offset_y) / usable).clamp(0.0, 1.0);
                    let line_h = m.line_h.max(1.0);
                    let max_scroll_y = (m.total_lines.saturating_sub(1) as f32) * line_h;
                    let old_y = self.scroll_y_px(line_h);
                    self.set_scroll_y_px(progress * max_scroll_y, m.total_lines, line_h);
                    if (self.scroll_y_px(line_h) - old_y).abs() > 0.1 {
                        cx.notify();
                    }
                }
            }
            return;
        }

        // Edge auto-scroll during drag
        if (self.dragging_selection || self.dragging_gutter_line.is_some())
            && let Some(ref m) = maybe_metrics
        {
            let rel_y: f32 = (ev.position.y - m.canvas_bounds.origin.y).into();
            let canvas_h: f32 = m.canvas_bounds.size.height.into();
            let edge = m.line_h * 0.85;
            if rel_y < edge && self.top_line > 0 {
                let speed = if rel_y < 0.0 { 2 } else { 1 };
                self.set_top_line_aligned(self.top_line.saturating_sub(speed));
            } else if rel_y > canvas_h - edge && self.top_line + 1 < m.total_lines {
                let speed = if rel_y > canvas_h { 2 } else { 1 };
                self.set_top_line_aligned(
                    (self.top_line + speed).min(m.total_lines.saturating_sub(1)),
                );
            }
        }

        // 2. Gutter line drag
        if let Some(anchor_line) = self.dragging_gutter_line
            && let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
            && let Some(cur_line) = self.hit_test_line(ev.position, buf.len_lines().max(1))
        {
            let (lo, hi) = if cur_line < anchor_line {
                (cur_line, anchor_line)
            } else {
                (anchor_line, cur_line)
            };
            let s = buf.line_col_to_byte(lo, 0);
            let e = buf
                .line_byte_range_with_newline(hi)
                .map(|r| r.end)
                .unwrap_or(s);
            drop(buf);
            let next_rev = cur_line < anchor_line;
            if self.ime.selected_bytes != (s..e) || self.ime.selection_reversed != next_rev {
                self.ime.selected_bytes = s..e;
                self.ime.selection_reversed = next_rev;
                self.touch_caret();
                self.publish_cursor_status();
                cx.notify();
            }
            return;
        }

        // 3. Text selection drag
        if !self.dragging_selection {
            return;
        }
        let Some(anchor) = self.drag_anchor_byte else {
            self.dragging_selection = false;
            return;
        };
        let Some(target_byte) = self.hit_test_byte_offset(ev.position, window) else {
            return;
        };
        let prev_sel = self.ime.selected_bytes.clone();
        let prev_rev = self.ime.selection_reversed;
        match self.drag_mode {
            DragSelectionMode::Char => self.set_selection_from_anchor(anchor, target_byte),
            DragSelectionMode::Word => {
                if let Some(anchor_span) = self.drag_anchor_span.clone()
                    && let Some(doc_id) = self.active_doc_id()
                    && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
                    && let Ok(buf) = buf_lock.read()
                {
                    let (merged, rev) =
                        merge_drag_span(anchor_span, word_range_at(&buf, target_byte));
                    self.ime.selected_bytes = merged;
                    self.ime.selection_reversed = rev;
                }
            }
            DragSelectionMode::Line => {
                if let Some(anchor_span) = self.drag_anchor_span.clone()
                    && let Some(doc_id) = self.active_doc_id()
                    && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
                    && let Ok(buf) = buf_lock.read()
                {
                    let (cur_line, _) = buf.byte_to_line_col(target_byte);
                    let cur_span = buf
                        .line_byte_range_with_newline(cur_line)
                        .unwrap_or(target_byte..target_byte);
                    let (merged, rev) = merge_drag_span(anchor_span, cur_span);
                    self.ime.selected_bytes = merged;
                    self.ime.selection_reversed = rev;
                }
            }
        }
        if self.ime.selected_bytes != prev_sel || self.ime.selection_reversed != prev_rev {
            self.touch_caret();
            self.publish_cursor_status();
            cx.notify();
        }
    }

    pub(super) fn handle_mouse_up(
        &mut self,
        _ev: &MouseUpEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let was_scrollbar = self.scrollbar_drag.take().is_some();
        self.dragging_selection = false;
        self.drag_anchor_byte = None;
        self.drag_mode = DragSelectionMode::Char;
        self.drag_anchor_span = None;
        self.dragging_gutter_line = None;
        if was_scrollbar {
            cx.notify();
        }
    }

    pub(super) fn handle_scroll_wheel(
        &mut self,
        ev: &ScrollWheelEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let Some(total_lines) = buf_lock.read().ok().map(|buf| buf.len_lines()) else {
            return;
        };
        let line_h = self.current_line_h_px();
        let px_delta = ev.delta.pixel_delta(px(line_h));
        let dy: f32 = px_delta.y.into();
        let dx: f32 = px_delta.x.into();
        let mut changed = false;

        let shift_horiz = ev.modifiers.shift && dx.abs() <= 0.1 && dy.abs() > 0.1;
        if !shift_horiz && dy.abs() > 0.01 {
            let old_y = self.scroll_y_px(line_h);
            self.set_scroll_y_px(old_y - dy, total_lines, line_h);
            if (self.scroll_y_px(line_h) - old_y).abs() > 0.01 {
                changed = true;
            }
        }

        if !self.ctx.cursor_status().word_wrap {
            let horiz_delta = if dx.abs() > 0.1 {
                dx
            } else if shift_horiz {
                dy
            } else {
                0.0
            };
            if horiz_delta.abs() > 0.1 {
                let next_x = (self.scroll_x_px - horiz_delta).clamp(0.0, MAX_HORIZONTAL_SCROLL_PX);
                if (next_x - self.scroll_x_px).abs() > 0.05 {
                    self.scroll_x_px = next_x;
                    changed = true;
                }
            }
        }
        if changed {
            cx.notify();
        }
    }
}
