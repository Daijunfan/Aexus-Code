//! Pure UTF-8 single-line text, selection, and CJK IME marked-text editing state for
//! [`super::NativeTextInput`], plus sub-pixel accurate `exact_byte_for_x` hit-testing.

use std::ops::Range;

use gpui::{Pixels, ShapedLine, px};

use crate::ime::{
    next_char_boundary, next_word_boundary, prev_char_boundary, prev_word_boundary,
    relative_utf16_to_byte,
};
use crate::ui_utils::{clamp_char_boundary, is_word_char};

/// Pure UTF-8 single-line text, selection, and CJK IME marked-text editing state.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TextInputState {
    pub text: String,
    pub selection: Range<usize>,
    pub selection_reversed: bool,
    pub marked: Option<Range<usize>>,
    preedit_snapshot: Option<(String, Range<usize>, bool)>,
}

impl TextInputState {
    pub fn new(initial: impl Into<String>) -> Self {
        let text = initial.into();
        let len = text.len();
        Self {
            text,
            selection: len..len,
            selection_reversed: false,
            marked: None,
            preedit_snapshot: None,
        }
    }

    #[inline]
    pub fn caret(&self) -> usize {
        let raw = if self.selection_reversed {
            self.selection.start
        } else {
            self.selection.end
        };
        clamp_char_boundary(&self.text, raw)
    }

    #[inline]
    pub fn anchor(&self) -> usize {
        let raw = if self.selection_reversed {
            self.selection.end
        } else {
            self.selection.start
        };
        clamp_char_boundary(&self.text, raw)
    }

    pub fn selected_text(&self) -> &str {
        let s = clamp_char_boundary(&self.text, self.selection.start);
        let e = clamp_char_boundary(&self.text, self.selection.end).max(s);
        &self.text[s..e]
    }

    pub fn set_text(&mut self, next: impl Into<String>) {
        self.text = next.into();
        let len = self.text.len();
        self.selection = len..len;
        self.selection_reversed = false;
        self.marked = None;
        self.preedit_snapshot = None;
    }

    pub fn clear(&mut self) {
        self.text.clear();
        self.selection = 0..0;
        self.selection_reversed = false;
        self.marked = None;
        self.preedit_snapshot = None;
    }

    pub fn select_all(&mut self) {
        self.selection = 0..self.text.len();
        self.selection_reversed = false;
        self.marked = None;
        self.preedit_snapshot = None;
    }

    pub fn set_caret(&mut self, byte_offset: usize, extend: bool) {
        let target = clamp_char_boundary(&self.text, byte_offset);
        if extend {
            let anchor = self.anchor();
            if target < anchor {
                self.selection = target..anchor;
                self.selection_reversed = true;
            } else {
                self.selection = anchor..target;
                self.selection_reversed = false;
            }
        } else {
            self.selection = target..target;
            self.selection_reversed = false;
        }
    }

    pub fn select_word_at(&mut self, byte_offset: usize) {
        if self.text.is_empty() {
            self.selection = 0..0;
            self.selection_reversed = false;
            return;
        }
        let b = clamp_char_boundary(&self.text, byte_offset);
        let probe = if b < self.text.len() {
            b
        } else {
            prev_char_boundary(&self.text, b)
        };
        let Some(ch) = self.text[probe..].chars().next() else {
            return;
        };
        let want_word = is_word_char(ch);
        let mut start = probe;
        while start > 0 {
            let p = prev_char_boundary(&self.text, start);
            if self.text[p..start]
                .chars()
                .next()
                .is_some_and(|c| is_word_char(c) == want_word)
            {
                start = p;
            } else {
                break;
            }
        }
        let mut end = next_char_boundary(&self.text, probe);
        while end < self.text.len() {
            let n = next_char_boundary(&self.text, end);
            if self.text[end..n]
                .chars()
                .next()
                .is_some_and(|c| is_word_char(c) == want_word)
            {
                end = n;
            } else {
                break;
            }
        }
        self.selection = start..end;
        self.selection_reversed = false;
    }

