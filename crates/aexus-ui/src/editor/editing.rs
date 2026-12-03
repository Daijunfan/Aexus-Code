//! Core text-editing engine: multi-cursor selection & movement, undo/redo capture,
//! and atomic multi-cursor buffer edits.

use std::ops::Range;

use aexus_contract::DocumentId;
use aexus_doc::TextBuffer;
use gpui::{Context, Window};

use crate::ime::{SecondarySelection, normalize_secondary_selections};
use crate::state::UiRefreshEvent;

use super::helpers::selected_line_span;
use super::{CursorUndoEntry, EditCapture, EditorView};

pub(super) const MAX_CURSOR_UNDO_HISTORY: usize = 256;
pub(super) const MAX_MULTICURSOR_HISTORY: usize = 64;

impl EditorView {
    pub(super) fn set_selection_from_anchor(&mut self, anchor: usize, head: usize) {
        if head < anchor {
            self.ime.selected_bytes = head..anchor;
            self.ime.selection_reversed = true;
        } else {
            self.ime.selected_bytes = anchor..head;
            self.ime.selection_reversed = false;
        }
    }

    pub(super) fn seal_mc_typing_group(&mut self) {
        if let Some((prev_doc, _, _, _)) = self.mc_typing_group.take()
            && let Some(buf_lock) = self.ctx.doc_store.get(&prev_doc)
            && let Ok(mut buf) = buf_lock.write()
        {
            buf.end_undo_group();
        }
    }

    pub(super) fn push_multicursor_history(&mut self) {
        let snap = (
            self.ime.selected_bytes.clone(),
            self.ime.selection_reversed,
            self.extra_selections.clone(),
        );
        if self.multicursor_history.last() != Some(&snap) {
            self.multicursor_history.push(snap);
            if self.multicursor_history.len() > MAX_MULTICURSOR_HISTORY {
                let overflow = self.multicursor_history.len() - MAX_MULTICURSOR_HISTORY;
                self.multicursor_history.drain(0..overflow);
            }
        }
    }

