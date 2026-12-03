//! Code insertion (auto-closing pairs & selection wrapping), Save / Save As,
//! undo/redo with cursor restoration, clipboard Cut/Copy/Paste, and Select All.

use std::ops::Range;
use std::path::PathBuf;

use aexus_contract::ResourceId;
use gpui::{AsyncApp, ClipboardItem, Context};

use crate::ime::{SecondarySelection, normalize_secondary_selections};
use crate::state::UiRefreshEvent;

use super::editing::MAX_CURSOR_UNDO_HISTORY;
use super::helpers::{
    char_at_byte, char_before_byte, is_closing_pair_char, is_symmetric_quote,
    matching_closing_pair, should_auto_close_at,
};
use super::{EditCapture, EditorView};

impl EditorView {
    pub(super) fn insert_code_text(
        &mut self,
        range_utf16: Option<Range<usize>>,
        text: &str,
        cx: &mut Context<Self>,
    ) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        // Active CJK IME preedit commit into single atomic UndoGroup.
        if self.ime_preedit.is_some() || self.ime.marked_bytes.is_some() {
            let session = self.ime_preedit.take();
            let Some((replace_bytes, edited_lines)) = buf_lock.read().ok().map(|buf| {
                self.ime.clamp_to_buffer(&buf);
                let rb = self.ime.resolve_replace_byte_range(&buf, range_utf16);
                let mut lines = vec![buf.byte_to_line_col(rb.start).0];
                for sec in &self.extra_selections {
                    let ln = buf.byte_to_line_col(sec.range.start).0;
                    if !lines.contains(&ln) {
                        lines.push(ln);
                    }
                }
                (rb, lines)
            }) else {
                return;
            };

            let cap = if let Some(ref s) = session {
                Some(EditCapture {
                    doc_id: s.doc_id.clone(),
                    rev_before: s.rev_before,
                    undo_len_before: s.undo_len_before,
                    old_total_lines: s.old_total_lines,
                    edited_lines,
                    primary_sel_before: s.primary_sel_before.clone(),
                    primary_reversed_before: s.primary_reversed_before,
                    extras_before: s.extras_before.clone(),
                })
            } else {
                self.capture_before_edit(&doc_id, edited_lines)
            };

            if self.extra_selections.is_empty() {
                let _ = self
                    .ctx
                    .doc_store
                    .edit_atomic(&doc_id, replace_bytes.clone(), text);
                if session.is_some() {
                    let _ = self.ctx.doc_store.end_undo_group(&doc_id);
                }
                self.ime.set_caret(replace_bytes.start + text.len());
            } else {
                if session.is_none() {
                    let _ = self.ctx.doc_store.begin_undo_group(&doc_id);
                }
                let mut ops: Vec<(bool, Range<usize>)> =
                    Vec::with_capacity(1 + self.extra_selections.len());
                ops.push((true, replace_bytes));
                for sec in &self.extra_selections {
                    ops.push((false, sec.range.clone()));
                }
                ops.sort_by_key(|(_, r)| (r.start, r.end));
                for (_, r) in ops.iter().rev() {
                    let _ = self.ctx.doc_store.edit_atomic(&doc_id, r.clone(), text);
                }
                let _ = self.ctx.doc_store.end_undo_group(&doc_id);

                let mut delta: isize = 0;
                let mut new_extras = Vec::with_capacity(ops.len().saturating_sub(1));
                for (is_p, r) in ops {
                    let nb = (r.start as isize + delta).max(0) as usize + text.len();
                    if is_p {
                        self.ime.set_caret(nb);
                    } else {
                        new_extras.push(SecondarySelection {
                            range: nb..nb,
                            reversed: false,
                        });
                    }
                    delta += text.len() as isize - r.len() as isize;
                }
                self.extra_selections = new_extras;
                normalize_secondary_selections(
                    &self.ime.selected_bytes,
                    &mut self.extra_selections,
                );
            }

            self.ime.marked_bytes = None;
            self.goal_col_px = None;
            self.extra_goal_cols_px.clear();
            self.auto_pin_if_preview(&doc_id);
            self.commit_edit_capture(cap);
            self.touch_caret();
            if self.find_open {
                self.recompute_find_matches(false);
            }
            self.ensure_caret_visible();
            self.publish_cursor_status();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
            return;
        }

