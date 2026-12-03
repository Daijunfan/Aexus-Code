//! Pure CJK IME, UTF-16/UTF-8 selection state, multi-cursor selection normalization,
//! and visual Tab-stop column mapping for the GPUI code editor.
//!
//! Tracks caret/selection in UTF-8 byte coordinates (always char-boundary clamped via
//! `aexus_doc::TextBuffer`) and active IME marked/preedit composition range so macOS
//! Chinese Pinyin / Japanese / Korean input methods render underlined composition text
//! and position the native candidate window with zero pixel drift.

use std::borrow::Cow;
use std::ops::Range;

use aexus_doc::TextBuffer;

/// Standard visual tab stop width in columns.
pub const TAB_STOP_COLS: usize = 4;

/// Additional cursor/selection entry for VS Code `Cmd+D` multi-cursor editing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecondarySelection {
    pub range: Range<usize>,
    pub reversed: bool,
}

impl SecondarySelection {
    #[inline]
    pub fn caret_byte(&self) -> usize {
        if self.reversed {
            self.range.start
        } else {
            self.range.end
        }
    }

    #[inline]
    pub fn anchor_byte(&self) -> usize {
        if self.reversed {
            self.range.end
        } else {
            self.range.start
        }
    }
}

/// Caret, selection, and IME preedit/marked range state for `EditorView`.
#[derive(Debug, Clone, Default)]
pub struct EditorImeState {
    /// Selected byte range in the active `TextBuffer` (`start == end` for a collapsed caret).
    pub selected_bytes: Range<usize>,
    /// Whether the selection anchor is at the end (reversed selection).
    pub selection_reversed: bool,
    /// Active IME marked/preedit byte range in the buffer (when composing CJK Pinyin, etc.).
    pub marked_bytes: Option<Range<usize>>,
}

impl EditorImeState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Clamps selection and marked ranges to valid UTF-8 character boundaries of `buf`.
    pub fn clamp_to_buffer(&mut self, buf: &TextBuffer) {
        let start = buf.clamp_char_boundary(self.selected_bytes.start);
        let end = buf.clamp_char_boundary(self.selected_bytes.end).max(start);
        self.selected_bytes = start..end;

        if let Some(marked) = &self.marked_bytes {
            let ms = buf.clamp_char_boundary(marked.start);
            let me = buf.clamp_char_boundary(marked.end).max(ms);
            if ms < me {
                self.marked_bytes = Some(ms..me);
            } else {
                self.marked_bytes = None;
            }
        }
    }

    /// Returns the active caret byte offset.
    pub fn caret_byte(&self) -> usize {
        if self.selection_reversed {
            self.selected_bytes.start
        } else {
            self.selected_bytes.end
        }
    }

    /// Returns the selection anchor byte offset.
    pub fn anchor_byte(&self) -> usize {
        if self.selection_reversed {
            self.selected_bytes.end
        } else {
            self.selected_bytes.start
        }
    }

    /// Collapses selection to a single byte offset.
    pub fn set_caret(&mut self, byte_offset: usize) {
        self.selected_bytes = byte_offset..byte_offset;
        self.selection_reversed = false;
    }

    /// Converts a UTF-16 range from GPUI `EntityInputHandler` into a valid UTF-8 byte range.
    pub fn utf16_range_to_bytes(buf: &TextBuffer, range_utf16: Range<usize>) -> Range<usize> {
        let start = buf.utf16_to_byte(range_utf16.start);
        let end = buf.utf16_to_byte(range_utf16.end).max(start);
        start..end
    }

    /// Converts a UTF-8 byte range into a UTF-16 range for GPUI `EntityInputHandler`.
    pub fn bytes_to_utf16_range(buf: &TextBuffer, byte_range: Range<usize>) -> Range<usize> {
        let start = buf.byte_to_utf16(byte_range.start);
        let end = buf.byte_to_utf16(byte_range.end).max(start);
        start..end
    }

    /// Resolves the replacement byte range for `replace_text_in_range` / `replace_and_mark_text_in_range`:
    /// 1. Explicit UTF-16 `range_utf16` if provided
    /// 2. Else active `marked_bytes` if composing
    /// 3. Else current `selected_bytes`
    pub fn resolve_replace_byte_range(
        &self,
        buf: &TextBuffer,
        range_utf16: Option<Range<usize>>,
    ) -> Range<usize> {
        if let Some(r16) = range_utf16 {
            Self::utf16_range_to_bytes(buf, r16)
        } else if let Some(marked) = &self.marked_bytes {
            let s = buf.clamp_char_boundary(marked.start);
            let e = buf.clamp_char_boundary(marked.end).max(s);
            s..e
        } else {
            let s = buf.clamp_char_boundary(self.selected_bytes.start);
            let e = buf.clamp_char_boundary(self.selected_bytes.end).max(s);
            s..e
        }
    }
}

