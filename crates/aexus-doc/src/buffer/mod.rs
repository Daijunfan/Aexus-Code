mod bracket;
mod hash;
mod nav;
pub mod search;
mod undo;

use std::borrow::Cow;
use std::ops::Range;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use aexus_contract::{DocRevision, DocumentId, LineEnding, ResourceId};
use ropey::Rope;
use tree_sitter::{InputEdit, Point};

use crate::RasterImageFormat;
use crate::error::DocError;
use crate::highlight::SyntaxLanguage;

pub use hash::{content_hash_64, detect_line_ending, rope_content_hash_64};
use hash::normalize_newlines;
pub use search::{
    FindOptions, find_all_matches_in_rope, find_next_in_rope, find_prev_in_rope,
};
pub(crate) use undo::CoalesceState;
pub use undo::{DEFAULT_UNDO_COALESCE_WINDOW_MS, EditOp, UndoGroup, UndoStack};

/// UTF-8 Byte Order Mark (`\u{FEFF}`).
pub const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";

/// Maximum buffer byte size for eager/inline FNV-1a snapshot hash comparison on open (2 MiB).
const MAX_INLINE_HASH_BYTES: usize = 2 * 1024 * 1024;

/// Maximum buffer byte size for recording persisted snapshot hashes on save (16 MiB).
const MAX_SAVE_HASH_BYTES: usize = 16 * 1024 * 1024;

#[inline]
fn rope_byte_to_ts_point(rope: &Rope, byte_offset: usize) -> Point {
    let clamped = byte_offset.min(rope.len_bytes());
    let row = rope.byte_to_line(clamped);
    let line_start = rope.line_to_byte(row);
    Point::new(row, clamped.saturating_sub(line_start))
}

/// Single source-of-truth writable text buffer backed by `ropey::Rope`.
///
/// Internally stores normalized `\n` line endings (with UTF-8 BOM stripped) so
/// byte/UTF-16/line-column math, `tree-sitter` byte offsets, and `imara-diff`
/// line indices are 100% consistent. Original `LineEnding` (`Lf` / `CrLf`) and
/// UTF-8 BOM are preserved and faithfully re-applied on `to_disk_bytes()`.
#[derive(Debug)]
pub struct TextBuffer {
    id: DocumentId,
    resource: ResourceId,
    image_format: Option<RasterImageFormat>,
    pub(super) rope: Rope,
    revision: DocRevision,
    saved_revision: DocRevision,
    saved_len_bytes: usize,
    saved_rope_hash: Option<u64>,
    saved_line_ending: LineEnding,
    saved_has_bom: bool,
    dirty: bool,
    line_ending: LineEnding,
    has_bom: bool,
    language_id: Option<String>,
    disk_mtime_ms: Option<u64>,
    disk_hash: Option<u64>,
    undo_stack: UndoStack,
    store_change_gen: Option<Arc<AtomicU64>>,
}

impl Clone for TextBuffer {
    fn clone(&self) -> Self {
        Self {
            id: self.id.clone(),
            resource: self.resource.clone(),
            image_format: self.image_format,
            rope: self.rope.clone(),
            revision: self.revision,
            saved_revision: self.saved_revision,
            saved_len_bytes: self.saved_len_bytes,
            saved_rope_hash: self.saved_rope_hash,
            saved_line_ending: self.saved_line_ending,
            saved_has_bom: self.saved_has_bom,
            dirty: self.dirty,
            line_ending: self.line_ending,
            has_bom: self.has_bom,
            language_id: self.language_id.clone(),
            disk_mtime_ms: self.disk_mtime_ms,
            disk_hash: self.disk_hash,
            undo_stack: self.undo_stack.clone(),
            store_change_gen: None,
        }
    }
}

impl TextBuffer {
    pub(crate) fn for_image(id: DocumentId, resource: ResourceId, format: RasterImageFormat) -> Self {
        let mut buffer = Self::from_content(id, resource, "");
        buffer.image_format = Some(format);
        buffer
    }

    pub fn image_format(&self) -> Option<RasterImageFormat> {
        self.image_format
    }

