//! Direct keyboard navigation and editing dispatch (`handle_key_down`) using
//! `TextBuffer::jump_matching_bracket_target` from `aexus-doc`.

use gpui::{Context, KeyDownEvent, Window};

use super::EditorView;
use super::helpers::{
    char_at_byte, char_before_byte, leading_indent_before, matching_closing_pair, smart_home_target,
};

impl EditorView {
    pub(super) fn handle_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.sync_active_doc_state();
        if self.context_menu.is_some() && ev.keystroke.key == "escape" {
            self.context_menu = None;
            cx.notify();
            return;
        }
        if self.is_overlay_input_focused(window, cx) {
            return;
        }

        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        let mods = &ev.keystroke.modifiers;
        let cmd = if cfg!(target_os = "macos") {
            mods.platform
        } else {
            mods.control
        };
        let mac_ctrl = cfg!(target_os = "macos") && mods.control && !mods.platform;
        let alt = mods.alt;
        let shift = mods.shift;
        let key = ev.keystroke.key.as_str();

        if mods.control && !mods.platform && !alt && matches!(key, "`" | "~") {
            cx.stop_propagation();
            if shift || key == "~" {
                window.dispatch_action(Box::new(crate::actions::NewTerminal), cx);
            } else {
                window.dispatch_action(Box::new(crate::actions::ToggleAndFocusTerminal), cx);
            }
            return;
        }

        // `⌥⌘↑` / `⌥⌘↓`: Add column cursor above / below, plus Find option toggles
        if cmd && alt && !shift && !mac_ctrl {
            match key {
                "up" => {
                    cx.stop_propagation();
                    self.add_cursor_vertical(true, window, cx);
                    return;
                }
                "down" => {
                    cx.stop_propagation();
                    self.add_cursor_vertical(false, window, cx);
                    return;
                }
                "c" | "C" | "ç" if self.find_open && cfg!(target_os = "macos") => {
                    cx.stop_propagation();
                    self.find_case_sensitive = !self.find_case_sensitive;
                    self.recompute_find_matches(true);
                    cx.notify();
                    return;
                }
                "w" | "W" | "∑" if self.find_open && cfg!(target_os = "macos") => {
                    cx.stop_propagation();
                    self.find_whole_word = !self.find_whole_word;
                    self.recompute_find_matches(true);
                    cx.notify();
                    return;
                }
                "r" | "R" | "®" if self.find_open && cfg!(target_os = "macos") => {
                    cx.stop_propagation();
                    self.find_regex = !self.find_regex;
                    self.recompute_find_matches(true);
                    cx.notify();
                    return;
                }
                _ => return,
            }
        }
        if !cfg!(target_os = "macos") && alt && !cmd && !shift && self.find_open {
            match key {
                "c" | "C" => {
                    cx.stop_propagation();
                    self.find_case_sensitive = !self.find_case_sensitive;
                    self.recompute_find_matches(true);
                    cx.notify();
                    return;
                }
                "w" | "W" => {
                    cx.stop_propagation();
                    self.find_whole_word = !self.find_whole_word;
                    self.recompute_find_matches(true);
                    cx.notify();
                    return;
                }
                "r" | "R" => {
                    cx.stop_propagation();
                    self.find_regex = !self.find_regex;
                    self.recompute_find_matches(true);
                    cx.notify();
                    return;
                }
                _ => {}
            }
        }
        if key == "f3" && !cmd && !alt && !mac_ctrl && self.find_open {
            cx.stop_propagation();
            self.step_find_match(shift, cx);
            return;
        }