/// Converts a UTF-16 offset relative to `text` into a UTF-8 byte offset within `text`.
pub fn relative_utf16_to_byte(text: &str, utf16_offset: usize) -> usize {
    let mut cu = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        if cu >= utf16_offset {
            return byte_idx;
        }
        cu += ch.len_utf16();
    }
    text.len()
}

/// Converts a UTF-8 byte offset within `text` into a UTF-16 code-unit offset.
pub fn relative_byte_to_utf16(text: &str, byte_offset: usize) -> usize {
    let clamped = byte_offset.min(text.len());
    let mut cu = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        if byte_idx >= clamped {
            break;
        }
        cu += ch.len_utf16();
    }
    cu
}

/// Returns the previous UTF-8 character boundary strictly before `byte_idx` (or `0`).
pub fn prev_char_boundary(s: &str, byte_idx: usize) -> usize {
    let mut clamped = byte_idx.min(s.len());
    while clamped > 0 && !s.is_char_boundary(clamped) {
        clamped -= 1;
    }
    s[..clamped]
        .char_indices()
        .next_back()
        .map(|(i, _)| i)
        .unwrap_or(0)
}

/// Returns the next UTF-8 character boundary strictly after `byte_idx` (or `s.len()`).
pub fn next_char_boundary(s: &str, byte_idx: usize) -> usize {
    let mut clamped = byte_idx.min(s.len());
    while clamped > 0 && !s.is_char_boundary(clamped) {
        clamped -= 1;
    }
    if clamped >= s.len() {
        return s.len();
    }
    s[clamped..]
        .chars()
        .next()
        .map(|c| clamped + c.len_utf8())
        .unwrap_or(s.len())
}

/// Returns the start byte offset of the previous word strictly before `byte_idx`.
pub fn prev_word_boundary(s: &str, byte_idx: usize) -> usize {
    let mut clamped = byte_idx.min(s.len());
    while clamped > 0 && !s.is_char_boundary(clamped) {
        clamped -= 1;
    }
    let mut chars: Vec<(usize, char)> = s[..clamped].char_indices().collect();
    while let Some(&(_, c)) = chars.last() {
        if c.is_alphanumeric() {
            break;
        }
        chars.pop();
    }
    while let Some(&(_, c)) = chars.last() {
        if !c.is_alphanumeric() && c != '_' && c != '-' {
            break;
        }
        chars.pop();
    }
    chars.last().map(|&(i, c)| i + c.len_utf8()).unwrap_or(0)
}

/// Returns the end byte offset of the next word strictly after `byte_idx`.
pub fn next_word_boundary(s: &str, byte_idx: usize) -> usize {
    let mut clamped = byte_idx.min(s.len());
    while clamped > 0 && !s.is_char_boundary(clamped) {
        clamped -= 1;
    }
    let mut iter = s[clamped..].char_indices().peekable();
    while let Some(&(_, c)) = iter.peek() {
        if c.is_alphanumeric() {
            break;
        }
        iter.next();
    }
    while let Some(&(_, c)) = iter.peek() {
        if !c.is_alphanumeric() && c != '_' && c != '-' {
            break;
        }
        iter.next();
    }
    iter.peek().map(|&(off, _)| clamped + off).unwrap_or(s.len())
}