    /// Create a new `TextBuffer` from a UTF-8 string (e.g., remote SSH file or in-memory test).
    pub fn from_content(id: DocumentId, resource: ResourceId, content: &str) -> Self {
        let (has_bom, stripped) = match content.strip_prefix('\u{FEFF}') {
            Some(rest) => (true, rest),
            None => (false, content),
        };
        let line_ending = detect_line_ending(stripped);
        let normalized = normalize_newlines(stripped);
        let rope = Rope::from_str(&normalized);
        let saved_len_bytes = rope.len_bytes();
        let saved_rope_hash =
            (saved_len_bytes <= MAX_INLINE_HASH_BYTES).then(|| rope_content_hash_64(&rope));
        let language_id = crate::highlight::detect_language_id(&resource.path).map(ToOwned::to_owned);

        Self {
            id,
            resource,
            image_format: None,
            rope,
            revision: DocRevision::new(1),
            saved_revision: DocRevision::new(1),
            saved_len_bytes,
            saved_rope_hash,
            saved_line_ending: line_ending,
            saved_has_bom: has_bom,
            dirty: false,
            line_ending,
            has_bom,
            language_id,
            disk_mtime_ms: None,
            disk_hash: None,
            undo_stack: UndoStack::new(),
            store_change_gen: None,
        }
    }

    /// Create a new `TextBuffer` from raw on-disk UTF-8 bytes, recording `disk_mtime_ms` and `disk_hash`.
    pub fn from_disk_bytes(
        id: DocumentId,
        resource: ResourceId,
        raw_bytes: &[u8],
        disk_mtime_ms: Option<u64>,
    ) -> Result<Self, std::string::FromUtf8Error> {
        let disk_hash = content_hash_64(raw_bytes);
        let (has_bom, body_bytes) = if raw_bytes.starts_with(UTF8_BOM) {
            (true, &raw_bytes[UTF8_BOM.len()..])
        } else {
            (false, raw_bytes)
        };
        let decoded = match std::str::from_utf8(body_bytes) {
            Ok(s) => s,
            Err(_) => return Err(String::from_utf8(body_bytes.to_vec()).unwrap_err()),
        };
        let has_cr = decoded.contains('\r');
        let line_ending = if has_cr && decoded.contains("\r\n") {
            LineEnding::CrLf
        } else {
            LineEnding::Lf
        };
        let normalized = if has_cr {
            normalize_newlines(decoded)
        } else {
            Cow::Borrowed(decoded)
        };
        let rope = Rope::from_str(&normalized);
        let saved_len_bytes = rope.len_bytes();
        let saved_rope_hash = if saved_len_bytes > MAX_INLINE_HASH_BYTES {
            None
        } else if !has_bom && !has_cr {
            Some(disk_hash)
        } else {
            Some(rope_content_hash_64(&rope))
        };
        let language_id = crate::highlight::detect_language_id(&resource.path).map(ToOwned::to_owned);

        Ok(Self {
            id,
            resource,
            image_format: None,
            rope,
            revision: DocRevision::new(1),
            saved_revision: DocRevision::new(1),
            saved_len_bytes,
            saved_rope_hash,
            saved_line_ending: line_ending,
            saved_has_bom: has_bom,
            dirty: false,
            line_ending,
            has_bom,
            language_id,
            disk_mtime_ms,
            disk_hash: Some(disk_hash),
            undo_stack: UndoStack::new(),
            store_change_gen: None,
        })
    }

    pub(crate) fn attach_change_counter(&mut self, counter: Arc<AtomicU64>) {
        self.store_change_gen = Some(counter);
    }

    #[inline]
    fn bump_change_counter(&self) {
        if let Some(gen_counter) = &self.store_change_gen {
            gen_counter.fetch_add(1, Ordering::Release);
        }
    }

    fn refresh_dirty_flag(&mut self, exact_revision_hint: Option<DocRevision>) {
        if self.line_ending != self.saved_line_ending || self.has_bom != self.saved_has_bom {
            self.dirty = true;
            return;
        }
        if exact_revision_hint == Some(self.saved_revision) || self.revision == self.saved_revision {
            self.dirty = false;
            return;
        }
        if self.rope.len_bytes() != self.saved_len_bytes {
            self.dirty = true;
            return;
        }
        if let Some(expected_hash) = self.saved_rope_hash {
            self.dirty = rope_content_hash_64(&self.rope) != expected_hash;
        } else {
            self.dirty = true;
        }
    }

