//! Line & occurrence editing commands: Toggle Comment (`⌘/`), Select Next/All Occurrence
//! (`⌘D`/`⇧⌘L`), Column Cursor (`⌥⌘↑/↓`), Select Line (`⌘L`), Move/Duplicate Lines.

use std::ops::Range;

use aexus_doc::FindOptions;
use gpui::{Context, Window};

use crate::ime::{SecondarySelection, normalize_secondary_selections};
use crate::state::UiRefreshEvent;

use super::EditorView;
use super::helpers::{
    LineByteTransform, collect_merged_line_blocks, comment_style_for_path,
    remap_selection_via_line_transforms, toggle_comment_lines_detailed, word_range_at,
};

impl EditorView {
    /// `Cmd+/` — Toggles line/block comments across all lines covered by primary + secondary cursors.
    pub(super) fn toggle_line_comment(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        let plan = {
            let Ok(buf) = buf_lock.read() else {
                return;
            };
            let style = comment_style_for_path(buf.language_id(), &buf.resource().path);
            let blocks =
                collect_merged_line_blocks(&buf, &self.ime.selected_bytes, &self.extra_selections);
            if blocks.is_empty() {
                return;
            }

            let mut block_edits: Vec<(Range<usize>, String)> = Vec::with_capacity(blocks.len());
            let mut line_transforms: Vec<LineByteTransform> = Vec::new();
            let mut edited_lines: Vec<usize> = Vec::new();
            let mut cum_delta: isize = 0;

            for (start_line, end_line) in blocks {
                let block_start = buf.line_col_to_byte(start_line, 0);
                let block_end = buf
                    .line_byte_range(end_line)
                    .map(|r| r.end)
                    .unwrap_or(block_start);

                let mut raw_lines = Vec::with_capacity(end_line - start_line + 1);
                let mut old_ranges = Vec::with_capacity(end_line - start_line + 1);
                for ln in start_line..=end_line {
                    let lr = buf.line_byte_range(ln).unwrap_or(block_start..block_start);
                    old_ranges.push((ln, lr));
                    raw_lines.push(buf.line_text(ln).unwrap_or_default());
                    edited_lines.push(ln);
                }

                let per_line = toggle_comment_lines_detailed(&raw_lines, style);
                let mut rebuilt_lines = Vec::with_capacity(per_line.len());
                for ((_ln, old_r), (new_text, head_delta)) in old_ranges.into_iter().zip(per_line) {
                    let new_start = (old_r.start as isize + cum_delta).max(0) as usize;
                    cum_delta += new_text.len() as isize - old_r.len() as isize;
                    line_transforms.push(LineByteTransform {
                        old_start: old_r.start,
                        old_end: old_r.end,
                        new_start,
                        new_text: new_text.clone(),
                        head_delta,
                    });
                    rebuilt_lines.push(new_text);
                }
                block_edits.push((block_start..block_end, rebuilt_lines.join("\n")));
            }
            Some((block_edits, line_transforms, edited_lines))
        };

        let Some((block_edits, line_transforms, edited_lines)) = plan else {
            return;
        };

        let cap = self.capture_before_edit(&doc_id, edited_lines);
        let ok = if block_edits.len() == 1 {
            self.ctx
                .doc_store
                .edit_atomic(&doc_id, block_edits[0].0.clone(), &block_edits[0].1)
                .is_ok()
        } else {
            let batch: Vec<(Range<usize>, &str)> = block_edits
                .iter()
                .rev()
                .map(|(r, s)| (r.clone(), s.as_str()))
                .collect();
            self.ctx.doc_store.edit_batch(&doc_id, &batch).is_ok()
        };

        if ok {
            self.auto_pin_if_preview(&doc_id);
            self.ime.selected_bytes =
                remap_selection_via_line_transforms(&self.ime.selected_bytes, &line_transforms);
            for sec in &mut self.extra_selections {
                sec.range = remap_selection_via_line_transforms(&sec.range, &line_transforms);
            }
            if let Ok(buf) = buf_lock.read() {
                self.ime.clamp_to_buffer(&buf);
                for sec in &mut self.extra_selections {
                    let s = buf.clamp_char_boundary(sec.range.start);
                    let e = buf.clamp_char_boundary(sec.range.end).max(s);
                    sec.range = s..e;
                }
            }
            normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
            self.goal_col_px = None;
            self.extra_goal_cols_px.clear();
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
    }

    /// `Cmd+D` — Uses streaming zero-full-copy `TextBuffer::find_next` (ZERO `buf.text()`!).
    pub(super) fn select_next_occurrence(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let Ok(buf) = buf_lock.read() else {
            return;
        };

        if self.ime.selected_bytes.is_empty() {
            let word = word_range_at(&buf, self.ime.caret_byte());
            drop(buf);
            if !word.is_empty() {
                self.push_multicursor_history();
                self.ime.selected_bytes = word;
                self.ime.selection_reversed = false;
                self.touch_caret();
                self.publish_cursor_status();
                cx.notify();
            }
            return;
        }

        let needle = buf.slice_bytes(self.ime.selected_bytes.clone());
        if needle.is_empty() {
            return;
        }

        let mut existing: Vec<Range<usize>> = vec![self.ime.selected_bytes.clone()];
        for s in &self.extra_selections {
            existing.push(s.range.clone());
        }
        let search_after = existing
            .iter()
            .map(|r| r.end)
            .max()
            .unwrap_or(self.ime.selected_bytes.end);

        let opts = FindOptions::literal().case_sensitive(true);
        let total_bytes = buf.len_bytes();
        let mut cursor = search_after.min(total_bytes);
        let mut next_match: Option<Range<usize>> = None;
        let max_probes = existing.len() + 2;
        for _ in 0..max_probes {
            let Ok(Some(cand)) = buf.find_next(&needle, cursor, &opts, true) else {
                break;
            };
            if !existing.contains(&cand) {
                next_match = Some(cand);
                break;
            }
            cursor = cand.end.min(total_bytes);
        }
        drop(buf);

        if let Some(found) = next_match {
            self.push_multicursor_history();
            self.extra_selections.push(SecondarySelection {
                range: self.ime.selected_bytes.clone(),
                reversed: self.ime.selection_reversed,
            });
            self.ime.selected_bytes = found.clone();
            self.ime.selection_reversed = false;
            normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
            self.goal_col_px = None;
            self.extra_goal_cols_px.clear();
            self.touch_caret();
            self.ensure_byte_visible(found.end);
            self.publish_cursor_status();
            cx.notify();
        }
    }

    /// `Shift+Cmd+L` — Uses streaming `TextBuffer::find_all_matches` (ZERO `buf.text()`!).
    pub(super) fn select_all_occurrences(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        let all_matches = if self.find_open && !self.find_query.is_empty() {
            if self.find_matches.is_empty() {
                self.recompute_find_matches(false);
            }
            self.find_matches.to_vec()
        } else if let Ok(buf) = buf_lock.read() {
            let (needle, whole_word) = if self.ime.selected_bytes.is_empty() {
                let wr = word_range_at(&buf, self.ime.caret_byte());
                if wr.is_empty() {
                    return;
                }
                (buf.slice_bytes(wr), true)
            } else {
                (buf.slice_bytes(self.ime.selected_bytes.clone()), false)
            };
            if needle.is_empty() {
                return;
            }
            let opts = FindOptions::literal()
                .case_sensitive(true)
                .whole_word(whole_word)
                .max_matches(10_000);
            buf.find_all_matches(&needle, &opts).unwrap_or_default()
        } else {
            return;
        };

        if all_matches.is_empty() {
            return;
        }

        self.push_multicursor_history();
        let anchor = self.ime.selected_bytes.start;
        let primary_idx = all_matches
            .iter()
            .position(|m| m.start <= anchor && m.end >= anchor)
            .or_else(|| all_matches.iter().position(|m| m.start >= anchor))
            .unwrap_or(0);

        self.ime.selected_bytes = all_matches[primary_idx].clone();
        self.ime.selection_reversed = false;
        self.extra_selections = all_matches
            .into_iter()
            .enumerate()
            .filter_map(|(i, r)| {
                (i != primary_idx).then_some(SecondarySelection {
                    range: r,
                    reversed: false,
                })
            })
            .collect();
        normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
        self.goal_col_px = None;
        self.extra_goal_cols_px.clear();
        self.touch_caret();
        self.ensure_caret_visible();
        self.publish_cursor_status();
        cx.notify();
    }

    pub(super) fn add_cursor_vertical(
        &mut self,
        above: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        let next_pos = if let Ok(buf) = buf_lock.read() {
            let total_lines = buf.len_lines().max(1);
            let p_head = self.ime.caret_byte();
            let gx = match self.goal_col_px {
                Some(g) => g,
                None => {
                    let g = self.compute_caret_x_px(&buf, p_head, window);
                    self.goal_col_px = Some(g);
                    g
                }
            };

            let mut occupied_lines = Vec::with_capacity(1 + self.extra_selections.len());
            let (p_line, _) = buf.byte_to_line_col(p_head);
            occupied_lines.push(p_line);
            for sec in &self.extra_selections {
                occupied_lines.push(buf.byte_to_line_col(sec.caret_byte()).0);
            }

            let target_line = if above {
                let min_ln = *occupied_lines.iter().min().unwrap_or(&p_line);
                if min_ln == 0 {
                    return;
                }
                min_ln - 1
            } else {
                let max_ln = *occupied_lines.iter().max().unwrap_or(&p_line);
                if max_ln + 1 >= total_lines {
                    return;
                }
                max_ln + 1
            };
            Some(self.byte_for_line_and_x_px(&buf, target_line, gx, window))
        } else {
            None
        };

        if let Some(nb) = next_pos {
            self.push_multicursor_history();
            self.extra_selections.push(SecondarySelection {
                range: self.ime.selected_bytes.clone(),
                reversed: self.ime.selection_reversed,
            });
            self.ime.set_caret(nb);
            normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
            self.touch_caret();
            self.ensure_caret_visible();
            self.publish_cursor_status();
            cx.notify();
        }
    }

    pub(super) fn select_line(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        if let Ok(buf) = buf_lock.read() {
            self.extra_selections.clear();
            self.extra_goal_cols_px.clear();
            let sel = self.ime.selected_bytes.clone();
            let (start_line, _) = buf.byte_to_line_col(sel.start);
            let line_start_byte = buf.line_col_to_byte(start_line, 0);
            let next_end = if sel.is_empty() {
                let (caret_ln, _) = buf.byte_to_line_col(sel.start);
                let s = buf.line_col_to_byte(caret_ln, 0);
                let e = buf
                    .line_byte_range_with_newline(caret_ln)
                    .map(|r| r.end)
                    .unwrap_or(s);
                drop(buf);
                self.ime.selected_bytes = s..e;
                self.ime.selection_reversed = false;
                self.touch_caret();
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
                return;
            } else {
                let (end_ln, end_col) = buf.byte_to_line_col(sel.end);
                let target_ln = if end_col == 0 {
                    end_ln.min(buf.len_lines().saturating_sub(1))
                } else {
                    end_ln
                };
                buf.line_byte_range_with_newline(target_ln)
                    .map(|r| r.end)
                    .unwrap_or(sel.end)
            };
            drop(buf);
            self.ime.selected_bytes = line_start_byte..next_end;
            self.ime.selection_reversed = false;
            self.touch_caret();
            self.ensure_caret_visible();
            self.publish_cursor_status();
            cx.notify();
        }
    }

    pub(super) fn move_lines(&mut self, up: bool, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        struct MovedBlockShift {
            old_block_start: usize,
            old_block_end_with_nl: usize,
            new_block_start: usize,
            block_text_len: usize,
        }

        let plan = {
            let Ok(buf) = buf_lock.read() else {
                return;
            };
            let total_lines = buf.len_lines();
            let blocks =
                collect_merged_line_blocks(&buf, &self.ime.selected_bytes, &self.extra_selections);
            if blocks.is_empty() {
                return;
            }
            if (up && blocks[0].0 == 0) || (!up && blocks.last().unwrap().1 + 1 >= total_lines) {
                return;
            }

            let mut edits: Vec<(Range<usize>, String)> = Vec::with_capacity(blocks.len());
            let mut shifts: Vec<MovedBlockShift> = Vec::with_capacity(blocks.len());
            let mut edited_lines: Vec<usize> = Vec::new();

            for (start_line, end_line) in blocks {
                let block_start = buf.line_col_to_byte(start_line, 0);
                let block_end_no_nl = buf
                    .line_byte_range(end_line)
                    .map(|r| r.end)
                    .unwrap_or(block_start);
                let block_end_with_nl = buf
                    .line_byte_range_with_newline(end_line)
                    .map(|r| r.end)
                    .unwrap_or(block_end_no_nl);
                let block_text = buf.slice_bytes(block_start..block_end_no_nl);

                if up {
                    let prev_line = start_line - 1;
                    edited_lines.extend(prev_line..=end_line);
                    let prev_start = buf.line_col_to_byte(prev_line, 0);
                    let prev_end_no_nl = buf
                        .line_byte_range(prev_line)
                        .map(|r| r.end)
                        .unwrap_or(prev_start);
                    let prev_text = buf.slice_bytes(prev_start..prev_end_no_nl);
                    let combined = format!("{block_text}\n{prev_text}");
                    edits.push((prev_start..block_end_no_nl, combined));
                    shifts.push(MovedBlockShift {
                        old_block_start: block_start,
                        old_block_end_with_nl: block_end_with_nl,
                        new_block_start: prev_start,
                        block_text_len: block_text.len(),
                    });
                } else {
                    let next_line = end_line + 1;
                    edited_lines.extend(start_line..=next_line);
                    let next_start = buf.line_col_to_byte(next_line, 0);
                    let next_end_no_nl = buf
                        .line_byte_range(next_line)
                        .map(|r| r.end)
                        .unwrap_or(next_start);
                    let next_text = buf.slice_bytes(next_start..next_end_no_nl);
                    let combined = format!("{next_text}\n{block_text}");
                    let new_start = block_start + next_text.len() + 1;
                    edits.push((block_start..next_end_no_nl, combined));
                    shifts.push(MovedBlockShift {
                        old_block_start: block_start,
                        old_block_end_with_nl: block_end_with_nl,
                        new_block_start: new_start,
                        block_text_len: block_text.len(),
                    });
                }
            }
            Some((edits, shifts, edited_lines))
        };

        let Some((edits, shifts, edited_lines)) = plan else {
            return;
        };
        let map_sel = |r: &Range<usize>| -> Range<usize> {
            for sh in &shifts {
                if r.start >= sh.old_block_start && r.start <= sh.old_block_end_with_nl {
                    let rel_s = (r.start - sh.old_block_start).min(sh.block_text_len);
                    let rel_e = r
                        .end
                        .saturating_sub(sh.old_block_start)
                        .min(sh.block_text_len);
                    return (sh.new_block_start + rel_s)..(sh.new_block_start + rel_e.max(rel_s));
                }
            }
            r.clone()
        };

        let cap = self.capture_before_edit(&doc_id, edited_lines);
        let ok = if edits.len() == 1 {
            self.ctx
                .doc_store
                .edit_atomic(&doc_id, edits[0].0.clone(), &edits[0].1)
                .is_ok()
        } else {
            let batch: Vec<(Range<usize>, &str)> = edits
                .iter()
                .rev()
                .map(|(r, s)| (r.clone(), s.as_str()))
                .collect();
            self.ctx.doc_store.edit_batch(&doc_id, &batch).is_ok()
        };

        if ok {
            self.auto_pin_if_preview(&doc_id);
            self.ime.selected_bytes = map_sel(&self.ime.selected_bytes);
            for sec in &mut self.extra_selections {
                sec.range = map_sel(&sec.range);
            }
            if let Ok(buf) = buf_lock.read() {
                self.ime.clamp_to_buffer(&buf);
                for sec in &mut self.extra_selections {
                    let s = buf.clamp_char_boundary(sec.range.start);
                    let e = buf.clamp_char_boundary(sec.range.end).max(s);
                    sec.range = s..e;
                }
            }
            normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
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
    }

    pub(super) fn duplicate_lines(&mut self, down: bool, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        struct DupBlockShift {
            old_block_start: usize,
            old_block_end_with_nl: usize,
            target_copy_start: usize,
            block_text_len: usize,
        }

        let plan = {
            let Ok(buf) = buf_lock.read() else {
                return;
            };
            let blocks =
                collect_merged_line_blocks(&buf, &self.ime.selected_bytes, &self.extra_selections);
            if blocks.is_empty() {
                return;
            }
            let mut edits: Vec<(Range<usize>, String)> = Vec::with_capacity(blocks.len());
            let mut shifts: Vec<DupBlockShift> = Vec::with_capacity(blocks.len());
            let mut edited_lines: Vec<usize> = Vec::new();
            let mut cum_delta = 0usize;

            for (start_line, end_line) in blocks {
                edited_lines.push(start_line);
                let block_start = buf.line_col_to_byte(start_line, 0);
                let block_end_no_nl = buf
                    .line_byte_range(end_line)
                    .map(|r| r.end)
                    .unwrap_or(block_start);
                let block_end_with_nl = buf
                    .line_byte_range_with_newline(end_line)
                    .map(|r| r.end)
                    .unwrap_or(block_end_no_nl);
                let block_text = buf.slice_bytes(block_start..block_end_no_nl);
                let dup = format!("{block_text}\n{block_text}");
                let target_copy_start = if down {
                    block_start + cum_delta + block_text.len() + 1
                } else {
                    block_start + cum_delta
                };
                shifts.push(DupBlockShift {
                    old_block_start: block_start,
                    old_block_end_with_nl: block_end_with_nl,
                    target_copy_start,
                    block_text_len: block_text.len(),
                });
                cum_delta += block_text.len() + 1;
                edits.push((block_start..block_end_no_nl, dup));
            }
            Some((edits, shifts, edited_lines))
        };

        let Some((edits, shifts, edited_lines)) = plan else {
            return;
        };
        let map_sel = |r: &Range<usize>| -> Range<usize> {
            for sh in &shifts {
                if r.start >= sh.old_block_start && r.start <= sh.old_block_end_with_nl {
                    let rel_s = (r.start - sh.old_block_start).min(sh.block_text_len);
                    let rel_e = r
                        .end
                        .saturating_sub(sh.old_block_start)
                        .min(sh.block_text_len);
                    return (sh.target_copy_start + rel_s)
                        ..(sh.target_copy_start + rel_e.max(rel_s));
                }
            }
            r.clone()
        };

        let cap = self.capture_before_edit(&doc_id, edited_lines);
        let ok = if edits.len() == 1 {
            self.ctx
                .doc_store
                .edit_atomic(&doc_id, edits[0].0.clone(), &edits[0].1)
                .is_ok()
        } else {
            let batch: Vec<(Range<usize>, &str)> = edits
                .iter()
                .rev()
                .map(|(r, s)| (r.clone(), s.as_str()))
                .collect();
            self.ctx.doc_store.edit_batch(&doc_id, &batch).is_ok()
        };

        if ok {
            self.auto_pin_if_preview(&doc_id);
            self.ime.selected_bytes = map_sel(&self.ime.selected_bytes);
            for sec in &mut self.extra_selections {
                sec.range = map_sel(&sec.range);
            }
            if let Ok(buf) = buf_lock.read() {
                self.ime.clamp_to_buffer(&buf);
                for sec in &mut self.extra_selections {
                    let s = buf.clamp_char_boundary(sec.range.start);
                    let e = buf.clamp_char_boundary(sec.range.end).max(s);
                    sec.range = s..e;
                }
            }
            normalize_secondary_selections(&self.ime.selected_bytes, &mut self.extra_selections);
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
    }
}