/// Returns the monospace terminal/editor column width (`0`, `1`, or `2`) of `ch`:
/// - `2` for East Asian Wide / Fullwidth ideographs, Kana, Hangul, CJK punctuation, and Emoji;
/// - `0` for zero-width joiners, variation selectors, and combining diacritical marks;
/// - `1` for ASCII and single-width non-ASCII characters (e.g. `•`, `→`, `é`, `λ`, `—`, `…`).
#[inline]
pub(crate) fn char_display_width(ch: char) -> usize {
    if ch.is_ascii() {
        return usize::from(!ch.is_ascii_control());
    }
    let cp = ch as u32;
    // Zero-width formatters, variation selectors, and combining marks
    if matches!(
        cp,
        0x00AD
            | 0x0300..=0x036F
            | 0x0483..=0x0489
            | 0x0591..=0x05BD
            | 0x05BF
            | 0x05C1..=0x05C2
            | 0x05C4..=0x05C5
            | 0x05C7
            | 0x0610..=0x061A
            | 0x064B..=0x065F
            | 0x0670
            | 0x06D6..=0x06DC
            | 0x06DF..=0x06E4
            | 0x06E7..=0x06E8
            | 0x06EA..=0x06ED
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x206F
            | 0x20D0..=0x20FF
            | 0xFE00..=0xFE0F
            | 0xFE20..=0xFE2F
            | 0xFEFF
    ) {
        return 0;
    }
    // UAX #11 East Asian Wide (W), Fullwidth (F), and Emoji presentation code points
    if matches!(
        cp,
        0x1100..=0x115F
            | 0x231A..=0x231B
            | 0x2329..=0x232A
            | 0x23E9..=0x23FA
            | 0x25FD..=0x25FE
            | 0x2614..=0x2615
            | 0x2648..=0x2653
            | 0x267F
            | 0x2693
            | 0x26A1
            | 0x26AA..=0x26AB
            | 0x26BD..=0x26BE
            | 0x26C4..=0x26C5
            | 0x26CE
            | 0x26D4
            | 0x26EA
            | 0x26F2..=0x26FA
            | 0x26FD
            | 0x2705
            | 0x270A..=0x270B
            | 0x2728
            | 0x274C
            | 0x274E
            | 0x2753..=0x2757
            | 0x2795..=0x2797
            | 0x27B0
            | 0x27BF
            | 0x2B1B..=0x2B1C
            | 0x2B50
            | 0x2B55
            | 0x2E80..=0x303E
            | 0x3040..=0x3247
            | 0x3250..=0x4DBF
            | 0x4E00..=0xA4CF
            | 0xA960..=0xA97C
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6F
            | 0xFF01..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x1F004
            | 0x1F0CF
            | 0x1F18E
            | 0x1F191..=0x1F19A
            | 0x1F1E6..=0x1F2FF
            | 0x1F300..=0x1F64F
            | 0x1F680..=0x1F6FF
            | 0x1F900..=0x1FAFF
            | 0x20000..=0x2FFFD
            | 0x30000..=0x3FFFD
    ) {
        2
    } else {
        1
    }
}

/// Bidirectional byte mapping between a raw line (potentially containing `\t` tabs) and its
/// visually expanded display string (with tabs expanded to `TAB_STOP_COLS`-aligned spaces).
///
/// Fast-path: when a line has no `\t` characters, zero heap allocation is performed for the
/// mapping tables (`raw_to_vis` is empty and acts as the identity map).
#[derive(Debug, Clone)]
pub struct VisualTabMap {
    /// Empty when the raw line contains no `\t` (identity mapping).
    /// Otherwise `raw_to_vis.len() == raw_len + 1`, mapping raw byte index -> visual byte index.
    raw_to_vis: Vec<usize>,
    /// Empty when the raw line contains no `\t`.
    /// Otherwise `vis_to_raw.len() == vis_len + 1`, mapping visual byte index -> nearest raw byte index.
    vis_to_raw: Vec<usize>,
    raw_len: usize,
    vis_len: usize,
}

