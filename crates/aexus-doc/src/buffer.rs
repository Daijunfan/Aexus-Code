use std::borrow::Cow;
use std::ops::Range;
use std::time::{SystemTime, UNIX_EPOCH};

use aexus_contract::{DocRevision, DocumentId, LineEnding, ResourceId};
use ropey::Rope;

use crate::highlight::SyntaxLanguage;

/// UTF-8 Byte Order Mark (`\u{FEFF}`).
pub const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";

/// Default coalescing window (ms) when using `replace_range_coalesced`.
pub const DEFAULT_UNDO_COALESCE_WINDOW_MS: u64 = 500;

/// Fast, deterministic 64-bit FNV-1a content hash for external-write conflict detection.
pub fn content_hash_64(bytes: &[u8]) -> u64 {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = FNV_OFFSET;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Detect dominant line ending (`CrLf` if `\r\n` is present, else `Lf`).
pub fn detect_line_ending(text: &str) -> LineEnding {
    if text.contains("\r\n") {
        LineEnding::CrLf
    } else {
        LineEnding::Lf
    }
}

/// Normalize `\r\n` (and stray `\r`) to `\n` without allocating when already LF-only.
fn normalize_newlines(text: &str) -> Cow<'_, str> {
    if !text.contains('\r') {
        Cow::Borrowed(text)
    } else {
        let replaced = text.replace("\r\n", "\n");
        if replaced.contains('\r') {
            Cow::Owned(replaced.replace('\r', "\n"))
        } else {
            Cow::Owned(replaced)
        }
    }
}

/// A single atomic text edit in byte coordinates of the normalized buffer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditOp {
    /// Start byte offset where `old_text` was removed and `new_text` was inserted.
    pub byte_start: usize,
    pub old_text: String,
    pub new_text: String,
}

/// A grouped undo/redo transaction consisting of one or more `EditOp`s.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UndoGroup {
    pub ops: Vec<EditOp>,
    pub timestamp_ms: u64,
    pub revision_before: DocRevision,
    pub revision_after: DocRevision,
}

/// Grouped undo/redo stack with explicit transactions and optional typing coalescing.
#[derive(Debug, Default, Clone)]
pub struct UndoStack {
    undo: Vec<UndoGroup>,
    redo: Vec<UndoGroup>,
    active_group: Option<UndoGroup>,
}

impl UndoStack {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn can_undo(&self) -> bool {
        self.active_group
            .as_ref()
            .is_some_and(|g| !g.ops.is_empty())
            || !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    pub fn undo_len(&self) -> usize {
        self.undo.len()
            + usize::from(
                self.active_group
                    .as_ref()
                    .is_some_and(|g| !g.ops.is_empty()),
            )
    }

    pub fn redo_len(&self) -> usize {
        self.redo.len()
    }

    pub fn clear(&mut self) {
        self.undo.clear();
        self.redo.clear();
        self.active_group = None;
    }

    /// Begin an explicit undo group so multiple edits undo/redo as a single step.
    pub fn begin_group(&mut self, revision_before: DocRevision) {
        if self.active_group.is_none() {
            self.active_group = Some(UndoGroup {
                ops: Vec::new(),
                timestamp_ms: now_epoch_ms(),
                revision_before,
                revision_after: revision_before,
            });
        }
    }

    /// End an active explicit undo group and commit it onto the undo stack.
    pub fn end_group(&mut self) {
        if let Some(group) = self.active_group.take()
            && !group.ops.is_empty() {
                self.undo.push(group);
            }
    }

    /// Record an edit operation. If an explicit group is active, appends to it;
    /// otherwise pushes a discrete group.
    pub fn push(&mut self, op: EditOp, revision_before: DocRevision, revision_after: DocRevision) {
        self.redo.clear();
        let ts = now_epoch_ms();
        if let Some(active) = self.active_group.as_mut() {
            active.ops.push(op);
            active.timestamp_ms = ts;
            active.revision_after = revision_after;
        } else {
            self.undo.push(UndoGroup {
                ops: vec![op],
                timestamp_ms: ts,
                revision_before,
                revision_after,
            });
        }
    }

    /// Record an edit operation, coalescing with the previous undo group if it was
    /// an adjacent insertion/deletion within `window_ms` and contains no newlines.
    pub fn push_coalesced(
        &mut self,
        op: EditOp,
        revision_before: DocRevision,
        revision_after: DocRevision,
        window_ms: u64,
    ) {
        self.redo.clear();
        let ts = now_epoch_ms();
        if let Some(active) = self.active_group.as_mut() {
            active.ops.push(op);
            active.timestamp_ms = ts;
            active.revision_after = revision_after;
            return;
        }

        let can_merge = self.undo.last().is_some_and(|last| {
            ts.saturating_sub(last.timestamp_ms) <= window_ms
                && !op.new_text.contains('\n')
                && !op.old_text.contains('\n')
                && last.ops.last().is_some_and(|prev| {
                    // Adjacent forward typing
                    (prev.old_text.is_empty()
                        && op.old_text.is_empty()
                        && op.byte_start == prev.byte_start + prev.new_text.len())
                        // Adjacent backward deletion (backspace)
                        || (prev.new_text.is_empty()
                            && op.new_text.is_empty()
                            && op.byte_start + op.old_text.len() == prev.byte_start)
                })
        });

        if can_merge
            && let Some(last) = self.undo.last_mut() {
                last.ops.push(op);
                last.timestamp_ms = ts;
                last.revision_after = revision_after;
                return;
            }

        self.undo.push(UndoGroup {
            ops: vec![op],
            timestamp_ms: ts,
            revision_before,
            revision_after,
        });
    }

