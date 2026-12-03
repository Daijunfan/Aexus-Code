use std::ops::Range;

use super::TextBuffer;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WordCharClass {
    Newline,
    Whitespace,
    Ident,
    Cjk,
    Punct,
}

#[inline]
fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0xFF66..=0xFF9F
            | 0x20000..=0x2EBFF
            | 0x30000..=0x323AF
    )
}

#[inline]
pub(super) fn classify_word_char(ch: char) -> WordCharClass {
    if ch == '\n' || ch == '\r' {
        WordCharClass::Newline
    } else if ch.is_whitespace() {
        WordCharClass::Whitespace
    } else if is_cjk_char(ch) {
        WordCharClass::Cjk
    } else if ch.is_alphanumeric() || ch == '_' || ch == '$' {
        WordCharClass::Ident
    } else {
        WordCharClass::Punct
    }
}

impl TextBuffer {
    /// Clamp any byte offset to the nearest valid UTF-8 character boundary `<= byte_offset`
    /// (and `<= len_bytes()`).
    pub fn clamp_char_boundary(&self, byte_offset: usize) -> usize {
        let len = self.rope.len_bytes();
        if byte_offset >= len {
            return len;
        }
        let ch = self.rope.byte_to_char(byte_offset);
        self.rope.char_to_byte(ch)
    }

    /// Convert a UTF-8 byte offset into a UTF-16 code unit offset.
    pub fn byte_to_utf16(&self, byte_offset: usize) -> usize {
        let b = self.clamp_char_boundary(byte_offset);
        let ch = self.rope.byte_to_char(b);
        self.rope.char_to_utf16_cu(ch)
    }

    /// Convert a UTF-16 code unit offset into a valid UTF-8 byte offset.
    pub fn utf16_to_byte(&self, utf16_offset: usize) -> usize {
        let clamped = utf16_offset.min(self.rope.len_utf16_cu());
        let ch = self.rope.utf16_cu_to_char(clamped);
        self.rope.char_to_byte(ch)
    }

    /// Convert a UTF-8 byte offset into `(line, char_col)` (0-based).
    pub fn byte_to_line_col(&self, byte_offset: usize) -> (usize, usize) {
        let b = self.clamp_char_boundary(byte_offset);
        let line = self.rope.byte_to_line(b);
        let line_start_char = self.rope.line_to_char(line);
        let ch = self.rope.byte_to_char(b);
        (line, ch.saturating_sub(line_start_char))
    }

    /// Convert `(line, char_col)` (0-based) into a valid UTF-8 byte offset.
    /// Out-of-bounds lines and columns are clamped to the line's text length (excluding `\n`).
    pub fn line_col_to_byte(&self, line: usize, col: usize) -> usize {
        let max_line = self.rope.len_lines().saturating_sub(1);
        let line = line.min(max_line);
        let line_start_byte = self.rope.line_to_byte(line);
        let slice = self.rope.line(line);
        let mut text_chars = slice.len_chars();
        if text_chars > 0 && slice.char(text_chars - 1) == '\n' {
            text_chars -= 1;
        }
        let clamped_col = col.min(text_chars);
        line_start_byte + slice.char_to_byte(clamped_col)
    }

    /// Convert a UTF-8 byte offset into `(line, utf16_col)` (0-based).
    pub fn byte_to_line_utf16(&self, byte_offset: usize) -> (usize, usize) {
        let b = self.clamp_char_boundary(byte_offset);
        let line = self.rope.byte_to_line(b);
        let line_start_byte = self.rope.line_to_byte(line);
        let slice = self.rope.line(line);
        let rel_char = slice.byte_to_char(b.saturating_sub(line_start_byte));
        (line, slice.char_to_utf16_cu(rel_char))
    }

    /// Convert `(line, utf16_col)` (0-based) into a valid UTF-8 byte offset.
    /// Out-of-bounds lines and columns are clamped to the line's UTF-16 length (excluding `\n`).
    pub fn line_utf16_to_byte(&self, line: usize, utf16_col: usize) -> usize {
        let max_line = self.rope.len_lines().saturating_sub(1);
        let line = line.min(max_line);
        let line_start_byte = self.rope.line_to_byte(line);
        let slice = self.rope.line(line);
        let mut text_utf16 = slice.len_utf16_cu();
        let total_chars = slice.len_chars();
        if total_chars > 0 && slice.char(total_chars - 1) == '\n' {
            text_utf16 = text_utf16.saturating_sub(1);
        }
        let clamped_utf16 = utf16_col.min(text_utf16);
        let rel_char = slice.utf16_cu_to_char(clamped_utf16);
        line_start_byte + slice.char_to_byte(rel_char)
    }

