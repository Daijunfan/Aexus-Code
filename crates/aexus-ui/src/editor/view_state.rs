//! EditorView state helpers: scroll math, cursor blink zero-idle lifecycle,
//! active document state switching, jump-to-line navigation, and status bar publishing.

use std::time::{Duration, Instant};

use aexus_contract::{CenterViewKind, DocumentId};
use gpui::{AsyncApp, Context, Window};

use super::helpers::{
    detect_doc_indentation, display_language_name, ensure_line_visible_scroll_y,
    smooth_scroll_y_to_line_and_sub,
};
use super::shape_cache::BASE_EDITOR_LINE_HEIGHT_PX;
use super::{EditorView, SavedDocViewState};

impl EditorView {
    pub(super) fn active_doc_id(&self) -> Option<DocumentId> {
        self.ctx.doc_store.active_document()
    }

    pub(super) fn zoom_factor(&self) -> f32 {
        self.ctx.zoom_level().clamp(0.5, 3.0)
    }

    pub(super) fn current_line_h_px(&self) -> f32 {
        self.metrics
            .lock()
            .ok()
            .map(|m| m.line_h)
            .filter(|&h| h >= 10.0)
            .unwrap_or_else(|| {
                (BASE_EDITOR_LINE_HEIGHT_PX * self.zoom_factor())
                    .round()
                    .max(12.0)
            })
    }

    pub(super) fn scroll_y_px(&self, line_h: f32) -> f32 {
        let lh = line_h.max(1.0);
        (self.top_line as f32) * lh + self.scroll_sub_y_px.clamp(0.0, lh - 0.001)
    }

    pub(super) fn set_scroll_y_px(&mut self, y_px: f32, total_lines: usize, line_h: f32) {
        let (top, sub) = smooth_scroll_y_to_line_and_sub(y_px, total_lines, line_h);
        self.top_line = top;
        self.scroll_sub_y_px = sub;
    }

    pub(super) fn set_top_line_aligned(&mut self, line: usize) {
        self.top_line = line;
        self.scroll_sub_y_px = 0.0;
    }

    pub(super) fn active_indent_config(&self) -> (usize, bool) {
        let status = self.ctx.cursor_status();
        (
            (status.indent_spaces as usize).clamp(1, 8),
            status.indent_use_tabs,
        )
    }

    pub(super) fn is_editor_center_active(&self) -> bool {
        self.ctx.active_center_view() == CenterViewKind::Editor
    }

    pub(super) fn stop_blink_timer(&mut self) {
        self.blink_task = None;
        self.blink_task_running = false;
        self.caret_blink_visible = true;
    }

    pub(super) fn touch_caret(&mut self) {
        self.caret_blink_visible = true;
        self.last_caret_activity = Instant::now();
    }