    pub fn move_left(&mut self, by_word: bool, extend: bool) {
        if !extend && !self.selection.is_empty() {
            let s = clamp_char_boundary(&self.text, self.selection.start);
            self.selection = s..s;
            self.selection_reversed = false;
            return;
        }
        let c = self.caret();
        let next = if by_word {
            prev_word_boundary(&self.text, c)
        } else {
            prev_char_boundary(&self.text, c)
        };
        self.set_caret(next, extend);
    }

    pub fn move_right(&mut self, by_word: bool, extend: bool) {
        if !extend && !self.selection.is_empty() {
            let e = clamp_char_boundary(&self.text, self.selection.end);
            self.selection = e..e;
            self.selection_reversed = false;
            return;
        }
        let c = self.caret();
        let next = if by_word {
            next_word_boundary(&self.text, c)
        } else {
            next_char_boundary(&self.text, c)
        };
        self.set_caret(next, extend);
    }

    pub fn insert_str(&mut self, raw: &str) -> bool {
        let clean = sanitize_single_line(raw);
        let r = self.resolve_replace_range(None);
        if clean.is_empty() && r.is_empty() {
            return false;
        }
        self.text.replace_range(r.clone(), &clean);
        let pos = r.start + clean.len();
        self.selection = pos..pos;
        self.selection_reversed = false;
        self.marked = None;
        self.preedit_snapshot = None;
        true
    }

    pub fn backspace(&mut self, to_start: bool, by_word: bool) -> bool {
        if !self.selection.is_empty() {
            let s = clamp_char_boundary(&self.text, self.selection.start);
            let e = clamp_char_boundary(&self.text, self.selection.end).max(s);
            self.text.replace_range(s..e, "");
            self.selection = s..s;
            self.selection_reversed = false;
            self.marked = None;
            self.preedit_snapshot = None;
            return true;
        }
        let c = self.caret();
        if c == 0 {
            return false;
        }
        let start = if to_start {
            0
        } else if by_word {
            prev_word_boundary(&self.text, c)
        } else {
            prev_char_boundary(&self.text, c)
        };
        self.text.replace_range(start..c, "");
        self.selection = start..start;
        self.selection_reversed = false;
        true
    }

    pub fn delete_forward(&mut self, by_word: bool) -> bool {
        if !self.selection.is_empty() {
            return self.backspace(false, false);
        }
        let c = self.caret();
        if c >= self.text.len() {
            return false;
        }
        let end = if by_word {
            next_word_boundary(&self.text, c)
        } else {
            next_char_boundary(&self.text, c)
        };
        self.text.replace_range(c..end, "");
        true
    }

    /// Rolls back uncommitted CJK IME preedit text to the exact state prior to composition (`Esc`).
    pub fn rollback_ime_preedit(&mut self) -> bool {
        if let Some((saved_text, saved_sel, saved_rev)) = self.preedit_snapshot.take() {
            self.text = saved_text;
            self.selection = saved_sel;
            self.selection_reversed = saved_rev;
            self.marked = None;
            return true;
        }
        if let Some(m) = self.marked.take() {
            let s = clamp_char_boundary(&self.text, m.start);
            let e = clamp_char_boundary(&self.text, m.end).max(s);
            self.text.replace_range(s..e, "");
            self.selection = s..s;
            self.selection_reversed = false;
            return true;
        }
        false
    }

    pub fn clear_marked_only(&mut self) {
        self.marked = None;
        self.preedit_snapshot = None;
    }

    pub fn byte_to_utf16(&self, byte_idx: usize) -> usize {
        self.text[..clamp_char_boundary(&self.text, byte_idx)]
            .encode_utf16()
            .count()
    }

    pub fn utf16_to_bytes(&self, r16: &Range<usize>) -> Range<usize> {
        let s = relative_utf16_to_byte(&self.text, r16.start);
        s..relative_utf16_to_byte(&self.text, r16.end).max(s)
    }