impl VisualTabMap {
    /// Expands `\t` characters in `raw_line` to `TAB_STOP_COLS`-aligned spaces and builds
    /// exact byte-offset translation tables when tabs are present.
    pub fn expand_line(raw_line: &str) -> (Cow<'_, str>, Self) {
        if !raw_line.contains('\t') {
            let len = raw_line.len();
            return (
                Cow::Borrowed(raw_line),
                Self {
                    raw_to_vis: Vec::new(),
                    vis_to_raw: Vec::new(),
                    raw_len: len,
                    vis_len: len,
                },
            );
        }

        let raw_len = raw_line.len();
        let mut expanded = String::with_capacity(raw_len + 16);
        let mut raw_to_vis = vec![0usize; raw_len + 1];
        let mut vis_to_raw = Vec::with_capacity(raw_len + 17);
        let mut vis_col = 0usize;

        for (raw_idx, ch) in raw_line.char_indices() {
            let vis_start = expanded.len();
            let ch_raw_len = ch.len_utf8();
            for b in 0..ch_raw_len {
                raw_to_vis[raw_idx + b] = vis_start;
            }

            if ch == '\t' {
                let spaces = TAB_STOP_COLS - (vis_col % TAB_STOP_COLS);
                let mid = spaces / 2;
                for s in 0..spaces {
                    expanded.push(' ');
                    vis_to_raw.push(if s <= mid {
                        raw_idx
                    } else {
                        raw_idx + ch_raw_len
                    });
                }
                vis_col += spaces;
            } else {
                expanded.push(ch);
                for b in 0..ch_raw_len {
                    vis_to_raw.push(raw_idx + b);
                }
                vis_col += char_display_width(ch);
            }
        }

        let vis_len = expanded.len();
        raw_to_vis[raw_len] = vis_len;
        vis_to_raw.push(raw_len);

        (
            Cow::Owned(expanded),
            Self {
                raw_to_vis,
                vis_to_raw,
                raw_len,
                vis_len,
            },
        )
    }

    #[inline]
    pub fn has_tabs(&self) -> bool {
        !self.raw_to_vis.is_empty()
    }

    #[inline]
    pub fn raw_to_visual(&self, raw_byte: usize) -> usize {
        let clamped = raw_byte.min(self.raw_len);
        if self.raw_to_vis.is_empty() {
            clamped
        } else {
            self.raw_to_vis[clamped]
        }
    }

    #[inline]
    pub fn visual_to_raw(&self, vis_byte: usize) -> usize {
        let clamped = vis_byte.min(self.vis_len);
        if self.vis_to_raw.is_empty() {
            clamped
        } else {
            self.vis_to_raw[clamped]
        }
    }
}

/// Merges overlapping or duplicate secondary selections and removes any that overlap `primary`.
pub fn normalize_secondary_selections(
    primary: &Range<usize>,
    extras: &mut Vec<SecondarySelection>,
) {
    if extras.is_empty() {
        return;
    }
    extras.sort_by_key(|s| (s.range.start, s.range.end));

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

    let mut merged: Vec<SecondarySelection> = Vec::with_capacity(extras.len());
    for sel in extras.drain(..) {
        if overlaps(&sel.range, primary) {
            continue;
        }
        if let Some(last) = merged.last_mut()
            && overlaps(&last.range, &sel.range)
        {
            last.range = last.range.start.min(sel.range.start)..last.range.end.max(sel.range.end);
            continue;
        }
        merged.push(sel);
    }
    *extras = merged;
}

#[cfg(test)]
mod tests {
    use super::*;
    use aexus_contract::{DocumentId, ResourceId};

    #[test]
    fn cjk_utf16_roundtrip_and_marked_range() {
        let mut buf = TextBuffer::from_content(
            DocumentId::generate(),
            ResourceId::local("/tmp/ime_test.rs"),
            "let msg = \"你好世界\";\n",
        );
        let mut ime = EditorImeState::new();
        // Place caret after "你好"
        let pos_after_nihao = "let msg = \"你好".len();
        ime.set_caret(pos_after_nihao);

        // Simulate IME composition "shijie" at caret
        let replace = ime.resolve_replace_byte_range(&buf, None);
        assert_eq!(replace, pos_after_nihao..pos_after_nihao);
        buf.replace_range(replace.clone(), "shijie");
        ime.marked_bytes = Some(replace.start..(replace.start + "shijie".len()));
        ime.set_caret(replace.start + "shijie".len());

        // Commit "中文" replacing marked range
        let commit_range = ime.resolve_replace_byte_range(&buf, None);
        assert_eq!(commit_range, pos_after_nihao..(pos_after_nihao + 6));
        buf.replace_range(commit_range.clone(), "中文");
        ime.marked_bytes = None;
        ime.set_caret(commit_range.start + "中文".len());

        let u16_range = EditorImeState::bytes_to_utf16_range(&buf, ime.selected_bytes.clone());
        let back = EditorImeState::utf16_range_to_bytes(&buf, u16_range);
        assert_eq!(back, ime.selected_bytes);
        assert!(buf.text().contains("你好中文世界"));
    }