    /// Return the number of leading ASCII horizontal whitespace bytes (`' '` or `'\t'`) on `line`.
    pub fn line_indent_bytes(&self, line: usize) -> usize {
        if line >= self.rope.len_lines() {
            return 0;
        }
        let slice = self.rope.line(line);
        let mut count = 0usize;
        for ch in slice.chars() {
            if ch == ' ' || ch == '\t' {
                count += 1;
            } else {
                break;
            }
        }
        count
    }

    /// Return the UTF-8 byte range of the word at `byte_offset` (for double-click word selection
    /// and `⌘D` word expansion), distinguishing ASCII identifiers, CJK runs, whitespace, and punctuation.
    pub fn word_range_at(&self, byte_offset: usize) -> Range<usize> {
        let len_chars = self.rope.len_chars();
        if len_chars == 0 {
            return 0..0;
        }
        let b = self.clamp_char_boundary(byte_offset);
        let mut ch_idx = self.rope.byte_to_char(b);
        if ch_idx >= len_chars {
            ch_idx = len_chars - 1;
        }
        let target_ch = self.rope.char(ch_idx);
        if target_ch == '\n' {
            if ch_idx > 0 && self.rope.char(ch_idx - 1) != '\n' {
                ch_idx -= 1;
            } else {
                let nb = self.rope.char_to_byte(ch_idx);
                return nb..nb;
            }
        }
        let cls = classify_word_char(self.rope.char(ch_idx));
        let mut start_ch = ch_idx;
        for prev_ch in self.rope.chars_at(ch_idx).reversed() {
            if classify_word_char(prev_ch) == cls {
                start_ch -= 1;
            } else {
                break;
            }
        }
        let mut end_ch = ch_idx + 1;
        for next_ch in self.rope.chars_at(ch_idx + 1) {
            if classify_word_char(next_ch) == cls {
                end_ch += 1;
            } else {
                break;
            }
        }
        self.rope.char_to_byte(start_ch)..self.rope.char_to_byte(end_ch)
    }

    /// Find the previous VS Code word boundary (`Option+Left`) in UTF-8 byte coordinates.
    pub fn prev_word_boundary(&self, byte_offset: usize) -> usize {
        let b = self.clamp_char_boundary(byte_offset);
        let mut ch_idx = self.rope.byte_to_char(b);
        if ch_idx == 0 {
            return 0;
        }
        let mut rev = self.rope.chars_at(ch_idx).reversed();
        let Some(first_prev) = rev.next() else {
            return 0;
        };
        if first_prev == '\n' {
            return self.rope.char_to_byte(ch_idx - 1);
        }
        let mut cur = Some(first_prev);
        while let Some(prev) = cur {
            if prev != '\n' && prev.is_whitespace() {
                ch_idx -= 1;
                cur = rev.next();
            } else {
                break;
            }
        }
        let Some(word_ch) = cur else {
            return self.rope.char_to_byte(ch_idx);
        };
        if word_ch == '\n' {
            return self.rope.char_to_byte(ch_idx);
        }
        let cls = classify_word_char(word_ch);
        ch_idx -= 1;
        for prev in rev {
            if classify_word_char(prev) == cls {
                ch_idx -= 1;
            } else {
                break;
            }
        }
        self.rope.char_to_byte(ch_idx)
    }

    /// Find the next VS Code word boundary (`Option+Right`) in UTF-8 byte coordinates.
    pub fn next_word_boundary(&self, byte_offset: usize) -> usize {
        let len_chars = self.rope.len_chars();
        let b = self.clamp_char_boundary(byte_offset);
        let mut ch_idx = self.rope.byte_to_char(b);
        if ch_idx >= len_chars {
            return self.rope.len_bytes();
        }
        let mut iter = self.rope.chars_at(ch_idx);
        let Some(first) = iter.next() else {
            return self.rope.len_bytes();
        };
        if first == '\n' {
            return self.rope.char_to_byte(ch_idx + 1);
        }
        let mut cur = Some(first);
        while let Some(c) = cur {
            if c != '\n' && c.is_whitespace() {
                ch_idx += 1;
                cur = iter.next();
            } else {
                break;
            }
        }
        let Some(word_ch) = cur else {
            return self.rope.char_to_byte(ch_idx);
        };
        if word_ch == '\n' {
            return self.rope.char_to_byte(ch_idx);
        }
        let cls = classify_word_char(word_ch);
        ch_idx += 1;
        for c in iter {
            if classify_word_char(c) == cls {
                ch_idx += 1;
            } else {
                break;
            }
        }
        self.rope.char_to_byte(ch_idx)
    }
}