    fn resolve_replace_range(&self, range_utf16: Option<Range<usize>>) -> Range<usize> {
        if let Some(r16) = range_utf16 {
            self.utf16_to_bytes(&r16)
        } else if let Some(ref m) = self.marked {
            let s = clamp_char_boundary(&self.text, m.start);
            s..clamp_char_boundary(&self.text, m.end).max(s)
        } else {
            let s = clamp_char_boundary(&self.text, self.selection.start);
            s..clamp_char_boundary(&self.text, self.selection.end).max(s)
        }
    }

    pub fn apply_replace_text(&mut self, range_utf16: Option<Range<usize>>, new_text: &str) {
        let clean = sanitize_single_line(new_text);
        let r = self.resolve_replace_range(range_utf16);
        self.text.replace_range(r.clone(), &clean);
        let pos = r.start + clean.len();
        self.selection = pos..pos;
        self.selection_reversed = false;
        self.marked = None;
        self.preedit_snapshot = None;
    }

    pub fn apply_replace_and_mark(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_utf16: Option<Range<usize>>,
    ) {
        let clean = sanitize_single_line(new_text);
        if clean.is_empty() {
            // An empty marked-text update cancels the composition, not the original selection.
            self.rollback_ime_preedit();
            return;
        }
        if self.marked.is_none() && self.preedit_snapshot.is_none() {
            self.preedit_snapshot = Some((
                self.text.clone(),
                self.selection.clone(),
                self.selection_reversed,
            ));
        }
        let r = self.resolve_replace_range(range_utf16);
        self.text.replace_range(r.clone(), &clean);
        let mark_end = r.start + clean.len();
        self.marked = Some(r.start..mark_end);
        let (sel_s, sel_e) = match new_selected_utf16 {
            Some(s16) => (
                r.start + relative_utf16_to_byte(&clean, s16.start),
                r.start + relative_utf16_to_byte(&clean, s16.end),
            ),
            None => (mark_end, mark_end),
        };
        self.selection = sel_s..sel_e.max(sel_s);
        self.selection_reversed = false;
    }
}

fn sanitize_single_line(raw: &str) -> String {
    raw.chars().filter(|&c| c != '\r' && c != '\n').collect()
}

/// Sub-pixel accurate hit-testing using glyph midpoints (fixes GPUI 0.2.2's last-character
/// snap-to-end quirk in `LineLayout::closest_index_for_x`).
pub fn exact_byte_for_x(shaped: &ShapedLine, text: &str, x: Pixels) -> usize {
    if text.is_empty() || x <= px(0.0) {
        return 0;
    }
    if x >= shaped.width {
        return text.len();
    }
    let Some(raw_idx) = shaped.index_for_x(x) else {
        return text.len();
    };
    let start_idx = clamp_char_boundary(text, raw_idx);
    let Some(ch) = text[start_idx..].chars().next() else {
        return text.len();
    };
    let end_idx = start_idx + ch.len_utf8();
    if (x - shaped.x_for_index(start_idx)) <= (shaped.x_for_index(end_idx) - x) {
        start_idx
    } else {
        end_idx
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_input_state_supports_cjk_ime_commit_and_esc_rollback() {
        let mut st = TextInputState::new("Auth Refactor ");
        st.apply_replace_and_mark(None, "jianquan", None);
        assert_eq!(st.text, "Auth Refactor jianquan");
        assert!(st.marked.is_some());
        assert!(st.rollback_ime_preedit());
        assert_eq!(st.text, "Auth Refactor ");
        assert!(st.marked.is_none());
        st.apply_replace_and_mark(None, "jq", None);
        st.apply_replace_text(None, "鉴权重构");
        assert_eq!(st.text, "Auth Refactor 鉴权重构");
        assert!(st.marked.is_none());
    }

    #[test]
    fn text_input_state_selection_word_nav_and_delete() {
        let mut st = TextInputState::new("alpha beta_1 gamma");
        st.move_left(true, true);
        assert_eq!(st.selected_text(), "gamma");
        assert!(st.backspace(false, false));
        assert_eq!(st.text, "alpha beta_1 ");
        st.select_word_at(7);
        assert_eq!(st.selected_text(), "beta_1");
    }
}