    pub(super) fn undo_last_multicursor_step(&mut self, cx: &mut Context<Self>) {
        let Some((prev_sel, prev_rev, prev_extras)) = self.multicursor_history.pop() else {
            return;
        };
        if let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            let s = buf.clamp_char_boundary(prev_sel.start);
            let e = buf.clamp_char_boundary(prev_sel.end).max(s);
            self.ime.selected_bytes = s..e;
            self.ime.selection_reversed = prev_rev && s < e;
            self.extra_selections = prev_extras
                .into_iter()
                .map(|sec| {
                    let rs = buf.clamp_char_boundary(sec.range.start);
                    let re = buf.clamp_char_boundary(sec.range.end).max(rs);
                    SecondarySelection {
                        range: rs..re,
                        reversed: sec.reversed && rs < re,
                    }
                })
                .collect();
            normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
        }
        self.goal_col_px = None;
        self.extra_goal_cols_px.clear();
        self.touch_caret();
        self.ensure_caret_visible();
        self.publish_cursor_status();
        cx.notify();
    }

    pub(super) fn merge_all_selections(&mut self) {
        if self.extra_selections.is_empty() {
            return;
        }
        let prev_extra_len = self.extra_selections.len();
        let overlaps = |a: &Range<usize>, b: &Range<usize>| -> bool {
            if a.is_empty() && b.is_empty() {
                a.start == b.start
            } else if a.is_empty() {
                a.start >= b.start && a.start < b.end
            } else if b.is_empty() {
                b.start >= a.start && b.start < a.end
            } else {
                a.start < b.end && b.start < a.end
            }
        };
        loop {
            let mut merged_into_primary = false;
            self.extra_selections.retain(|sec| {
                if overlaps(&sec.range, &self.ime.selected_bytes) {
                    let s = self.ime.selected_bytes.start.min(sec.range.start);
                    let e = self.ime.selected_bytes.end.max(sec.range.end);
                    if self.ime.selected_bytes != (s..e) {
                        self.ime.selected_bytes = s..e;
                        if s == e {
                            self.ime.selection_reversed = false;
                        }
                    }
                    merged_into_primary = true;
                    false
                } else {
                    true
                }
            });
            if !merged_into_primary {
                break;
            }
        }
        normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
        if self.extra_selections.len() != prev_extra_len {
            self.extra_goal_cols_px.clear();
        }
    }

    pub(super) fn move_caret(&mut self, target_byte: usize, extend_selection: bool) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        if let Some(doc_id) = self.active_doc_id() {
            self.ctx.doc_store.break_undo_coalescing(&doc_id);
        }
        if extend_selection {
            let anchor = self.ime.anchor_byte();
            self.set_selection_from_anchor(anchor, target_byte);
            for sec in &mut self.extra_selections {
                let sec_anchor = sec.anchor_byte();
                if target_byte < sec_anchor {
                    sec.range = target_byte..sec_anchor;
                    sec.reversed = true;
                } else {
                    sec.range = sec_anchor..target_byte;
                    sec.reversed = false;
                }
            }
        } else {
            self.ime.set_caret(target_byte);
            for sec in &mut self.extra_selections {
                sec.range = target_byte..target_byte;
                sec.reversed = false;
            }
        }
        self.merge_all_selections();
        self.touch_caret();
    }

    pub(super) fn move_all_cursors_horizontal<F>(&mut self, extend_selection: bool, mut step_fn: F)
    where
        F: FnMut(&TextBuffer, &Range<usize>, bool) -> usize,
    {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        self.ctx.doc_store.break_undo_coalescing(&doc_id);
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        if let Ok(buf) = buf_lock.read() {
            let p_next = step_fn(&buf, &self.ime.selected_bytes, self.ime.selection_reversed);
            if extend_selection {
                let anchor = self.ime.anchor_byte();
                self.set_selection_from_anchor(anchor, p_next);
            } else {
                self.ime.set_caret(p_next);
            }
            for sec in &mut self.extra_selections {
                let s_next = step_fn(&buf, &sec.range, sec.reversed);
                if extend_selection {
                    let anchor = sec.anchor_byte();
                    if s_next < anchor {
                        sec.range = s_next..anchor;
                        sec.reversed = true;
                    } else {
                        sec.range = anchor..s_next;
                        sec.reversed = false;
                    }
                } else {
                    sec.range = s_next..s_next;
                    sec.reversed = false;
                }
            }
        }
        self.goal_col_px = None;
        self.extra_goal_cols_px.clear();
        self.merge_all_selections();
        self.touch_caret();
    }

    pub(super) fn move_all_cursors_vertical(
        &mut self,
        line_delta: isize,
        extend_selection: bool,
        window: &Window,
    ) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        self.ctx.doc_store.break_undo_coalescing(&doc_id);
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        if let Ok(buf) = buf_lock.read() {
            let last_line = buf.len_lines().saturating_sub(1);
            let total_bytes = buf.len_bytes();

            let p_head = self.ime.caret_byte();
            let p_gx = match self.goal_col_px {
                Some(g) => g,
                None => {
                    let g = self.compute_caret_x_px(&buf, p_head, window);
                    self.goal_col_px = Some(g);
                    g
                }
            };
            let (p_line, _) = buf.byte_to_line_col(p_head);
            let p_next = if line_delta == -1 && p_line == 0 {
                0
            } else if line_delta == 1 && p_line >= last_line {
                total_bytes
            } else {
                let dst = (p_line as isize + line_delta).clamp(0, last_line as isize) as usize;
                self.byte_for_line_and_x_px(&buf, dst, p_gx, window)
            };

            let mut sec_updates = Vec::with_capacity(self.extra_selections.len());
            if self.extra_goal_cols_px.len() < self.extra_selections.len() {
                self.extra_goal_cols_px
                    .resize(self.extra_selections.len(), None);
            }
            for (idx, sec) in self.extra_selections.iter().enumerate() {
                let s_head = sec.caret_byte();
                let s_gx = match self.extra_goal_cols_px[idx] {
                    Some(g) => g,
                    None => {
                        let g = self.compute_caret_x_px(&buf, s_head, window);
                        self.extra_goal_cols_px[idx] = Some(g);
                        g
                    }
                };
                let (s_line, _) = buf.byte_to_line_col(s_head);
                let s_next = if line_delta == -1 && s_line == 0 {
                    0
                } else if line_delta == 1 && s_line >= last_line {
                    total_bytes
                } else {
                    let dst = (s_line as isize + line_delta).clamp(0, last_line as isize) as usize;
                    self.byte_for_line_and_x_px(&buf, dst, s_gx, window)
                };
                sec_updates.push(s_next);
            }
            drop(buf);

            if extend_selection {
                let anchor = self.ime.anchor_byte();
                self.set_selection_from_anchor(anchor, p_next);
            } else {
                self.ime.set_caret(p_next);
            }
            for (sec, s_next) in self.extra_selections.iter_mut().zip(sec_updates) {
                if extend_selection {
                    let anchor = sec.anchor_byte();
                    if s_next < anchor {
                        sec.range = s_next..anchor;
                        sec.reversed = true;
                    } else {
                        sec.range = anchor..s_next;
                        sec.reversed = false;
                    }
                } else {
                    sec.range = s_next..s_next;
                    sec.reversed = false;
                }
            }
        }
        self.merge_all_selections();
        self.touch_caret();
    }

    pub(super) fn capture_before_edit(
        &self,
        doc_id: &DocumentId,
        edited_lines: Vec<usize>,
    ) -> Option<EditCapture> {
        let buf_lock = self.ctx.doc_store.get(doc_id)?;
        let buf = buf_lock.read().ok()?;
        Some(EditCapture {
            doc_id: doc_id.clone(),
            rev_before: buf.revision().0,
            undo_len_before: buf.undo_len(),
            old_total_lines: buf.len_lines().max(1),
            edited_lines,
            primary_sel_before: self.ime.selected_bytes.clone(),
            primary_reversed_before: self.ime.selection_reversed,
            extras_before: self.extra_selections.clone(),
        })
    }

    pub(super) fn commit_edit_capture(&mut self, cap: Option<EditCapture>) {
        let Some(cap) = cap else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&cap.doc_id) else {
            return;
        };
        let Ok(buf) = buf_lock.read() else {
            return;
        };
        let rev_after = buf.revision().0;
        if rev_after == cap.rev_before {
            return;
        }
        let undo_len_after = buf.undo_len();
        let new_total_lines = buf.len_lines().max(1);
        drop(buf);

        if let Ok(mut cache) = self.shape_cache.lock() {
            cache.invalidate_edited_lines(
                &cap.doc_id,
                rev_after,
                cap.old_total_lines,
                new_total_lines,
                &cap.edited_lines,
            );
        }

        self.has_aborted_ime_redo = false;
        self.cursor_redo_stack.clear();

        if undo_len_after == cap.undo_len_before
            && let Some(last) = self.cursor_undo_stack.back_mut()
            && last.rev_after == cap.rev_before
        {
            last.rev_after = rev_after;
            last.primary_sel_after = self.ime.selected_bytes.clone();
            last.primary_reversed_after = self.ime.selection_reversed;
            last.extras_after = self.extra_selections.clone();
        } else {
            if self.cursor_undo_stack.len() >= MAX_CURSOR_UNDO_HISTORY {
                self.cursor_undo_stack.pop_front();
            }
            self.cursor_undo_stack.push_back(CursorUndoEntry {
                rev_before: cap.rev_before,
                rev_after,
                primary_sel_before: cap.primary_sel_before,
                primary_reversed_before: cap.primary_reversed_before,
                extras_before: cap.extras_before,
                primary_sel_after: self.ime.selected_bytes.clone(),
                primary_reversed_after: self.ime.selection_reversed,
                extras_after: self.extra_selections.clone(),
            });
        }
    }

    pub(super) fn apply_edit_bytes(
        &mut self,
        byte_range: Range<usize>,
        replacement: &str,
        cx: &mut Context<Self>,
    ) {
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let edited_lines = self
            .ctx
            .doc_store
            .get(&doc_id)
            .and_then(|lk| {
                lk.read().ok().map(|buf| {
                    let (sl, el) = selected_line_span(&buf, &byte_range);
                    (sl..=el).collect::<Vec<_>>()
                })
            })
            .unwrap_or_default();
        let cap = self.capture_before_edit(&doc_id, edited_lines);
        if self
            .ctx
            .doc_store
            .edit(&doc_id, byte_range.clone(), replacement)
            .is_ok()
        {
            self.auto_pin_if_preview(&doc_id);
            let new_caret = byte_range.start + replacement.len();
            self.extra_selections.clear();
            self.extra_goal_cols_px.clear();
            self.ime.set_caret(new_caret);
            self.ime.marked_bytes = None;
            self.goal_col_px = None;
            self.commit_edit_capture(cap);
            self.touch_caret();
            if self.find_open {
                self.recompute_find_matches(false);
            }
            self.ensure_caret_visible();
            self.publish_cursor_status();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    pub(super) fn apply_multicursor_ops<F>(&mut self, mut build_op: F, cx: &mut Context<Self>)
    where
        F: FnMut(usize, usize, Range<usize>, &TextBuffer) -> (Range<usize>, String, Range<usize>),
    {
        let _ = self.rollback_code_ime_preedit();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);

        #[derive(Clone)]
        struct PlannedOp {
            is_primary: bool,
            reversed: bool,
            replace_range: Range<usize>,
            replacement: String,
            post_sel_rel: Range<usize>,
        }

        let (planned, edited_lines): (Vec<PlannedOp>, Vec<usize>) = {
            let Ok(buf) = buf_lock.read() else {
                return;
            };
            let mut cursors: Vec<(bool, bool, Range<usize>)> =
                Vec::with_capacity(1 + self.extra_selections.len());
            cursors.push((
                true,
                self.ime.selection_reversed,
                self.ime.selected_bytes.clone(),
            ));
            for s in &self.extra_selections {
                cursors.push((false, s.reversed, s.range.clone()));
            }
            cursors.sort_by_key(|(_, _, r)| (r.start, r.end));

            let total = cursors.len();
            let mut ops = Vec::with_capacity(total);
            let mut lines_touched = Vec::with_capacity(total);
            for (idx, (is_primary, reversed, cur_range)) in cursors.into_iter().enumerate() {
                let (rep_range, replacement, post_sel_rel) = build_op(idx, total, cur_range, &buf);
                let s = buf.clamp_char_boundary(rep_range.start);
                let e = buf.clamp_char_boundary(rep_range.end).max(s);
                let (sl, el) = selected_line_span(&buf, &(s..e));
                for ln in sl..=el {
                    if !lines_touched.contains(&ln) {
                        lines_touched.push(ln);
                    }
                }
                ops.push(PlannedOp {
                    is_primary,
                    reversed,
                    replace_range: s..e,
                    replacement,
                    post_sel_rel,
                });
            }
            (ops, lines_touched)
        };

        if planned.is_empty() {
            return;
        }

        self.seal_mc_typing_group();
        if planned.len() == 1 {
            let cap = self.capture_before_edit(&doc_id, edited_lines);
            let op = &planned[0];
            let _ = self
                .ctx
                .doc_store
                .edit(&doc_id, op.replace_range.clone(), &op.replacement);

            let new_base = op.replace_range.start;
            let sel_start = new_base + op.post_sel_rel.start;
            let sel_end = new_base + op.post_sel_rel.end.max(op.post_sel_rel.start);
            self.ime.selected_bytes = sel_start..sel_end;
            self.ime.selection_reversed = op.reversed && sel_start < sel_end;
            self.extra_selections.clear();
            self.extra_goal_cols_px.clear();
            self.commit_edit_capture(cap);
        } else {
            let cap = self.capture_before_edit(&doc_id, edited_lines);
            let batch: Vec<(Range<usize>, &str)> = planned
                .iter()
                .rev()
                .map(|op| (op.replace_range.clone(), op.replacement.as_str()))
                .collect();
            let _ = self.ctx.doc_store.edit_batch(&doc_id, &batch);

            let mut delta: isize = 0;
            let mut new_extras = Vec::with_capacity(planned.len().saturating_sub(1));
            for op in planned {
                let new_base = (op.replace_range.start as isize + delta).max(0) as usize;
                let sel_start = new_base + op.post_sel_rel.start;
                let sel_end = new_base + op.post_sel_rel.end.max(op.post_sel_rel.start);
                if op.is_primary {
                    self.ime.selected_bytes = sel_start..sel_end;
                    self.ime.selection_reversed = op.reversed && sel_start < sel_end;
                } else {
                    new_extras.push(SecondarySelection {
                        range: sel_start..sel_end,
                        reversed: op.reversed && sel_start < sel_end,
                    });
                }
                delta += op.replacement.len() as isize - op.replace_range.len() as isize;
            }
            self.extra_selections = new_extras;
            self.extra_goal_cols_px.clear();
            normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
            self.commit_edit_capture(cap);
        }

        self.auto_pin_if_preview(&doc_id);
        self.ime.marked_bytes = None;
        self.goal_col_px = None;
        self.touch_caret();
        if self.find_open {
            self.recompute_find_matches(false);
        }
        self.ensure_caret_visible();
        self.publish_cursor_status();
        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
        cx.notify();
    }
}