    #[test]
    fn visual_tab_map_expands_tabs_and_maps_bytes_bidirectionally() {
        let (no_tab, map0) = VisualTabMap::expand_line("fn main() {}");
        assert!(matches!(no_tab, Cow::Borrowed(_)));
        assert!(!map0.has_tabs());
        assert_eq!(map0.raw_to_visual(5), 5);
        assert_eq!(map0.visual_to_raw(5), 5);

        let (with_tab, map1) = VisualTabMap::expand_line("\tlet\tx = 1;");
        assert_eq!(with_tab.as_ref(), "    let x = 1;");
        assert!(map1.has_tabs());
        // Raw 0 ('\t') -> visual 0; raw 1 ('l') -> visual 4
        assert_eq!(map1.raw_to_visual(0), 0);
        assert_eq!(map1.raw_to_visual(1), 4);
        // Raw 4 ('\t' at col 7 -> 1 space to col 8) -> visual 7; raw 5 ('x') -> visual 8
        assert_eq!(map1.raw_to_visual(4), 7);
        assert_eq!(map1.raw_to_visual(5), 8);
        assert_eq!(map1.visual_to_raw(0), 0);
        assert_eq!(map1.visual_to_raw(4), 1);
        assert_eq!(map1.visual_to_raw(8), 5);
    }

    #[test]
    fn secondary_selections_dedup_and_exclude_primary_overlap() {
        let primary = 10..15;
        let mut extras = vec![
            SecondarySelection {
                range: 20..25,
                reversed: false,
            },
            SecondarySelection {
                range: 2..5,
                reversed: false,
            },
            SecondarySelection {
                range: 12..16, // overlaps primary -> dropped
                reversed: false,
            },
            SecondarySelection {
                range: 23..28, // overlaps 20..25 -> merged to 20..28
                reversed: false,
            },
        ];
        normalize_secondary_selections(&primary, &mut extras);
        assert_eq!(extras.len(), 2);
        assert_eq!(extras[0].range, 2..5);
        assert_eq!(extras[1].range, 20..28);
    }

    #[test]
    fn relative_utf16_and_byte_helpers_roundtrip_emoji_and_cjk() {
        let sample = "A😀你好B";
        for (byte_idx, _) in sample.char_indices() {
            let u16_idx = relative_byte_to_utf16(sample, byte_idx);
            assert_eq!(relative_utf16_to_byte(sample, u16_idx), byte_idx);
        }
        let total_u16 = relative_byte_to_utf16(sample, sample.len());
        assert_eq!(relative_utf16_to_byte(sample, total_u16), sample.len());
    }

    #[test]
    fn visual_tab_map_distinguishes_single_width_unicode_and_wide_cjk_emoji() {
        // Single-width non-ASCII (`•`, `→`, `é`, `λ`) are 1 column each -> 4 columns total before `\t`,
        // so `\t` at column 4 expands to 4 spaces (to column 8).
        let (vis_narrow, _) = VisualTabMap::expand_line("•→éλ\tx");
        assert_eq!(vis_narrow.as_ref(), "•→éλ    x");

        // Single `•` (col 1) + `\t` -> 3 spaces to reach column 4.
        let (vis_bullet, _) = VisualTabMap::expand_line("•\tx");
        assert_eq!(vis_bullet.as_ref(), "•   x");

        // Wide CJK (`你` = 2 cols) + `\t` -> 2 spaces to reach column 4.
        let (vis_cjk, _) = VisualTabMap::expand_line("你\tx");
        assert_eq!(vis_cjk.as_ref(), "你  x");

        // Wide Emoji (`😀` = 2 cols) + Fullwidth (`！` = 2 cols) = 4 cols -> `\t` expands to 4 spaces.
        let (vis_emoji, _) = VisualTabMap::expand_line("😀！\tx");
        assert_eq!(vis_emoji.as_ref(), "😀！    x");
    }
}