        if range_utf16.is_some() {
            let Some(replace_bytes) = buf_lock.read().ok().map(|buf| {
                self.ime.clamp_to_buffer(&buf);
                self.ime.resolve_replace_byte_range(&buf, range_utf16)
            }) else {
                return;
            };
            self.apply_edit_bytes(replace_bytes, text, cx);
            return;
        }

        self.last_copied_full_line = None;
        let single_char = {
            let mut chars = text.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => Some(c),
                _ => None,
            }
        };

        // Closing-pair overtype when all cursors sit immediately before `ch`.
        if let Some(ch) = single_char
            && is_closing_pair_char(ch)
            && let Ok(buf) = buf_lock.read()
        {
            let primary_ok = self.ime.selected_bytes.is_empty()
                && char_at_byte(&buf, self.ime.caret_byte()) == Some(ch)
                && (!is_symmetric_quote(ch)
                    || char_before_byte(&buf, self.ime.caret_byte()) != Some('\\'));
            let extras_ok = self.extra_selections.iter().all(|s| {
                s.range.is_empty()
                    && char_at_byte(&buf, s.caret_byte()) == Some(ch)
                    && (!is_symmetric_quote(ch)
                        || char_before_byte(&buf, s.caret_byte()) != Some('\\'))
            });
            drop(buf);
            if primary_ok && extras_ok {
                let step = ch.len_utf8();
                self.ime.set_caret(self.ime.caret_byte() + step);
                for sec in &mut self.extra_selections {
                    let next = sec.caret_byte() + step;
                    sec.range = next..next;
                }
                self.goal_col_px = None;
                self.extra_goal_cols_px.clear();
                self.touch_caret();
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
                return;
            }
        }

        // Opening-pair auto-close or selection wrapping.
        if let Some(open_ch) = single_char
            && let Some(close_ch) = matching_closing_pair(open_ch)
        {
            self.apply_multicursor_ops(
                move |_idx, _total, cur_range, buf| {
                    if !cur_range.is_empty() {
                        let inner = buf.slice_bytes(cur_range.clone());
                        let mut wrapped = String::with_capacity(
                            open_ch.len_utf8() + inner.len() + close_ch.len_utf8(),
                        );
                        wrapped.push(open_ch);
                        wrapped.push_str(&inner);
                        wrapped.push(close_ch);
                        let sel_s = open_ch.len_utf8();
                        (cur_range, wrapped, sel_s..(sel_s + inner.len()))
                    } else if should_auto_close_at(buf, cur_range.start, open_ch) {
                        let mut pair =
                            String::with_capacity(open_ch.len_utf8() + close_ch.len_utf8());
                        pair.push(open_ch);
                        pair.push(close_ch);
                        let mid = open_ch.len_utf8();
                        (cur_range, pair, mid..mid)
                    } else {
                        let s = open_ch.to_string();
                        let len = s.len();
                        (cur_range, s, len..len)
                    }
                },
                cx,
            );
            return;
        }

        let owned = text.to_owned();
        self.apply_multicursor_ops(
            move |_idx, _total, cur_range, _buf| {
                let len = owned.len();
                (cur_range, owned.clone(), len..len)
            },
            cx,
        );
    }

    pub(super) fn save_as_active(&mut self, cx: &mut Context<Self>) {
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let initial_dir = self
            .ctx
            .doc_store
            .get(&doc_id)
            .and_then(|lk| {
                lk.read().ok().and_then(|b| {
                    b.resource()
                        .is_local()
                        .then(|| PathBuf::from(&b.resource().path))
                        .and_then(|p| p.parent().map(ToOwned::to_owned))
                })
            })
            .or_else(|| {
                self.ctx
                    .current_workspace()
                    .filter(|w| w.root.is_local())
                    .map(|w| PathBuf::from(w.root.path))
            })
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."));
        let suggested = self
            .ctx
            .doc_store
            .tabs_snapshot()
            .iter()
            .find(|t| t.document_id == doc_id)
            .map(|t| t.title.clone())
            .unwrap_or_else(|| "Untitled.txt".to_owned());
        let rx = cx.prompt_for_new_path(&initial_dir, Some(&suggested));
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            if let Ok(Ok(Some(chosen_path))) = rx.await {
                let _ = this.update(cx, |view, cx| {
                    if view
                        .ctx
                        .doc_store
                        .save_as_local(&doc_id, &chosen_path)
                        .is_ok()
                    {
                        view.ctx.pin_tab(&doc_id);
                        if let Ok(mut layout) = view.ctx.layout.write() {
                            layout.active_memory_mut().active_tab_uri = Some(
                                ResourceId::local(chosen_path.to_string_lossy().into_owned())
                                    .to_uri(),
                            );
                        }
                        view.ctx.persist_layout();
                        view.git_save_epoch = view.git_save_epoch.wrapping_add(1);
                        view.publish_cursor_status();
                        view.ctx.notify_ui(UiRefreshEvent::WorkspaceChanged);
                        view.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                        view.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                        view.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                    }
                    cx.notify();
                });
            }
        })
        .detach();
    }

    pub(super) fn save_active(&mut self, cx: &mut Context<Self>) {
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        if self.ctx.doc_store.is_untitled(&doc_id) {
            self.save_as_active(cx);
            return;
        }
        self.ctx.save_document_async(doc_id, false);
        cx.notify();
    }

    pub(super) fn perform_undo(&mut self, cx: &mut Context<Self>) {
        if self.rollback_code_ime_preedit() {
            self.touch_caret();
            self.ensure_caret_visible();
            self.publish_cursor_status();
            cx.notify();
            return;
        }
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let (rev_before_undo, old_total_lines) = buf_lock
            .read()
            .ok()
            .map(|b| (b.revision().0, b.len_lines().max(1)))
            .unwrap_or((0, 1));

        if let Ok(Some(new_rev)) = self.ctx.doc_store.undo(&doc_id) {
            if self
                .cursor_undo_stack
                .back()
                .is_some_and(|e| e.rev_after == rev_before_undo)
                && let Some(mut entry) = self.cursor_undo_stack.pop_back()
            {
                self.ime.selected_bytes = entry.primary_sel_before.clone();
                self.ime.selection_reversed = entry.primary_reversed_before;
                self.extra_selections = entry.extras_before.clone();
                if let Some(prev) = self.cursor_undo_stack.back_mut() {
                    prev.rev_after = new_rev.0;
                }
                entry.rev_before = new_rev.0;
                self.cursor_redo_stack.push(entry);
            }
            if let Ok(buf) = buf_lock.read() {
                self.ime.clamp_to_buffer(&buf);
                for sec in &mut self.extra_selections {
                    let s = buf.clamp_char_boundary(sec.range.start);
                    let e = buf.clamp_char_boundary(sec.range.end).max(s);
                    sec.range = s..e;
                }
                let new_total = buf.len_lines().max(1);
                if let Ok(mut cache) = self.shape_cache.lock() {
                    cache.invalidate_edited_lines(
                        &doc_id,
                        new_rev.0,
                        old_total_lines,
                        new_total,
                        &[],
                    );
                }
            }
            normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
            self.goal_col_px = None;
            self.extra_goal_cols_px.clear();
            if self.find_open {
                self.recompute_find_matches(false);
            }
            self.touch_caret();
            self.ensure_caret_visible();
            self.publish_cursor_status();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    pub(super) fn perform_redo(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        if self.has_aborted_ime_redo && self.cursor_redo_stack.is_empty() {
            return;
        }
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let (rev_before_redo, old_total_lines) = buf_lock
            .read()
            .ok()
            .map(|b| (b.revision().0, b.len_lines().max(1)))
            .unwrap_or((0, 1));

        if let Ok(Some(new_rev)) = self.ctx.doc_store.redo(&doc_id) {
            if self
                .cursor_redo_stack
                .last()
                .is_some_and(|e| e.rev_before == rev_before_redo)
                && let Some(mut entry) = self.cursor_redo_stack.pop()
            {
                self.ime.selected_bytes = entry.primary_sel_after.clone();
                self.ime.selection_reversed = entry.primary_reversed_after;
                self.extra_selections = entry.extras_after.clone();
                if let Some(next_redo) = self.cursor_redo_stack.last_mut() {
                    next_redo.rev_before = new_rev.0;
                }
                entry.rev_after = new_rev.0;
                if self.cursor_undo_stack.len() >= MAX_CURSOR_UNDO_HISTORY {
                    self.cursor_undo_stack.pop_front();
                }
                self.cursor_undo_stack.push_back(entry);
            }
            if let Ok(buf) = buf_lock.read() {
                self.ime.clamp_to_buffer(&buf);
                for sec in &mut self.extra_selections {
                    let s = buf.clamp_char_boundary(sec.range.start);
                    let e = buf.clamp_char_boundary(sec.range.end).max(s);
                    sec.range = s..e;
                }
                let new_total = buf.len_lines().max(1);
                if let Ok(mut cache) = self.shape_cache.lock() {
                    cache.invalidate_edited_lines(
                        &doc_id,
                        new_rev.0,
                        old_total_lines,
                        new_total,
                        &[],
                    );
                }
            }
            normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
            self.goal_col_px = None;
            self.extra_goal_cols_px.clear();
            if self.find_open {
                self.recompute_find_matches(false);
            }
            self.touch_caret();
            self.ensure_caret_visible();
            self.publish_cursor_status();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    pub(super) fn perform_copy(&mut self, cx: &mut Context<Self>) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let Ok(buf) = buf_lock.read() else {
            return;
        };

        if !self.extra_selections.is_empty() {
            let mut ranges = vec![self.ime.selected_bytes.clone()];
            for s in &self.extra_selections {
                ranges.push(s.range.clone());
            }
            ranges.sort_by_key(|r| r.start);
            if ranges.iter().all(|r| r.is_empty()) {
                let mut distinct_lines = std::collections::BTreeSet::new();
                for r in &ranges {
                    distinct_lines.insert(buf.byte_to_line_col(r.start).0);
                }
                let lines_text: Vec<String> = distinct_lines
                    .into_iter()
                    .filter_map(|ln| buf.line_text(ln))
                    .collect();
                if !lines_text.is_empty() {
                    let mut joined = lines_text.join("\n");
                    joined.push('\n');
                    self.last_copied_full_line = Some(joined.clone());
                    cx.write_to_clipboard(ClipboardItem::new_string(joined));
                }
            } else {
                let joined = ranges
                    .into_iter()
                    .filter(|r| !r.is_empty())
                    .map(|r| buf.slice_bytes(r))
                    .collect::<Vec<_>>()
                    .join("\n");
                if !joined.is_empty() {
                    self.last_copied_full_line = None;
                    cx.write_to_clipboard(ClipboardItem::new_string(joined));
                }
            }
            return;
        }

        if !self.ime.selected_bytes.is_empty() {
            let text = buf.slice_bytes(self.ime.selected_bytes.clone());
            self.last_copied_full_line = None;
            cx.write_to_clipboard(ClipboardItem::new_string(text));
        } else {
            let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
            if let Some(range) = buf.line_byte_range_with_newline(line)
                && !range.is_empty()
            {
                let mut text = buf.slice_bytes(range);
                if !text.ends_with('\n') {
                    text.push('\n');
                }
                self.last_copied_full_line = Some(text.clone());
                cx.write_to_clipboard(ClipboardItem::new_string(text));
            }
        }
    }

    pub(super) fn perform_cut(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        if !self.extra_selections.is_empty() {
            let all_empty = self.ime.selected_bytes.is_empty()
                && self.extra_selections.iter().all(|s| s.range.is_empty());
            self.perform_copy(cx);
            if all_empty {
                self.delete_lines(cx);
            } else {
                self.apply_multicursor_ops(|_, _, r, _| (r, String::new(), 0..0), cx);
            }
            return;
        }

        let cut_info = buf_lock.read().ok().and_then(|buf| {
            if !self.ime.selected_bytes.is_empty() {
                let r = self.ime.selected_bytes.clone();
                Some((r.clone(), buf.slice_bytes(r), false))
            } else {
                let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                let r = buf.line_byte_range_with_newline(line)?;
                if r.is_empty() {
                    return None;
                }
                let mut text = buf.slice_bytes(r.clone());
                if !text.ends_with('\n') {
                    text.push('\n');
                }
                Some((r, text, true))
            }
        });

        if let Some((range, text, full_line)) = cut_info {
            self.last_copied_full_line = full_line.then(|| text.clone());
            cx.write_to_clipboard(ClipboardItem::new_string(text));
            self.apply_edit_bytes(range, "", cx);
        }
    }

    pub(super) fn perform_paste(&mut self, cx: &mut Context<Self>) {
        let Some(pasted) = cx.read_from_clipboard().and_then(|item| item.text()) else {
            return;
        };
        let _ = self.rollback_code_ime_preedit();

        if self.extra_selections.is_empty()
            && self.ime.selected_bytes.is_empty()
            && self.last_copied_full_line.as_deref() == Some(pasted.as_str())
            && let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
        {
            let caret = self.ime.caret_byte();
            if let Some((line_no, line_start, col)) = buf_lock.read().ok().map(|buf| {
                let (line, col) = buf.byte_to_line_col(caret);
                (line, buf.line_col_to_byte(line, 0), col)
            }) {
                self.seal_mc_typing_group();
                let cap = self.capture_before_edit(&doc_id, vec![line_no]);
                if self
                    .ctx
                    .doc_store
                    .edit(&doc_id, line_start..line_start, &pasted)
                    .is_ok()
                {
                    self.auto_pin_if_preview(&doc_id);
                    if let Ok(buf) = buf_lock.read() {
                        let (new_line, _) = buf.byte_to_line_col(line_start + pasted.len());
                        self.ime.set_caret(buf.line_col_to_byte(new_line, col));
                    }
                    self.commit_edit_capture(cap);
                    if self.find_open {
                        self.recompute_find_matches(false);
                    }
                    self.touch_caret();
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                    cx.notify();
                }
                return;
            }
        }

        if !self.extra_selections.is_empty() {
            let lines: Vec<&str> = pasted.split('\n').collect();
            let total_cursors = 1 + self.extra_selections.len();
            if lines.len() == total_cursors {
                let owned_lines: Vec<String> = lines.into_iter().map(ToOwned::to_owned).collect();
                self.apply_multicursor_ops(
                    move |idx, _total, cur_range, _buf| {
                        let s = owned_lines[idx].clone();
                        let len = s.len();
                        (cur_range, s, len..len)
                    },
                    cx,
                );
            } else {
                self.apply_multicursor_ops(
                    move |_idx, _total, cur_range, _buf| {
                        let len = pasted.len();
                        (cur_range, pasted.clone(), len..len)
                    },
                    cx,
                );
            }
            return;
        }

        let range = self.ime.selected_bytes.clone();
        self.apply_edit_bytes(range, &pasted, cx);
    }

    pub(super) fn perform_select_all(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        if let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            self.extra_selections.clear();
            self.extra_goal_cols_px.clear();
            self.ime.selected_bytes = 0..buf.len_bytes();
            self.ime.selection_reversed = false;
            drop(buf);
            self.touch_caret();
            self.publish_cursor_status();
            cx.notify();
        }
    }
}