        if cmd && !alt && !mac_ctrl {
            match key {
                "g" | "G" => {
                    cx.stop_propagation();
                    self.step_find_match(shift, cx);
                    return;
                }
                "[" if !shift => {
                    cx.stop_propagation();
                    self.indent_or_outdent_covered_lines(true, cx);
                    return;
                }
                "]" if !shift => {
                    cx.stop_propagation();
                    self.indent_or_outdent_covered_lines(false, cx);
                    return;
                }
                "u" | "U" if !shift => {
                    cx.stop_propagation();
                    self.undo_last_multicursor_step(cx);
                    return;
                }
                "l" | "L" if shift => {
                    cx.stop_propagation();
                    self.select_all_occurrences(cx);
                    return;
                }
                "\\" | "|" if shift || key == "|" => {
                    cx.stop_propagation();
                    let target = buf_lock
                        .read()
                        .ok()
                        .and_then(|buf| buf.jump_matching_bracket_target(self.ime.caret_byte()));
                    if let Some(byte_pos) = target {
                        self.extra_selections.clear();
                        self.extra_goal_cols_px.clear();
                        self.goal_col_px = None;
                        self.move_caret(byte_pos, false);
                        self.ensure_caret_visible();
                        self.publish_cursor_status();
                        cx.notify();
                    }
                    return;
                }
                "left" => {
                    cx.stop_propagation();
                    self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                        smart_home_target(buf, if rev { r.start } else { r.end })
                    });
                    self.scroll_x_px = 0.0;
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                    return;
                }
                "right" => {
                    cx.stop_propagation();
                    self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                        let head = if rev { r.start } else { r.end };
                        let (line, _) = buf.byte_to_line_col(head);
                        buf.line_col_to_byte(line, usize::MAX)
                    });
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                    return;
                }
                "up" => {
                    cx.stop_propagation();
                    self.goal_col_px = None;
                    self.extra_goal_cols_px.clear();
                    self.move_caret(0, shift);
                    self.scroll_x_px = 0.0;
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                    return;
                }
                "down" => {
                    cx.stop_propagation();
                    let Some(len) = buf_lock.read().ok().map(|buf| buf.len_bytes()) else {
                        return;
                    };
                    self.goal_col_px = None;
                    self.extra_goal_cols_px.clear();
                    self.move_caret(len, shift);
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                    return;
                }
                "backspace" => {
                    cx.stop_propagation();
                    self.apply_multicursor_ops(
                        move |_idx, _total, cur_range, buf| {
                            if !cur_range.is_empty() {
                                return (cur_range, String::new(), 0..0);
                            }
                            let caret = cur_range.start;
                            let (line, _) = buf.byte_to_line_col(caret);
                            let line_start = buf.line_col_to_byte(line, 0);
                            if caret > line_start {
                                (line_start..caret, String::new(), 0..0)
                            } else if caret > 0 {
                                let ch_idx = buf.rope().byte_to_char(caret);
                                let prev = buf.rope().char_to_byte(ch_idx.saturating_sub(1));
                                (prev..caret, String::new(), 0..0)
                            } else {
                                (0..0, String::new(), 0..0)
                            }
                        },
                        cx,
                    );
                    return;
                }
                "delete" => {
                    cx.stop_propagation();
                    self.apply_multicursor_ops(
                        move |_idx, _total, cur_range, buf| {
                            if !cur_range.is_empty() {
                                return (cur_range, String::new(), 0..0);
                            }
                            let caret = cur_range.start;
                            let (line, _) = buf.byte_to_line_col(caret);
                            let eol = buf.line_byte_range(line).map(|r| r.end).unwrap_or(caret);
                            if caret < eol {
                                (caret..eol, String::new(), 0..0)
                            } else {
                                let with_nl = buf
                                    .line_byte_range_with_newline(line)
                                    .map(|r| r.end)
                                    .unwrap_or(caret);
                                (caret..with_nl.max(caret), String::new(), 0..0)
                            }
                        },
                        cx,
                    );
                    return;
                }
                _ => return,
            }
        }

        // Native macOS Cocoa / Emacs chords (`⌃A/E/B/F/P/N/K/D/H`)
        if mac_ctrl && !alt {
            match key {
                "a" => {
                    cx.stop_propagation();
                    self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                        smart_home_target(buf, if rev { r.start } else { r.end })
                    });
                    self.scroll_x_px = 0.0;
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                }
                "e" => {
                    cx.stop_propagation();
                    self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                        let head = if rev { r.start } else { r.end };
                        let (line, _) = buf.byte_to_line_col(head);
                        buf.line_col_to_byte(line, usize::MAX)
                    });
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                }
                "b" => {
                    cx.stop_propagation();
                    self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                        let head = if rev { r.start } else { r.end };
                        let ch_idx = buf.rope().byte_to_char(head);
                        buf.rope().char_to_byte(ch_idx.saturating_sub(1))
                    });
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                }
                "f" => {
                    cx.stop_propagation();
                    self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                        let head = if rev { r.start } else { r.end };
                        let ch_idx = buf.rope().byte_to_char(head);
                        buf.rope().char_to_byte((ch_idx + 1).min(buf.len_chars()))
                    });
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                }
                "p" => {
                    cx.stop_propagation();
                    self.move_all_cursors_vertical(-1, shift, window);
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                }
                "n" => {
                    cx.stop_propagation();
                    self.move_all_cursors_vertical(1, shift, window);
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                }
                "k" => {
                    cx.stop_propagation();
                    self.apply_multicursor_ops(
                        move |_idx, _total, cur_range, buf| {
                            if !cur_range.is_empty() {
                                return (cur_range, String::new(), 0..0);
                            }
                            let caret = cur_range.start;
                            let (line, _) = buf.byte_to_line_col(caret);
                            let eol = buf.line_byte_range(line).map(|r| r.end).unwrap_or(caret);
                            if caret < eol {
                                (caret..eol, String::new(), 0..0)
                            } else {
                                let with_nl = buf
                                    .line_byte_range_with_newline(line)
                                    .map(|r| r.end)
                                    .unwrap_or(caret);
                                (caret..with_nl.max(caret), String::new(), 0..0)
                            }
                        },
                        cx,
                    );
                }
                "d" => {
                    cx.stop_propagation();
                    self.apply_multicursor_ops(
                        move |_idx, _total, cur_range, buf| {
                            if !cur_range.is_empty() {
                                return (cur_range, String::new(), 0..0);
                            }
                            let caret = cur_range.start;
                            if caret >= buf.len_bytes() {
                                return (caret..caret, String::new(), 0..0);
                            }
                            let ch_idx = buf.rope().byte_to_char(caret);
                            let next = buf.rope().char_to_byte((ch_idx + 1).min(buf.len_chars()));
                            (caret..next, String::new(), 0..0)
                        },
                        cx,
                    );
                }
                "h" => {
                    cx.stop_propagation();
                    self.apply_multicursor_ops(
                        move |_idx, _total, cur_range, buf| {
                            if !cur_range.is_empty() {
                                return (cur_range, String::new(), 0..0);
                            }
                            let caret = cur_range.start;
                            if caret == 0 {
                                return (0..0, String::new(), 0..0);
                            }
                            let ch_idx = buf.rope().byte_to_char(caret);
                            let prev = buf.rope().char_to_byte(ch_idx.saturating_sub(1));
                            (prev..caret, String::new(), 0..0)
                        },
                        cx,
                    );
                }
                _ => {}
            }
            return;
        }

        if cmd || mac_ctrl {
            return;
        }
        if (self.ime.marked_bytes.is_some() || self.ime_preedit.is_some())
            && !matches!(key, "escape")
        {
            return;
        }

        match key {
            "escape" => {
                if self.ime_preedit.is_some() || self.ime.marked_bytes.is_some() {
                    let _ = self.rollback_code_ime_preedit();
                    self.touch_caret();
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                } else if !self.extra_selections.is_empty() {
                    self.extra_selections.clear();
                    self.extra_goal_cols_px.clear();
                    self.touch_caret();
                    self.publish_cursor_status();
                    cx.notify();
                } else if self.find_open {
                    cx.stop_propagation();
                    self.close_find_bar(window, cx);
                } else if !self.ime.selected_bytes.is_empty() {
                    let caret = self.ime.caret_byte();
                    self.ime.set_caret(caret);
                    self.touch_caret();
                    self.publish_cursor_status();
                    cx.notify();
                }
            }
            "enter" => {
                cx.stop_propagation();
                let (indent_spaces, use_tabs) = self.active_indent_config();
                let one_indent: String = if use_tabs {
                    "\t".to_owned()
                } else {
                    " ".repeat(indent_spaces)
                };
                self.apply_multicursor_ops(
                    move |_idx, _total, cur_range, buf| {
                        let indent = leading_indent_before(buf, cur_range.start);
                        if cur_range.is_empty()
                            && let (Some(prev_ch), Some(next_ch)) = (
                                char_before_byte(buf, cur_range.start),
                                char_at_byte(buf, cur_range.start),
                            )
                            && matches!((prev_ch, next_ch), ('{', '}') | ('(', ')') | ('[', ']'))
                        {
                            let mut expanded =
                                String::with_capacity(2 + indent.len() * 2 + one_indent.len());
                            expanded.push('\n');
                            expanded.push_str(&indent);
                            expanded.push_str(&one_indent);
                            let caret_pos = expanded.len();
                            expanded.push('\n');
                            expanded.push_str(&indent);
                            return (cur_range, expanded, caret_pos..caret_pos);
                        }
                        let (ln, col) = buf.byte_to_line_col(cur_range.start);
                        let line_text = buf.line_text(ln).unwrap_or_default();
                        let t = line_text.trim_end();
                        let extra: &str = if col >= t.chars().count()
                            && (t.ends_with('{')
                                || t.ends_with('(')
                                || t.ends_with('[')
                                || t.ends_with(':'))
                        {
                            one_indent.as_str()
                        } else {
                            ""
                        };
                        let insertion = format!("\n{indent}{extra}");
                        let len = insertion.len();
                        (cur_range, insertion, len..len)
                    },
                    cx,
                );
            }
            "tab" => {
                cx.stop_propagation();
                self.handle_tab_indent(shift, cx);
            }
            "backspace" => {
                cx.stop_propagation();
                self.apply_multicursor_ops(
                    move |_idx, _total, cur_range, buf| {
                        if !cur_range.is_empty() {
                            return (cur_range, String::new(), 0..0);
                        }
                        let caret = cur_range.start;
                        if caret == 0 {
                            return (0..0, String::new(), 0..0);
                        }
                        if !alt
                            && let (Some(prev_ch), Some(next_ch)) =
                                (char_before_byte(buf, caret), char_at_byte(buf, caret))
                            && matching_closing_pair(prev_ch) == Some(next_ch)
                        {
                            let s = caret - prev_ch.len_utf8();
                            let e = caret + next_ch.len_utf8();
                            return (s..e, String::new(), 0..0);
                        }
                        let prev_byte = if alt {
                            buf.prev_word_boundary(caret)
                        } else {
                            let ch_idx = buf.rope().byte_to_char(caret);
                            buf.rope().char_to_byte(ch_idx.saturating_sub(1))
                        };
                        (prev_byte..caret, String::new(), 0..0)
                    },
                    cx,
                );
            }
            "delete" => {
                cx.stop_propagation();
                self.apply_multicursor_ops(
                    move |_idx, _total, cur_range, buf| {
                        if !cur_range.is_empty() {
                            return (cur_range, String::new(), 0..0);
                        }
                        let caret = cur_range.start;
                        if caret >= buf.len_bytes() {
                            return (caret..caret, String::new(), 0..0);
                        }
                        let next_byte = if alt {
                            buf.next_word_boundary(caret)
                        } else {
                            let ch_idx = buf.rope().byte_to_char(caret);
                            buf.rope().char_to_byte((ch_idx + 1).min(buf.len_chars()))
                        };
                        (caret..next_byte, String::new(), 0..0)
                    },
                    cx,
                );
            }
            "left" => {
                cx.stop_propagation();
                self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                    if !shift && !alt && !r.is_empty() {
                        return r.start;
                    }
                    let head = if rev { r.start } else { r.end };
                    if alt {
                        buf.prev_word_boundary(head)
                    } else {
                        let ch_idx = buf.rope().byte_to_char(head);
                        buf.rope().char_to_byte(ch_idx.saturating_sub(1))
                    }
                });
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "right" => {
                cx.stop_propagation();
                self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                    if !shift && !alt && !r.is_empty() {
                        return r.end;
                    }
                    let head = if rev { r.start } else { r.end };
                    if alt {
                        buf.next_word_boundary(head)
                    } else {
                        let ch_idx = buf.rope().byte_to_char(head);
                        buf.rope().char_to_byte((ch_idx + 1).min(buf.len_chars()))
                    }
                });
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "up" => {
                cx.stop_propagation();
                self.move_all_cursors_vertical(-1, shift, window);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "down" => {
                cx.stop_propagation();
                self.move_all_cursors_vertical(1, shift, window);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "home" => {
                cx.stop_propagation();
                self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                    smart_home_target(buf, if rev { r.start } else { r.end })
                });
                self.scroll_x_px = 0.0;
                self.publish_cursor_status();
                cx.notify();
            }
            "end" => {
                cx.stop_propagation();
                self.move_all_cursors_horizontal(shift, |buf, r, rev| {
                    let head = if rev { r.start } else { r.end };
                    let (line, _) = buf.byte_to_line_col(head);
                    buf.line_col_to_byte(line, usize::MAX)
                });
                self.publish_cursor_status();
                cx.notify();
            }
            "pageup" => {
                cx.stop_propagation();
                let visible = self.visible_line_capacity();
                self.move_all_cursors_vertical(-(visible as isize), shift, window);
                self.set_top_line_aligned(self.top_line.saturating_sub(visible));
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "pagedown" => {
                cx.stop_propagation();
                let visible = self.visible_line_capacity();
                let total = buf_lock
                    .read()
                    .ok()
                    .map(|buf| buf.len_lines().max(1))
                    .unwrap_or(1);
                self.move_all_cursors_vertical(visible as isize, shift, window);
                self.set_top_line_aligned((self.top_line + visible).min(total.saturating_sub(1)));
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            _ => {}
        }
    }
}
