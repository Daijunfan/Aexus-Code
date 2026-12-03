//! Real macOS / cross-platform CJK Pinyin IME (`EntityInputHandler`) for the code canvas.
//!
//! Overlay inputs (`Find`, `Replace`, `Go to Line`) are owned by dedicated `NativeTextInput`
//! entities with their own full `EntityInputHandler`, so this module focuses purely on exact
//! UTF-16 <-> UTF-8 Rope coordinates, atomic preedit UndoGroups, multi-cursor preedit shift,
//! `Esc` / focus-loss rollback, and candidate-window pixel bounds.

use std::ops::Range;

use aexus_contract::DocumentId;
use gpui::{
    Bounds, Context, EntityInputHandler, Pixels, Point, UTF16Selection, Window, point, px, size,
};

use crate::ime::{
    EditorImeState, SecondarySelection, VisualTabMap, normalize_secondary_selections,
    relative_utf16_to_byte,
};
use crate::state::UiRefreshEvent;
use crate::theme::hsla_color;
use crate::ui_utils::clamp_char_boundary;

use super::EditorView;
use super::shape_cache::{
    BASE_EDITOR_FONT_SIZE_PX, BASE_EDITOR_LINE_HEIGHT_PX, BASE_TEXT_LEFT_PAD_PX,
    compute_gutter_width_px, shape_plain_line,
};

#[derive(Clone, Debug)]
pub(super) struct ImePreeditSession {
    pub(super) doc_id: DocumentId,
    pub(super) rev_before: u64,
    pub(super) undo_len_before: usize,
    pub(super) old_total_lines: usize,
    pub(super) edited_line: usize,
    pub(super) original_replaced_text: String,
    pub(super) primary_sel_before: Range<usize>,
    pub(super) primary_reversed_before: bool,
    pub(super) extras_before: Vec<SecondarySelection>,
}

impl EditorView {
    /// Rolls back an uncommitted CJK IME preedit composition on the code buffer
    /// (on `ESC`, `unmark_text`, mouse click, focus loss, or tab switch), restoring the exact
    /// pre-composition buffer text and primary/secondary selections.
    pub(super) fn rollback_code_ime_preedit(&mut self) -> bool {
        if let Some(session) = self.ime_preedit.take() {
            self.ime.marked_bytes = None;
            let _ = self.ctx.doc_store.end_undo_group(&session.doc_id);
            let changed = self
                .ctx
                .doc_store
                .get(&session.doc_id)
                .and_then(|lk| lk.read().ok().map(|b| b.revision().0 != session.rev_before))
                .unwrap_or(false);
            if changed {
                let _ = self.ctx.doc_store.undo(&session.doc_id);
                self.has_aborted_ime_redo = true;
                self.cursor_redo_stack.clear();
            }
            if self.last_doc_id.as_ref() == Some(&session.doc_id)
                || self.active_doc_id().as_ref() == Some(&session.doc_id)
            {
                self.ime.selected_bytes = session.primary_sel_before;
                self.ime.selection_reversed = session.primary_reversed_before;
                self.extra_selections = session.extras_before;
                if let Some(buf_lock) = self.ctx.doc_store.get(&session.doc_id)
                    && let Ok(buf) = buf_lock.read()
                {
                    self.ime.clamp_to_buffer(&buf);
                    let new_rev = buf.revision().0;
                    let new_total = buf.len_lines().max(1);
                    if let Ok(mut cache) = self.shape_cache.lock() {
                        cache.invalidate_edited_lines(
                            &session.doc_id,
                            new_rev,
                            session.old_total_lines,
                            new_total,
                            &[session.edited_line],
                        );
                    }
                }
                normalize_secondary_selections(
                    &self.ime.selected_bytes,
                    &mut self.extra_selections,
                );
            }
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            return true;
        }
        self.ime.marked_bytes.take().is_some()
    }

