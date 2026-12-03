//! Line deletion, blank-line insertion, multi-line indent/outdent, trim trailing whitespace,
//! sort lines ascending, and case transforms (ZERO `buf.text()` allocations).

use std::collections::HashMap;
use std::ops::Range;

use gpui::Context;

use crate::ime::{SecondarySelection, normalize_secondary_selections};
use crate::state::UiRefreshEvent;

use super::EditorView;
use super::helpers::{
    LineByteTransform, collect_merged_line_blocks, indent_or_outdent_lines_detailed,
    remap_selection_via_line_transforms, word_range_at,
};

impl EditorView {
    pub(super) fn delete_lines(&mut self, cx: &mut Context<Self>) {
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
            let total_lines = buf.len_lines();
            let blocks =
                collect_merged_line_blocks(&buf, &self.ime.selected_bytes, &self.extra_selections);
            if blocks.is_empty() {
                return;
            }
            let primary_lc = buf.byte_to_line_col(self.ime.caret_byte());
            let extra_lcs: Vec<(usize, usize)> = self
                .extra_selections
                .iter()
                .map(|s| buf.byte_to_line_col(s.caret_byte()))
                .collect();

            let mut del_ranges: Vec<Range<usize>> = Vec::with_capacity(blocks.len());
            let mut edited_lines = Vec::new();
            for &(start_line, end_line) in &blocks {
                edited_lines.push(start_line);
                let dr = if end_line + 1 < total_lines {
                    let s = buf.line_col_to_byte(start_line, 0);
                    let e = buf
                        .line_byte_range_with_newline(end_line)
                        .map(|r| r.end)
                        .unwrap_or(s);
                    s..e
                } else if start_line > 0 {
                    let prev_end = buf
                        .line_byte_range(start_line - 1)
                        .map(|r| r.end)
                        .unwrap_or(0);
                    prev_end..buf.len_bytes()
                } else {
                    0..buf.len_bytes()
                };
                del_ranges.push(dr);
            }
            Some((blocks, del_ranges, primary_lc, extra_lcs, edited_lines))
        };

        let Some((blocks, del_ranges, primary_lc, extra_lcs, edited_lines)) = plan else {
            return;
        };
        let cap = self.capture_before_edit(&doc_id, edited_lines);
        let ok = if del_ranges.len() == 1 {
            self.ctx
                .doc_store
                .edit_atomic(&doc_id, del_ranges[0].clone(), "")
                .is_ok()
        } else {
            let batch: Vec<(Range<usize>, &str)> =
                del_ranges.iter().rev().map(|r| (r.clone(), "")).collect();
            self.ctx.doc_store.edit_batch(&doc_id, &batch).is_ok()
        };