    pub fn id(&self) -> &DocumentId {
        &self.id
    }

    pub fn resource(&self) -> &ResourceId {
        &self.resource
    }

    pub fn set_resource(&mut self, resource: ResourceId) {
        self.language_id = crate::highlight::detect_language_id(&resource.path).map(ToOwned::to_owned);
        self.resource = resource;
        self.bump_change_counter();
    }

    pub fn revision(&self) -> DocRevision {
        self.revision
    }

    pub fn saved_revision(&self) -> DocRevision {
        self.saved_revision
    }

    pub fn line_ending(&self) -> LineEnding {
        self.line_ending
    }

    pub fn set_line_ending(&mut self, line_ending: LineEnding) {
        if self.line_ending != line_ending {
            self.line_ending = line_ending;
            self.revision = self.revision.next();
            self.undo_stack.seal_coalescing();
            self.refresh_dirty_flag(None);
            self.bump_change_counter();
        }
    }

    pub fn has_bom(&self) -> bool {
        self.has_bom
    }

    pub fn set_has_bom(&mut self, has_bom: bool) {
        if self.has_bom != has_bom {
            self.has_bom = has_bom;
            self.revision = self.revision.next();
            self.undo_stack.seal_coalescing();
            self.refresh_dirty_flag(None);
            self.bump_change_counter();
        }
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn language_id(&self) -> Option<&str> {
        self.language_id.as_deref()
    }

    pub fn syntax_language(&self) -> Option<SyntaxLanguage> {
        SyntaxLanguage::from_path(&self.resource.path)
    }

    pub fn disk_mtime_ms(&self) -> Option<u64> {
        self.disk_mtime_ms
    }

    pub fn disk_hash(&self) -> Option<u64> {
        self.disk_hash
    }

    pub fn mark_saved(&mut self, disk_mtime_ms: Option<u64>, disk_hash: u64) {
        self.disk_mtime_ms = disk_mtime_ms;
        self.disk_hash = Some(disk_hash);
        self.saved_revision = self.revision;
        self.saved_len_bytes = self.rope.len_bytes();
        self.saved_rope_hash =
            (self.saved_len_bytes <= MAX_SAVE_HASH_BYTES).then(|| rope_content_hash_64(&self.rope));
        self.saved_line_ending = self.line_ending;
        self.saved_has_bom = self.has_bom;
        self.dirty = false;
        self.undo_stack.seal_coalescing();
        self.bump_change_counter();
    }

    /// Records the exact snapshot persisted to local or remote disk at `saved_revision`
    /// without mutating live text, `revision`, or `undo_stack`, then recomputes `dirty`.
    ///
    /// Returns `Ok(true)` if the live buffer is currently at `saved_revision` and clean.
    pub(crate) fn record_saved_snapshot(
        &mut self,
        saved_revision: DocRevision,
        bytes_written: &[u8],
        disk_mtime_ms: Option<u64>,
    ) -> Result<bool, std::str::Utf8Error> {
        let new_disk_hash = content_hash_64(bytes_written);
        if self.revision == saved_revision && self.to_disk_bytes() == bytes_written {
            self.mark_saved(disk_mtime_ms, new_disk_hash);
            return Ok(true);
        }

        let (has_bom, body_bytes) = if bytes_written.starts_with(UTF8_BOM) {
            (true, &bytes_written[UTF8_BOM.len()..])
        } else {
            (false, bytes_written)
        };
        let decoded = std::str::from_utf8(body_bytes)?;
        let has_cr = decoded.contains('\r');
        let line_ending = if has_cr && decoded.contains("\r\n") {
            LineEnding::CrLf
        } else {
            LineEnding::Lf
        };
        let normalized = if has_cr {
            normalize_newlines(decoded)
        } else {
            Cow::Borrowed(decoded)
        };
        let saved_len_bytes = normalized.len();
        let saved_rope_hash = if saved_len_bytes > MAX_SAVE_HASH_BYTES {
            None
        } else if !has_bom && !has_cr {
            Some(new_disk_hash)
        } else {
            Some(content_hash_64(normalized.as_bytes()))
        };

        self.disk_mtime_ms = disk_mtime_ms;
        self.disk_hash = Some(new_disk_hash);
        self.saved_revision = saved_revision;
        self.saved_len_bytes = saved_len_bytes;
        self.saved_rope_hash = saved_rope_hash;
        self.saved_line_ending = line_ending;
        self.saved_has_bom = has_bom;
        self.refresh_dirty_flag(None);
        if !self.dirty {
            self.undo_stack.seal_coalescing();
        }
        self.bump_change_counter();
        Ok(!self.dirty && self.revision == saved_revision)
    }

    pub(crate) fn ensure_dirty(&mut self) {
        if !self.dirty {
            self.dirty = true;
            self.bump_change_counter();
        }
    }

    /// Reloads buffer content from raw on-disk UTF-8 bytes when external processes modify
    /// a clean file on disk. Returns `Ok(true)` if content changed and `DocRevision` advanced.
    pub fn reload_from_disk_bytes(
        &mut self,
        raw_bytes: &[u8],
        disk_mtime_ms: Option<u64>,
    ) -> Result<bool, std::string::FromUtf8Error> {
        let new_disk_hash = content_hash_64(raw_bytes);
        if !self.dirty && self.disk_hash == Some(new_disk_hash) {
            self.disk_mtime_ms = disk_mtime_ms;
            return Ok(false);
        }

        let (has_bom, body_bytes) = if raw_bytes.starts_with(UTF8_BOM) {
            (true, &raw_bytes[UTF8_BOM.len()..])
        } else {
            (false, raw_bytes)
        };
        let decoded = match std::str::from_utf8(body_bytes) {
            Ok(s) => s,
            Err(_) => return Err(String::from_utf8(body_bytes.to_vec()).unwrap_err()),
        };
        let has_cr = decoded.contains('\r');
        let line_ending = if has_cr && decoded.contains("\r\n") {
            LineEnding::CrLf
        } else {
            LineEnding::Lf
        };
        let normalized = if has_cr {
            normalize_newlines(decoded)
        } else {
            Cow::Borrowed(decoded)
        };
        let rope = Rope::from_str(&normalized);
        let saved_len_bytes = rope.len_bytes();
        let saved_rope_hash = if saved_len_bytes > MAX_INLINE_HASH_BYTES {
            None
        } else if !has_bom && !has_cr {
            Some(new_disk_hash)
        } else {
            Some(rope_content_hash_64(&rope))
        };

        self.rope = rope;
        self.revision = self.revision.next();
        self.saved_revision = self.revision;
        self.saved_len_bytes = saved_len_bytes;
        self.saved_rope_hash = saved_rope_hash;
        self.saved_line_ending = line_ending;
        self.saved_has_bom = has_bom;
        self.line_ending = line_ending;
        self.has_bom = has_bom;
        self.dirty = false;
        self.disk_mtime_ms = disk_mtime_ms;
        self.disk_hash = Some(new_disk_hash);
        self.undo_stack.clear();
        self.bump_change_counter();
        Ok(true)
    }

    /// Borrow the underlying `ropey::Rope` (enables O(1) `Rope::clone()` for off-thread tasks).
    pub fn rope(&self) -> &Rope {
        &self.rope
    }

    pub fn len_bytes(&self) -> usize {
        self.rope.len_bytes()
    }

    pub fn len_chars(&self) -> usize {
        self.rope.len_chars()
    }

    pub fn len_utf16(&self) -> usize {
        self.rope.len_utf16_cu()
    }

    pub fn len_lines(&self) -> usize {
        self.rope.len_lines()
    }

    pub fn is_empty(&self) -> bool {
        self.rope.len_bytes() == 0
    }

    /// Return the full normalized (`\n`) document text.
    pub fn text(&self) -> String {
        self.rope.to_string()
    }

    /// Serialize the buffer back to exact on-disk bytes, preserving UTF-8 BOM and `LineEnding`.
    pub fn to_disk_bytes(&self) -> Vec<u8> {
        let estimated = self.rope.len_bytes()
            + if self.has_bom { UTF8_BOM.len() } else { 0 }
            + if self.line_ending == LineEnding::CrLf {
                self.rope.len_lines()
            } else {
                0
            };
        let mut out = Vec::with_capacity(estimated);
        if self.has_bom {
            out.extend_from_slice(UTF8_BOM);
        }
        match self.line_ending {
            LineEnding::Lf => {
                for chunk in self.rope.chunks() {
                    out.extend_from_slice(chunk.as_bytes());
                }
            }
            LineEnding::CrLf => {
                for chunk in self.rope.chunks() {
                    for b in chunk.bytes() {
                        if b == b'\n' {
                            out.push(b'\r');
                            out.push(b'\n');
                        } else {
                            out.push(b);
                        }
                    }
                }
            }
        }
        out
    }

    pub fn line_text(&self, line: usize) -> Option<String> {
        if line >= self.rope.len_lines() {
            return None;
        }
        let slice = self.rope.line(line);
        let mut s = slice.to_string();
        if s.ends_with('\n') {
            s.pop();
        }
        Some(s)
    }

    pub fn line_byte_range(&self, line: usize) -> Option<Range<usize>> {
        if line >= self.rope.len_lines() {
            return None;
        }
        let start = self.rope.line_to_byte(line);
        let slice = self.rope.line(line);
        let mut len = slice.len_bytes();
        if len > 0 && slice.byte(len - 1) == b'\n' {
            len -= 1;
        }
        Some(start..(start + len))
    }

    pub fn line_byte_range_with_newline(&self, line: usize) -> Option<Range<usize>> {
        if line >= self.rope.len_lines() {
            return None;
        }
        let start = self.rope.line_to_byte(line);
        let len = self.rope.line(line).len_bytes();
        Some(start..(start + len))
    }

    pub fn slice_bytes(&self, byte_range: Range<usize>) -> String {
        let start = self.clamp_char_boundary(byte_range.start);
        let end = self.clamp_char_boundary(byte_range.end).max(start);
        self.rope.byte_slice(start..end).to_string()
    }

    // -------------------------------------------------------------------------
    // Syntax-Aware Bracket Matching & Streaming Rope Search
    // -------------------------------------------------------------------------

    /// Syntax/comment/string-aware bounded (±64 KiB) matching-bracket lookup at or immediately
    /// before `byte_offset`, supporting `()`, `[]`, and `{}` while skipping comments, strings,
    /// raw strings, char literals, and preserving Rust lifetimes.
    pub fn find_matching_bracket(&self, byte_offset: usize) -> Option<usize> {
        bracket::matching_bracket_syntax_aware(self, byte_offset)
    }

    /// Syntax/comment/string-aware matching bracket lookup (alias of [`Self::find_matching_bracket`]).
    pub fn matching_bracket(&self, byte_offset: usize) -> Option<usize> {
        bracket::matching_bracket_syntax_aware(self, byte_offset)
    }

    /// Syntax/comment/string-aware matching bracket lookup returning the opposing bracket offset.
    pub fn matching_bracket_syntax_aware(&self, byte_offset: usize) -> Option<usize> {
        bracket::matching_bracket_syntax_aware(self, byte_offset)
    }

    /// Finds matching `(open_byte, close_byte)` bracket pair adjacent to `caret_byte`,
    /// skipping comments and string/char/raw/template literals.
    pub fn matching_bracket_pair(&self, caret_byte: usize) -> Option<(usize, usize)> {
        bracket::matching_bracket_pair(self, caret_byte)
    }

    /// Computes VS Code's Jump to Matching Bracket (`⇧⌘\`) target byte offset.
    pub fn jump_matching_bracket_target(&self, caret_byte: usize) -> Option<usize> {
        bracket::jump_matching_bracket_target(self, caret_byte)
    }

    /// Streaming, zero-full-copy search returning all matching UTF-8 byte ranges in the buffer.
    pub fn find_all_matches(
        &self,
        query: &str,
        options: &FindOptions,
    ) -> Result<Vec<Range<usize>>, DocError> {
        search::find_all_matches_in_rope(&self.rope, query, options)
    }

    /// Streaming forward search starting at `from_byte` (optionally wrapping to byte `0`).
    pub fn find_next(
        &self,
        query: &str,
        from_byte: usize,
        options: &FindOptions,
        wrap: bool,
    ) -> Result<Option<Range<usize>>, DocError> {
        search::find_next_in_rope(&self.rope, query, from_byte, options, wrap)
    }

    /// Streaming backward search finding the closest match starting strictly before `before_byte`.
    pub fn find_prev(
        &self,
        query: &str,
        before_byte: usize,
        options: &FindOptions,
        wrap: bool,
    ) -> Result<Option<Range<usize>>, DocError> {
        search::find_prev_in_rope(&self.rope, query, before_byte, options, wrap)
    }

    // -------------------------------------------------------------------------
    // Edit Primitives & Grouped / Coalesced Undo/Redo
    // -------------------------------------------------------------------------

    pub fn begin_undo_group(&mut self) {
        self.undo_stack.begin_group(self.revision);
    }

    pub fn end_undo_group(&mut self) {
        self.undo_stack.end_group();
    }

    pub(crate) fn take_coalesce_state(&mut self) -> CoalesceState {
        std::mem::take(&mut self.undo_stack.coalesce_state)
    }

    pub(crate) fn end_undo_group_coalesced(&mut self, prev_state: CoalesceState, window_ms: u64) {
        self.undo_stack.end_group_coalesced(prev_state, window_ms);
    }

    pub fn break_undo_coalescing(&mut self) {
        self.undo_stack.seal_coalescing();
    }

    pub fn can_undo(&self) -> bool {
        self.undo_stack.can_undo()
    }

    pub fn can_redo(&self) -> bool {
        self.undo_stack.can_redo()
    }

    pub fn undo_len(&self) -> usize {
        self.undo_stack.undo_len()
    }

    pub fn redo_len(&self) -> usize {
        self.undo_stack.redo_len()
    }

    pub fn replace_range(&mut self, byte_range: Range<usize>, text: &str) -> DocRevision {
        self.replace_range_with_tree_edit(byte_range, text, None, None)
            .0
    }

    pub fn replace_range_coalesced(
        &mut self,
        byte_range: Range<usize>,
        text: &str,
        window_ms: u64,
    ) -> DocRevision {
        self.replace_range_with_tree_edit(byte_range, text, Some(window_ms), None)
            .0
    }

    pub fn replace_range_coalesced_at(
        &mut self,
        byte_range: Range<usize>,
        text: &str,
        window_ms: u64,
        timestamp_ms: u64,
    ) -> DocRevision {
        self.replace_range_with_tree_edit(byte_range, text, Some(window_ms), Some(timestamp_ms))
            .0
    }

    pub(crate) fn replace_range_with_tree_edit(
        &mut self,
        byte_range: Range<usize>,
        text: &str,
        coalesce_window_ms: Option<u64>,
        explicit_ts_ms: Option<u64>,
    ) -> (DocRevision, InputEdit) {
        let start = self.clamp_char_boundary(byte_range.start);
        let end = self.clamp_char_boundary(byte_range.end).max(start);
        let normalized = normalize_newlines(text);

        let start_position = rope_byte_to_ts_point(&self.rope, start);
        let old_end_position = rope_byte_to_ts_point(&self.rope, end);

        let old_text = if start < end {
            self.rope.byte_slice(start..end).to_string()
        } else {
            String::new()
        };

        let start_char = self.rope.byte_to_char(start);
        let end_char = self.rope.byte_to_char(end);
        if start_char < end_char {
            self.rope.remove(start_char..end_char);
        }
        if !normalized.is_empty() {
            self.rope.insert(start_char, &normalized);
        }

        let new_end_byte = start + normalized.len();
        let new_end_position = rope_byte_to_ts_point(&self.rope, new_end_byte);

        let ts_edit = InputEdit {
            start_byte: start,
            old_end_byte: end,
            new_end_byte,
            start_position,
            old_end_position,
            new_end_position,
        };

        let rev_before = self.revision;
        self.revision = self.revision.next();

        let op = EditOp {
            byte_start: start,
            old_text,
            new_text: normalized.into_owned(),
        };

        if let Some(window_ms) = coalesce_window_ms {
            let ts = explicit_ts_ms.unwrap_or_else(undo::now_epoch_ms);
            self.undo_stack
                .push_coalesced_at(op, rev_before, self.revision, window_ms, ts);
        } else {
            self.undo_stack.push(op, rev_before, self.revision);
        }

        self.refresh_dirty_flag(None);
        self.bump_change_counter();
        (self.revision, ts_edit)
    }

    pub fn insert_at(&mut self, byte_offset: usize, text: &str) -> DocRevision {
        let b = self.clamp_char_boundary(byte_offset);
        self.replace_range(b..b, text)
    }

    pub fn delete_range(&mut self, byte_range: Range<usize>) -> DocRevision {
        self.replace_range(byte_range, "")
    }

    pub fn undo(&mut self) -> Option<DocRevision> {
        self.undo_with_tree_edits().map(|(rev, _)| rev)
    }

    pub(crate) fn undo_with_tree_edits(&mut self) -> Option<(DocRevision, Vec<InputEdit>)> {
        let group = self.undo_stack.pop_undo()?;
        let mut ts_edits = Vec::with_capacity(group.ops.len());

        for op in group.ops.iter().rev() {
            let start = self.clamp_char_boundary(op.byte_start.min(self.rope.len_bytes()));
            let old_end = self
                .clamp_char_boundary((start + op.new_text.len()).min(self.rope.len_bytes()))
                .max(start);

            let start_position = rope_byte_to_ts_point(&self.rope, start);
            let old_end_position = rope_byte_to_ts_point(&self.rope, old_end);

            let start_char = self.rope.byte_to_char(start);
            let end_char = self.rope.byte_to_char(old_end);
            if start_char < end_char {
                self.rope.remove(start_char..end_char);
            }
            if !op.old_text.is_empty() {
                self.rope.insert(start_char, &op.old_text);
            }

            let new_end_byte = start + op.old_text.len();
            let new_end_position = rope_byte_to_ts_point(&self.rope, new_end_byte);
            ts_edits.push(InputEdit {
                start_byte: start,
                old_end_byte: old_end,
                new_end_byte,
                start_position,
                old_end_position,
                new_end_position,
            });
        }

        let target_rev = group.revision_before;
        self.revision = self.revision.next();
        self.refresh_dirty_flag(Some(target_rev));
        self.undo_stack.push_redo(group);
        self.bump_change_counter();
        Some((self.revision, ts_edits))
    }

    pub fn redo(&mut self) -> Option<DocRevision> {
        self.redo_with_tree_edits().map(|(rev, _)| rev)
    }

    pub(crate) fn redo_with_tree_edits(&mut self) -> Option<(DocRevision, Vec<InputEdit>)> {
        let group = self.undo_stack.pop_redo()?;
        let mut ts_edits = Vec::with_capacity(group.ops.len());

        for op in &group.ops {
            let start = self.clamp_char_boundary(op.byte_start.min(self.rope.len_bytes()));
            let old_end = self
                .clamp_char_boundary((start + op.old_text.len()).min(self.rope.len_bytes()))
                .max(start);

            let start_position = rope_byte_to_ts_point(&self.rope, start);
            let old_end_position = rope_byte_to_ts_point(&self.rope, old_end);

            let start_char = self.rope.byte_to_char(start);
            let end_char = self.rope.byte_to_char(old_end);
            if start_char < end_char {
                self.rope.remove(start_char..end_char);
            }
            if !op.new_text.is_empty() {
                self.rope.insert(start_char, &op.new_text);
            }

            let new_end_byte = start + op.new_text.len();
            let new_end_position = rope_byte_to_ts_point(&self.rope, new_end_byte);
            ts_edits.push(InputEdit {
                start_byte: start,
                old_end_byte: old_end,
                new_end_byte,
                start_position,
                old_end_position,
                new_end_position,
            });
        }

        let target_rev = group.revision_after;
        self.revision = self.revision.next();
        self.refresh_dirty_flag(Some(target_rev));
        self.undo_stack.push_undo_raw(group);
        self.bump_change_counter();
        Some((self.revision, ts_edits))
    }
}