    pub(super) fn adjust_byte_for_rolled_back_preedit(
        raw_byte: usize,
        marked: Option<&Range<usize>>,
        orig_len: usize,
    ) -> usize {
        if let Some(m) = marked {
            if raw_byte <= m.start {
                raw_byte
            } else if raw_byte <= m.end {
                m.start + orig_len
            } else {
                raw_byte.saturating_sub(m.len()) + orig_len
            }
        } else {
            raw_byte
        }
    }
}

impl EntityInputHandler for EditorView {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        adjusted_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.doc_store.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        let byte_range = EditorImeState::utf16_range_to_bytes(&buf, range_utf16);
        *adjusted_range = Some(EditorImeState::bytes_to_utf16_range(
            &buf,
            byte_range.clone(),
        ));
        Some(buf.slice_bytes(byte_range))
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.doc_store.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        self.ime.clamp_to_buffer(&buf);
        let range = EditorImeState::bytes_to_utf16_range(&buf, self.ime.selected_bytes.clone());
        Some(UTF16Selection {
            range,
            reversed: self.ime.selection_reversed,
        })
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        let marked = self.ime.marked_bytes.as_ref()?;
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.doc_store.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        let s = buf.clamp_char_boundary(marked.start);
        let e = buf.clamp_char_boundary(marked.end).max(s);
        (s < e).then(|| EditorImeState::bytes_to_utf16_range(&buf, s..e))
    }

    fn unmark_text(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        if self.rollback_code_ime_preedit() {
            self.touch_caret();
            self.publish_cursor_status();
        }
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        text: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.insert_code_text(range_utf16, text, cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        if new_text.is_empty() {
            let _ = self.rollback_code_ime_preedit();
            self.touch_caret();
            self.ensure_caret_visible();
            self.publish_cursor_status();
            cx.notify();
            return;
        }

        let entering_preedit = self.ime.marked_bytes.is_none() && self.ime_preedit.is_none();
        let Some((
            replace_bytes,
            orig_text,
            rev_before,
            undo_len_before,
            old_total_lines,
            edited_line,
        )) = buf_lock.read().ok().map(|buf| {
            self.ime.clamp_to_buffer(&buf);
            let rb = self.ime.resolve_replace_byte_range(&buf, range_utf16);
            let orig = if entering_preedit {
                buf.slice_bytes(rb.clone())
            } else {
                String::new()
            };
            let (ln, _) = buf.byte_to_line_col(rb.start);
            (
                rb,
                orig,
                buf.revision().0,
                buf.undo_len(),
                buf.len_lines().max(1),
                ln,
            )
        })
        else {
            return;
        };

        if entering_preedit {
            let _ = self.ctx.doc_store.begin_undo_group(&doc_id);
            self.ime_preedit = Some(ImePreeditSession {
                doc_id: doc_id.clone(),
                rev_before,
                undo_len_before,
                old_total_lines,
                edited_line,
                original_replaced_text: orig_text,
                primary_sel_before: self.ime.selected_bytes.clone(),
                primary_reversed_before: self.ime.selection_reversed,
                extras_before: self.extra_selections.clone(),
            });
        }

        let delta = new_text.len() as isize - replace_bytes.len() as isize;
        if let Ok(new_rev) =
            self.ctx
                .doc_store
                .edit_atomic(&doc_id, replace_bytes.clone(), new_text)
        {
            self.auto_pin_if_preview(&doc_id);
            self.cursor_redo_stack.clear();
            if delta != 0 {
                for sec in &mut self.extra_selections {
                    if sec.range.start >= replace_bytes.end {
                        let ns = (sec.range.start as isize + delta).max(0) as usize;
                        let ne = (sec.range.end as isize + delta).max(ns as isize) as usize;
                        sec.range = ns..ne;
                    }
                }
            }
            let marked_start = replace_bytes.start;
            let marked_end = marked_start + new_text.len();
            self.ime.marked_bytes = Some(marked_start..marked_end);
            if let Some(sel16) = new_selected_range_utf16 {
                let s = marked_start + relative_utf16_to_byte(new_text, sel16.start);
                let e = marked_start + relative_utf16_to_byte(new_text, sel16.end);
                self.ime.selected_bytes = s..e.max(s);
                self.ime.selection_reversed = false;
            } else {
                self.ime.set_caret(marked_end);
            }

            if let Ok(buf) = buf_lock.read() {
                let new_total_lines = buf.len_lines().max(1);
                if let Ok(mut cache) = self.shape_cache.lock() {
                    cache.invalidate_edited_lines(
                        &doc_id,
                        new_rev.0,
                        old_total_lines,
                        new_total_lines,
                        &[edited_line],
                    );
                }
            }

            self.touch_caret();
            self.ensure_caret_visible();
            self.publish_cursor_status();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        element_bounds: Bounds<Pixels>,
        window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let zoom = self.zoom_factor();
        let line_h = (BASE_EDITOR_LINE_HEIGHT_PX * zoom).round().max(12.0);
        let text_pad = (BASE_TEXT_LEFT_PAD_PX * zoom).round();
        let font_size = BASE_EDITOR_FONT_SIZE_PX * zoom;

        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.doc_store.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        let gutter_w = compute_gutter_width_px(buf.len_lines().max(1), zoom);
        let start_byte = buf.utf16_to_byte(range_utf16.start);
        let end_byte = buf.utf16_to_byte(range_utf16.end).max(start_byte);
        let (line, _) = buf.byte_to_line_col(start_byte);
        let vis_row = line.saturating_sub(self.top_line);
        let line_text = buf.line_text(line).unwrap_or_default();
        let line_byte_start = buf.line_byte_range(line).map(|r| r.start).unwrap_or(0);

        let raw_start = clamp_char_boundary(&line_text, start_byte.saturating_sub(line_byte_start));
        let raw_end = clamp_char_boundary(&line_text, end_byte.saturating_sub(line_byte_start));

        let (x_start, width) = if line_text.is_empty() {
            (px(0.0), px(8.0 * zoom))
        } else {
            let (vis_text, tab_map) = VisualTabMap::expand_line(&line_text);
            let vis_start = tab_map.raw_to_visual(raw_start);
            let vis_end = tab_map.raw_to_visual(raw_end.max(raw_start));
            let shaped = shape_plain_line(
                vis_text.as_ref(),
                font_size,
                window,
                hsla_color(self.ctx.theme().text_primary),
            );
            let xs = shaped.x_for_index(vis_start);
            let xe = shaped.x_for_index(vis_end);
            let w_f32: f32 = (xe - xs).into();
            (xs, px(w_f32.max(8.0 * zoom)))
        };

        let effective_scroll_x = if self.ctx.cursor_status().word_wrap {
            0.0
        } else {
            self.scroll_x_px
        };
        let raw_x: f32 = f32::from(element_bounds.origin.x) + gutter_w + text_pad
            - effective_scroll_x
            + f32::from(x_start);
        let left = f32::from(element_bounds.origin.x);
        let top = f32::from(element_bounds.origin.y);
        let right = f32::from(element_bounds.origin.x + element_bounds.size.width).max(left);
        let bottom = f32::from(element_bounds.origin.y + element_bounds.size.height).max(top);
        // Split panes can be narrower than the gutter or shorter than one line.
        // Keep the candidate anchor inside the measured pane with ordered bounds.
        let min_x = (left + gutter_w).min(right);
        let max_x = (right - 8.0).max(min_x);
        let clamped_x = raw_x.clamp(min_x, max_x);
        let raw_y = top + (vis_row as f32) * line_h - self.scroll_sub_y_px;
        let clamped_y = raw_y.clamp(top, (bottom - line_h).max(top));
        Some(Bounds::new(
            point(px(clamped_x), px(clamped_y)),
            size(width, px(line_h)),
        ))
    }

    fn character_index_for_point(
        &mut self,
        point_px: Point<Pixels>,
        window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.doc_store.get(&doc_id)?;
        let byte_off = self.hit_test_byte_offset(point_px, window)?;
        let buf = buf_lock.read().ok()?;
        Some(buf.byte_to_utf16(byte_off))
    }
}