        if ok {
            self.auto_pin_if_preview(&doc_id);
            if let Ok(buf) = buf_lock.read() {
                let max_ln = buf.len_lines().saturating_sub(1);
                let map_lc = |(orig_ln, orig_col): (usize, usize)| -> usize {
                    let mut deleted_before = 0usize;
                    let mut target_ln = orig_ln;
                    for &(sk, ek) in &blocks {
                        if ek < orig_ln {
                            deleted_before += ek - sk + 1;
                        } else if orig_ln >= sk && orig_ln <= ek {
                            target_ln = sk.saturating_sub(deleted_before);
                            break;
                        }
                    }
                    buf.line_col_to_byte(target_ln.min(max_ln), orig_col)
                };
                self.ime.set_caret(map_lc(primary_lc));
                self.extra_selections = extra_lcs
                    .into_iter()
                    .map(|lc| {
                        let nb = map_lc(lc);
                        SecondarySelection {
                            range: nb..nb,
                            reversed: false,
                        }
                    })
                    .collect();
                normalize_secondary_selections(
                    &self.ime.selected_bytes,
                    &mut self.extra_selections,
                );
            }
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

    pub(super) fn insert_blank_line(&mut self, above: bool, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        struct BlankLineIns {
            line_no: usize,
            ins_byte: usize,
            ins_text: String,
            caret_rel: usize,
        }

        let (indent_spaces, use_tabs) = self.active_indent_config();
        let one_indent: String = if use_tabs {
            "\t".to_owned()
        } else {
            " ".repeat(indent_spaces)
        };

        let plan = {
            let Ok(buf) = buf_lock.read() else {
                return;
            };
            let primary_ln = buf.byte_to_line_col(self.ime.caret_byte()).0;
            let extra_lns: Vec<usize> = self
                .extra_selections
                .iter()
                .map(|s| buf.byte_to_line_col(s.caret_byte()).0)
                .collect();

            let mut unique_lines = vec![primary_ln];
            for &ln in &extra_lns {
                if !unique_lines.contains(&ln) {
                    unique_lines.push(ln);
                }
            }
            unique_lines.sort_unstable();

            let mut insertions = Vec::with_capacity(unique_lines.len());
            for &line in &unique_lines {
                let line_text = buf.line_text(line).unwrap_or_default();
                let base_indent: String = line_text
                    .chars()
                    .take_while(|c| *c == ' ' || *c == '\t')
                    .collect();

                if above {
                    let line_start = buf.line_col_to_byte(line, 0);
                    let ins = format!("{base_indent}\n");
                    let caret_rel = base_indent.len();
                    insertions.push(BlankLineIns {
                        line_no: line,
                        ins_byte: line_start,
                        ins_text: ins,
                        caret_rel,
                    });
                } else {
                    let line_end = buf
                        .line_byte_range(line)
                        .map(|r| r.end)
                        .unwrap_or_else(|| buf.len_bytes());
                    let trimmed = line_text.trim_end();
                    let extra = if trimmed.ends_with('{')
                        || trimmed.ends_with('(')
                        || trimmed.ends_with('[')
                        || trimmed.ends_with(':')
                    {
                        one_indent.as_str()
                    } else {
                        ""
                    };
                    let ins = format!("\n{base_indent}{extra}");
                    let caret_rel = ins.len();
                    insertions.push(BlankLineIns {
                        line_no: line,
                        ins_byte: line_end,
                        ins_text: ins,
                        caret_rel,
                    });
                }
            }
            Some((insertions, primary_ln, extra_lns, unique_lines))
        };

        let Some((insertions, primary_ln, extra_lns, edited_lines)) = plan else {
            return;
        };
        let cap = self.capture_before_edit(&doc_id, edited_lines);
        let ok = if insertions.len() == 1 {
            let b = insertions[0].ins_byte;
            self.ctx
                .doc_store
                .edit_atomic(&doc_id, b..b, &insertions[0].ins_text)
                .is_ok()
        } else {
            let batch: Vec<(Range<usize>, &str)> = insertions
                .iter()
                .rev()
                .map(|ins| (ins.ins_byte..ins.ins_byte, ins.ins_text.as_str()))
                .collect();
            self.ctx.doc_store.edit_batch(&doc_id, &batch).is_ok()
        };

        if ok {
            let mut line_to_caret = HashMap::with_capacity(insertions.len());
            let mut cum_delta = 0usize;
            for ins in &insertions {
                let new_caret = ins.ins_byte + cum_delta + ins.caret_rel;
                line_to_caret.insert(ins.line_no, new_caret);
                cum_delta += ins.ins_text.len();
            }
            self.auto_pin_if_preview(&doc_id);
            if let Some(&pc) = line_to_caret.get(&primary_ln) {
                self.ime.set_caret(pc);
            }
            self.extra_selections = extra_lns
                .into_iter()
                .filter_map(|ln| {
                    line_to_caret.get(&ln).map(|&c| SecondarySelection {
                        range: c..c,
                        reversed: false,
                    })
                })
                .collect();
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

    pub(super) fn indent_or_outdent_covered_lines(
        &mut self,
        outdent: bool,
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

        let (indent_spaces, use_tabs) = self.active_indent_config();
        let plan = {
            let Ok(buf) = buf_lock.read() else {
                return;
            };
            let blocks =
                collect_merged_line_blocks(&buf, &self.ime.selected_bytes, &self.extra_selections);
            if blocks.is_empty() {
                return;
            }
            let mut block_edits: Vec<(Range<usize>, String)> = Vec::with_capacity(blocks.len());
            let mut line_transforms: Vec<LineByteTransform> = Vec::new();
            let mut edited_lines: Vec<usize> = Vec::new();
            let mut cum_delta: isize = 0;
            let mut any_changed = false;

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

                let per_line =
                    indent_or_outdent_lines_detailed(&raw_lines, outdent, indent_spaces, use_tabs);
                let mut rebuilt_lines = Vec::with_capacity(per_line.len());
                for ((_ln, old_r), (new_text, head_delta)) in old_ranges.into_iter().zip(per_line) {
                    if head_delta != 0 {
                        any_changed = true;
                    }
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
            if !any_changed {
                return;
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
            self.touch_caret();
            self.publish_cursor_status();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    pub(super) fn handle_tab_indent(&mut self, outdent: bool, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        let is_multiline_or_outdent = outdent
            || buf_lock.read().ok().is_some_and(|buf| {
                let primary_multi = !self.ime.selected_bytes.is_empty()
                    && buf
                        .slice_bytes(self.ime.selected_bytes.clone())
                        .contains('\n');
                let extra_multi = self.extra_selections.iter().any(|s| {
                    !s.range.is_empty() && buf.slice_bytes(s.range.clone()).contains('\n')
                });
                primary_multi || extra_multi
            });

        if !is_multiline_or_outdent {
            let (indent_spaces, use_tabs) = self.active_indent_config();
            self.apply_multicursor_ops(
                move |_idx, _total, cur_range, buf| {
                    if use_tabs {
                        (cur_range, "\t".to_owned(), 1..1)
                    } else {
                        let (_, col) = buf.byte_to_line_col(cur_range.start);
                        let spaces = indent_spaces - (col % indent_spaces);
                        (cur_range, " ".repeat(spaces), spaces..spaces)
                    }
                },
                cx,
            );
            return;
        }
        self.indent_or_outdent_covered_lines(outdent, cx);
    }

    /// Trims trailing spaces/tabs line-by-line via `edit_batch` (ZERO full-document `String` copy!).
    pub fn trim_trailing_whitespace(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let edits: Vec<(Range<usize>, usize)> = buf_lock
            .read()
            .ok()
            .map(|buf| {
                let mut out = Vec::new();
                for ln in 0..buf.len_lines() {
                    let Some(lr) = buf.line_byte_range(ln) else {
                        continue;
                    };
                    let Some(line) = buf.line_text(ln) else {
                        continue;
                    };
                    let trimmed_len = line.trim_end_matches([' ', '\t']).len();
                    if trimmed_len < line.len() {
                        out.push(((lr.start + trimmed_len)..lr.end, ln));
                    }
                }
                out
            })
            .unwrap_or_default();
        if edits.is_empty() {
            return;
        }
        let edited_lines: Vec<usize> = edits.iter().map(|(_, ln)| *ln).collect();
        let cap = self.capture_before_edit(&doc_id, edited_lines);
        let batch: Vec<(Range<usize>, &str)> =
            edits.iter().rev().map(|(r, _)| (r.clone(), "")).collect();
        if self.ctx.doc_store.edit_batch(&doc_id, &batch).is_ok() {
            if let Ok(buf) = buf_lock.read() {
                self.ime.clamp_to_buffer(&buf);
            }
            self.auto_pin_if_preview(&doc_id);
            self.commit_edit_capture(cap);
            if self.find_open {
                self.recompute_find_matches(false);
            }
            self.touch_caret();
            self.publish_cursor_status();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    pub fn sort_lines_ascending(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        self.seal_mc_typing_group();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let plan = buf_lock.read().ok().and_then(|buf| {
            let total = buf.len_lines().max(1);
            let (start_line, end_line) = if !self.ime.selected_bytes.is_empty() {
                let (s_ln, _) = buf.byte_to_line_col(self.ime.selected_bytes.start);
                let end_probe = self
                    .ime
                    .selected_bytes
                    .end
                    .saturating_sub(1)
                    .max(self.ime.selected_bytes.start);
                let (e_ln, _) = buf.byte_to_line_col(end_probe);
                if e_ln > s_ln {
                    (s_ln, e_ln)
                } else {
                    (0, total.saturating_sub(1))
                }
            } else {
                (0, total.saturating_sub(1))
            };
            if start_line >= end_line {
                return None;
            }
            let block_start = buf.line_col_to_byte(start_line, 0);
            let block_end = buf
                .line_byte_range(end_line)
                .map(|r| r.end)
                .unwrap_or(block_start);
            let mut lines: Vec<String> = (start_line..=end_line)
                .map(|ln| buf.line_text(ln).unwrap_or_default())
                .collect();
            let original = lines.join("\n");
            lines.sort_by(|a, b| {
                a.to_lowercase()
                    .cmp(&b.to_lowercase())
                    .then_with(|| a.cmp(b))
            });
            let sorted = lines.join("\n");
            (sorted != original).then_some((block_start..block_end, sorted))
        });
        if let Some((range, sorted)) = plan {
            self.apply_edit_bytes(range, &sorted, cx);
        }
    }

    pub fn transform_case(&mut self, to_upper: bool, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        self.apply_multicursor_ops(
            move |_idx, _total, cur_range, buf| {
                let target_range = if !cur_range.is_empty() {
                    cur_range
                } else {
                    word_range_at(buf, cur_range.start)
                };
                if target_range.is_empty() {
                    return (target_range, String::new(), 0..0);
                }
                let src = buf.slice_bytes(target_range.clone());
                let out = if to_upper {
                    src.to_uppercase()
                } else {
                    src.to_lowercase()
                };
                let len = out.len();
                (target_range, out, 0..len)
            },
            cx,
        );
    }
}