    pub(super) fn ensure_blink_timer(&mut self, window: &Window, cx: &mut Context<Self>) {
        let should_run = window.is_window_active()
            && self.is_editor_center_active()
            && self.focus_handle.is_focused(window)
            && !self.is_overlay_input_focused(window, cx)
            && self.active_doc_id().is_some();

        if !should_run {
            self.stop_blink_timer();
            return;
        }
        if self.blink_task_running {
            return;
        }
        self.blink_task_running = true;
        let task = cx.spawn(async move |this, cx: &mut AsyncApp| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(530))
                    .await;
                let keep_going = this
                    .update(cx, |view, cx| {
                        if !view.is_editor_center_active() || view.active_doc_id().is_none() {
                            view.stop_blink_timer();
                            return false;
                        }
                        if view.last_caret_activity.elapsed() >= Duration::from_millis(480) {
                            view.caret_blink_visible = !view.caret_blink_visible;
                            cx.notify();
                        }
                        true
                    })
                    .unwrap_or(false);
                if !keep_going {
                    break;
                }
            }
        });
        self.blink_task = Some(task);
    }

    pub(super) fn sync_active_doc_state(&mut self) {
        let current = self.active_doc_id();
        if self.last_doc_id == current {
            return;
        }
        // Finish document-local edit transactions before saving the old view state.
        // The active document may already be the new tab; these helpers use the
        // document IDs captured by the original transactions.
        self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        if let Some(prev_id) = self.last_doc_id.take() {
            self.doc_states.insert(
                prev_id,
                SavedDocViewState {
                    top_line: self.top_line,
                    scroll_sub_y_px: self.scroll_sub_y_px,
                    scroll_x_px: self.scroll_x_px,
                    selected_bytes: self.ime.selected_bytes.clone(),
                    selection_reversed: self.ime.selection_reversed,
                    extra_selections: self.extra_selections.clone(),
                    has_aborted_ime_redo: self.has_aborted_ime_redo,
                },
            );
        }
        self.has_aborted_ime_redo = false;
        self.dragging_selection = false;
        self.drag_anchor_byte = None;
        self.drag_mode = Default::default();
        self.drag_anchor_span = None;
        self.dragging_gutter_line = None;
        self.scrollbar_drag = None;
        self.hover_v_scrollbar = false;
        self.hover_h_scrollbar = false;
        self.hover_minimap = false;
        // The Go to Line preview origin belongs to the previous document.
        self.goto_open = false;
        self.goto_origin = None;
        self.extra_goal_cols_px.clear();
        self.multicursor_history.clear();
        self.cursor_undo_stack.clear();
        self.cursor_redo_stack.clear();
        self.goal_col_px = None;
        self.hovered_link = None;
        self.context_menu = None;
        self.cached_bracket_pair = None;
        self.git_gutter_key = None;

        if let Some(ref next_id) = current {
            if let Some(saved) = self.doc_states.get(next_id).cloned() {
                self.top_line = saved.top_line;
                self.scroll_sub_y_px = saved.scroll_sub_y_px;
                self.scroll_x_px = saved.scroll_x_px;
                self.ime.selected_bytes = saved.selected_bytes;
                self.ime.selection_reversed = saved.selection_reversed;
                self.extra_selections = saved.extra_selections;
                self.has_aborted_ime_redo = saved.has_aborted_ime_redo;
            } else {
                self.top_line = 0;
                self.scroll_sub_y_px = 0.0;
                self.scroll_x_px = 0.0;
                self.ime.set_caret(0);
                self.extra_selections.clear();
            }
            if let Some(buf_lock) = self.ctx.doc_store.get(next_id)
                && let Ok(buf) = buf_lock.read()
            {
                self.ime.clamp_to_buffer(&buf);
                let detected = detect_doc_indentation(&buf);
                self.doc_indents.insert(next_id.clone(), detected);
                if let Ok(mut ui) = self.ctx.ui_state.write() {
                    ui.cursor_status.indent_spaces = detected.0;
                    ui.cursor_status.indent_use_tabs = detected.1;
                }
            }
        } else {
            self.top_line = 0;
            self.scroll_sub_y_px = 0.0;
            self.scroll_x_px = 0.0;
            self.ime.set_caret(0);
            self.extra_selections.clear();
        }
        self.last_doc_id = current;
        if self.find_open {
            self.recompute_find_matches(false);
        }
    }

    pub(super) fn consume_jump_to_line_request(&mut self) {
        let Some((req_doc, line_1based)) = self.ctx.take_jump_to_line_request() else {
            return;
        };
        if self.active_doc_id().as_ref() != Some(&req_doc) {
            let _ = self.ctx.doc_store.set_active(&req_doc);
            self.sync_active_doc_state();
        }
        let (pending_col, pending_sel_len) = {
            if let Ok(mut ui) = self.ctx.ui_state.write() {
                (
                    ui.cursor_status.pending_jump_col.take(),
                    ui.cursor_status.pending_select_len.take(),
                )
            } else {
                (None, None)
            }
        };
        self.jump_to_line_col_1based_with_select(
            line_1based,
            pending_col.unwrap_or(1),
            pending_sel_len,
        );
    }

    pub(super) fn jump_to_line_col_1based(&mut self, line_1based: usize, col_1based: usize) {
        self.jump_to_line_col_1based_with_select(line_1based, col_1based, None);
    }

    fn jump_to_line_col_1based_with_select(
        &mut self,
        line_1based: usize,
        col_1based: usize,
        select_len_chars: Option<usize>,
    ) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let (target_line_0, total, sel_range) = {
            let Ok(buf) = buf_lock.read() else {
                return;
            };
            let total = buf.len_lines().max(1);
            let ln0 = line_1based.saturating_sub(1).min(total.saturating_sub(1));
            let col0 = col_1based.saturating_sub(1);
            let lr = buf.line_byte_range(ln0).unwrap_or(0..0);
            let line_txt = buf.line_text(ln0).unwrap_or_default();
            let byte_rel = line_txt
                .char_indices()
                .nth(col0)
                .map(|(idx, _)| idx)
                .unwrap_or(line_txt.len());
            let start_b = (lr.start + byte_rel).min(buf.len_bytes());
            let range = if let Some(sel_chars) = select_len_chars.filter(|&n| n > 0) {
                let end_rel = line_txt
                    .char_indices()
                    .nth(col0 + sel_chars)
                    .map(|(idx, _)| idx)
                    .unwrap_or(line_txt.len());
                start_b..(lr.start + end_rel).min(buf.len_bytes())
            } else {
                start_b..start_b
            };
            (ln0, total, range)
        };
        self.extra_selections.clear();
        self.extra_goal_cols_px.clear();
        self.ime.selected_bytes = sel_range;
        self.ime.selection_reversed = false;
        self.goal_col_px = None;
        self.center_line_in_viewport(target_line_0, total);
        self.publish_cursor_status();
    }

    pub(super) fn visible_line_capacity(&self) -> usize {
        self.metrics
            .lock()
            .ok()
            .map(|m| m.visible_lines)
            .unwrap_or(24)
            .max(12)
    }

    pub(super) fn center_line_in_viewport(&mut self, line_0based: usize, total_lines: usize) {
        let vis = self.visible_line_capacity();
        let top = line_0based
            .saturating_sub(vis / 3)
            .min(total_lines.saturating_sub(1));
        self.set_top_line_aligned(top);
    }

    pub(super) fn ensure_caret_visible(&mut self) {
        self.ensure_byte_visible(self.ime.caret_byte());
    }

    pub(super) fn ensure_byte_visible(&mut self, byte_offset: usize) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let (ln, total) = {
            let Ok(buf) = buf_lock.read() else {
                return;
            };
            let (ln, _) = buf.byte_to_line_col(byte_offset.min(buf.len_bytes()));
            (ln, buf.len_lines().max(1))
        };
        let line_h = self.current_line_h_px();
        let viewport_h = self
            .metrics
            .lock()
            .ok()
            .map(|m| f32::from(m.canvas_bounds.size.height))
            .filter(|&h| h > line_h)
            .unwrap_or_else(|| (self.visible_line_capacity() as f32) * line_h);
        let cur_y = self.scroll_y_px(line_h);
        let next_y = ensure_line_visible_scroll_y(cur_y, ln, total, viewport_h, line_h);
        if (next_y - cur_y).abs() > 0.5 {
            self.set_scroll_y_px(next_y, total, line_h);
        }
    }

    pub(super) fn auto_pin_if_preview(&self, doc_id: &DocumentId) {
        if self.ctx.doc_store.is_preview(doc_id) {
            self.ctx.pin_tab(doc_id);
        }
    }

    pub(super) fn publish_cursor_status(&mut self) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let Ok(buf) = buf_lock.read() else {
            return;
        };
        let cb = self.ime.caret_byte().min(buf.len_bytes());
        let (ln0, col0) = buf.byte_to_line_col(cb);
        let mut sel_chars = if self.ime.selected_bytes.is_empty() {
            0
        } else {
            let s = buf.clamp_char_boundary(self.ime.selected_bytes.start);
            let e = buf.clamp_char_boundary(self.ime.selected_bytes.end).max(s);
            buf.slice_bytes(s..e).chars().count()
        };
        for extra in &self.extra_selections {
            if !extra.range.is_empty() {
                let s = buf.clamp_char_boundary(extra.range.start);
                let e = buf.clamp_char_boundary(extra.range.end).max(s);
                sel_chars += buf.slice_bytes(s..e).chars().count();
            }
        }
        let sel_count = 1 + self.extra_selections.len();
        let lang = display_language_name(buf.language_id(), &buf.resource().path);
        let eol = "LF".to_owned();
        let key = (
            doc_id,
            ln0 + 1,
            col0 + 1,
            sel_chars,
            sel_count,
            lang.clone(),
        );
        if self.last_published_status.as_ref() != Some(&key) {
            self.last_published_status = Some(key);
            self.ctx.update_cursor_status_with_selection(
                ln0 + 1,
                col0 + 1,
                sel_chars,
                sel_count,
                lang,
                "UTF-8",
                eol,
            );
        }
    }

    pub(super) fn bind_window_subscriptions_once(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.window_subscriptions_bound {
            return;
        }
        self.window_subscriptions_bound = true;
        let sub_act = cx.observe_window_activation(window, |view, window, cx| {
            if window.is_window_active() && view.focus_handle.is_focused(window) {
                view.ensure_blink_timer(window, cx);
            } else {
                view.stop_blink_timer();
            }
            cx.notify();
        });
        let sub_blur = cx.on_blur(&self.focus_handle, window, |view, _window, cx| {
            view.stop_blink_timer();
            let rolled_back = view.rollback_code_ime_preedit();
            view.seal_mc_typing_group();
            view.dragging_selection = false;
            view.drag_anchor_byte = None;
            view.drag_mode = Default::default();
            view.drag_anchor_span = None;
            view.dragging_gutter_line = None;
            view.scrollbar_drag = None;
            if rolled_back && view.last_doc_id == view.active_doc_id() {
                view.publish_cursor_status();
            }
            cx.notify();
        });
        self._window_subscriptions.push(sub_act);
        self._window_subscriptions.push(sub_blur);
    }
}
