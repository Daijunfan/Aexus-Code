//! Pure CJK IME & UTF-16/UTF-8 selection state for the GPUI code editor.
//!
//! Tracks caret/selection in UTF-8 byte coordinates (always char-boundary clamped via
//! `aexus_doc::TextBuffer`) and active IME marked/preedit composition range so macOS
//! Chinese Pinyin / Japanese / Korean input methods render underlined composition text
//! and position the native candidate window accurately.

use std::ops::Range;

use aexus_doc::TextBuffer;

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

        // Commit "世界" replacing marked range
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
}