    fn pop_undo(&mut self) -> Option<UndoGroup> {
        self.end_group();
        self.undo.pop()
    }

    fn push_redo(&mut self, group: UndoGroup) {
        self.redo.push(group);
    }

    fn pop_redo(&mut self) -> Option<UndoGroup> {
        self.end_group();
        self.redo.pop()
    }

    fn push_undo_raw(&mut self, group: UndoGroup) {
        self.undo.push(group);
    }
}

/// Single source-of-truth writable text buffer backed by `ropey::Rope`.
///
/// Internally stores normalized `\n` line endings (with UTF-8 BOM stripped) so
/// byte/UTF-16/line-column math, `tree-sitter` byte offsets, and `imara-diff`
/// line indices are 100% consistent. Original `LineEnding` (`Lf` / `CrLf`) and
/// UTF-8 BOM are preserved and faithfully re-applied on `to_disk_bytes()`.
#[derive(Debug, Clone)]
pub struct TextBuffer {
    id: DocumentId,
    resource: ResourceId,
    rope: Rope,
    revision: DocRevision,
    saved_revision: DocRevision,
    dirty: bool,
    line_ending: LineEnding,
    has_bom: bool,
    language_id: Option<String>,
    disk_mtime_ms: Option<u64>,
    disk_hash: Option<u64>,
    undo_stack: UndoStack,
}

impl TextBuffer {
    /// Create a new `TextBuffer` from a UTF-8 string (e.g., remote SSH file or in-memory test).
    pub fn from_content(id: DocumentId, resource: ResourceId, content: &str) -> Self {
        let (has_bom, stripped) = match content.strip_prefix('\u{FEFF}') {
            Some(rest) => (true, rest),
            None => (false, content),
        };
        let line_ending = detect_line_ending(stripped);
        let normalized = normalize_newlines(stripped);
        let rope = Rope::from_str(&normalized);
        let language_id = SyntaxLanguage::from_path(&resource.path).map(|l| l.language_id().to_owned());

        Self {
            id,
            resource,
            rope,
            revision: DocRevision::new(1),
            saved_revision: DocRevision::new(1),
            dirty: false,
            line_ending,
            has_bom,
            language_id,
            disk_mtime_ms: None,
            disk_hash: None,
            undo_stack: UndoStack::new(),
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
        let decoded = String::from_utf8(body_bytes.to_vec())?;
        let line_ending = detect_line_ending(&decoded);
        let normalized = normalize_newlines(&decoded);
        let rope = Rope::from_str(&normalized);
        let language_id = SyntaxLanguage::from_path(&resource.path).map(|l| l.language_id().to_owned());

        Ok(Self {
            id,
            resource,
            rope,
            revision: DocRevision::new(1),
            saved_revision: DocRevision::new(1),
            dirty: false,
            line_ending,
            has_bom,
            language_id,
            disk_mtime_ms,
            disk_hash: Some(disk_hash),
            undo_stack: UndoStack::new(),
        })
    }

    pub fn id(&self) -> &DocumentId {
        &self.id
    }

    pub fn resource(&self) -> &ResourceId {
        &self.resource
    }

    pub fn revision(&self) -> DocRevision {
        self.revision
    }

    pub fn line_ending(&self) -> LineEnding {
        self.line_ending
    }

    pub fn set_line_ending(&mut self, line_ending: LineEnding) {
        if self.line_ending != line_ending {
            self.line_ending = line_ending;
            self.revision = self.revision.next();
            self.dirty = true;
        }
    }

    pub fn has_bom(&self) -> bool {
        self.has_bom
    }

    pub fn set_has_bom(&mut self, has_bom: bool) {
        if self.has_bom != has_bom {
            self.has_bom = has_bom;
            self.revision = self.revision.next();
            self.dirty = true;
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
        self.dirty = false;
    }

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

    /// Return a single line's content without its trailing `\n`, or `None` if out of bounds.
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

    /// Return the byte range of `line`'s content (excluding trailing `\n`), or `None` if out of bounds.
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

    /// Return the byte range of `line` including its trailing `\n` (if present).
    pub fn line_byte_range_with_newline(&self, line: usize) -> Option<Range<usize>> {
        if line >= self.rope.len_lines() {
            return None;
        }
        let start = self.rope.line_to_byte(line);
        let len = self.rope.line(line).len_bytes();
        Some(start..(start + len))
    }

    /// Slice a clamped char-boundary byte range into a `String`.
    pub fn slice_bytes(&self, byte_range: Range<usize>) -> String {
        let start = self.clamp_char_boundary(byte_range.start);
        let end = self.clamp_char_boundary(byte_range.end).max(start);
        self.rope.byte_slice(start..end).to_string()
    }

    // -------------------------------------------------------------------------
    // Exact Pure Mapping Helpers (CRITICAL for GPUI EntityInputHandler CJK IME)
    // -------------------------------------------------------------------------

    /// Clamp any byte offset to the nearest valid UTF-8 character boundary `<= byte_offset`
    /// (and `<= len_bytes()`).
    pub fn clamp_char_boundary(&self, byte_offset: usize) -> usize {
        let len = self.rope.len_bytes();
        if byte_offset >= len {
            return len;
        }
        // In ropey, `byte_to_char` returns the index of the char containing `byte_offset`.
        // Converting back via `char_to_byte` yields the exact start byte of that char.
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

    // -------------------------------------------------------------------------
    // Edit Primitives & Grouped Undo/Redo
    // -------------------------------------------------------------------------

    pub fn begin_undo_group(&mut self) {
        self.undo_stack.begin_group(self.revision);
    }

    pub fn end_undo_group(&mut self) {
        self.undo_stack.end_group();
    }

    pub fn can_undo(&self) -> bool {
        self.undo_stack.can_undo()
    }

    pub fn can_redo(&self) -> bool {
        self.undo_stack.can_redo()
    }

    /// Replace `byte_range` with `text`, clamping to valid UTF-8 char boundaries.
    /// Returns the new monotonically incremented `DocRevision`.
    pub fn replace_range(&mut self, byte_range: Range<usize>, text: &str) -> DocRevision {
        self.replace_range_internal(byte_range, text, None)
    }

    /// Replace `byte_range` with `text`, coalescing adjacent typing/deletion edits within `window_ms`.
    pub fn replace_range_coalesced(
        &mut self,
        byte_range: Range<usize>,
        text: &str,
        window_ms: u64,
    ) -> DocRevision {
        self.replace_range_internal(byte_range, text, Some(window_ms))
    }

    fn replace_range_internal(
        &mut self,
        byte_range: Range<usize>,
        text: &str,
        coalesce_window_ms: Option<u64>,
    ) -> DocRevision {
        let start = self.clamp_char_boundary(byte_range.start);
        let end = self.clamp_char_boundary(byte_range.end).max(start);
        let normalized = normalize_newlines(text);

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

        let rev_before = self.revision;
        self.revision = self.revision.next();
        self.dirty = true;

        let op = EditOp {
            byte_start: start,
            old_text,
            new_text: normalized.into_owned(),
        };

        if let Some(window_ms) = coalesce_window_ms {
            self.undo_stack
                .push_coalesced(op, rev_before, self.revision, window_ms);
        } else {
            self.undo_stack.push(op, rev_before, self.revision);
        }

        self.revision
    }

    /// Insert `text` at `byte_offset` (clamped to char boundary).
    pub fn insert_at(&mut self, byte_offset: usize, text: &str) -> DocRevision {
        let b = self.clamp_char_boundary(byte_offset);
        self.replace_range(b..b, text)
    }

    /// Delete `byte_range` (clamped to char boundaries).
    pub fn delete_range(&mut self, byte_range: Range<usize>) -> DocRevision {
        self.replace_range(byte_range, "")
    }

    /// Undo the most recent edit group. Returns `Some(new_revision)` if an undo occurred.
    pub fn undo(&mut self) -> Option<DocRevision> {
        let group = self.undo_stack.pop_undo()?;
        for op in group.ops.iter().rev() {
            let start = op.byte_start.min(self.rope.len_bytes());
            let end = (start + op.new_text.len()).min(self.rope.len_bytes());
            let start_char = self.rope.byte_to_char(start);
            let end_char = self.rope.byte_to_char(end);
            if start_char < end_char {
                self.rope.remove(start_char..end_char);
            }
            if !op.old_text.is_empty() {
                self.rope.insert(start_char, &op.old_text);
            }
        }
        self.revision = self.revision.next();
        self.dirty = group.revision_before != self.saved_revision;
        self.undo_stack.push_redo(group);
        Some(self.revision)
    }

    /// Redo the most recently undone edit group. Returns `Some(new_revision)` if a redo occurred.
    pub fn redo(&mut self) -> Option<DocRevision> {
        let group = self.undo_stack.pop_redo()?;
        for op in &group.ops {
            let start = op.byte_start.min(self.rope.len_bytes());
            let end = (start + op.old_text.len()).min(self.rope.len_bytes());
            let start_char = self.rope.byte_to_char(start);
            let end_char = self.rope.byte_to_char(end);
            if start_char < end_char {
                self.rope.remove(start_char..end_char);
            }
            if !op.new_text.is_empty() {
                self.rope.insert(start_char, &op.new_text);
            }
        }
        self.revision = self.revision.next();
        self.dirty = group.revision_after != self.saved_revision;
        self.undo_stack.push_undo_raw(group);
        Some(self.revision)
    }
}
