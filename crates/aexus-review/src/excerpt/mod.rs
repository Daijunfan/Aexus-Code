//! Structural Fix #3: True Editable ±8-line Overlapping-Merge Multi-File Slice Multibuffer.
//!
//! `MultibufferProjection` projects N files' expanded `[start - ctx .. end + ctx]` slices
//! (merging overlapping and adjacent ranges within the same file) into a single virtual row
//! sequence (`FileHeader | ExcerptLine | Separator`), backed directly by the shared
//! `DocumentStore` so edits in the multibuffer mutate the exact same buffer and `DocRevision`
//! as normal single-file tabs.

pub mod projection;
pub mod session;

#[cfg(test)]
mod tests;

use std::ops::Range;

use aexus_contract::{DocRevision, DocumentId, ResourceId};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use projection::MultibufferProjection;
pub use session::MultibufferSession;

#[derive(Debug, Error)]
pub enum MultibufferError {
    #[error("failed to open resource {resource}: {message}")]
    OpenFailed {
        resource: ResourceId,
        message: String,
    },
    #[error("row index {row_index} is out of bounds (total rows: {row_count})")]
    RowOutOfBounds { row_index: usize, row_count: usize },
    #[error("row {row_index} is not editable (headers and separators cannot be edited)")]
    RowNotEditable { row_index: usize },
    #[error("byte range {start}..{end} is out of bounds for line of length {line_len}")]
    InvalidColumnRange {
        start: usize,
        end: usize,
        line_len: usize,
    },
    #[error("document edit failed for {document_id}: {message}")]
    EditFailed {
        document_id: DocumentId,
        message: String,
    },
}

/// Byte offsets and text for a single 0-based line in an underlying document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentLineInfo {
    /// Exact UTF-8 byte range of the line content excluding trailing `\r\n` or `\n`.
    pub byte_range: Range<usize>,
    /// Exact UTF-8 byte range including any trailing `\r\n` or `\n`.
    pub full_line_byte_range: Range<usize>,
    /// Line text without trailing `\r\n` or `\n`.
    pub text: String,
}

/// Minimal document-store abstraction implemented directly by `aexus_doc::DocumentStore`.
pub trait MultibufferDocumentStore {
    fn open_resource(&mut self, resource: &ResourceId) -> Result<DocumentId, String>;
    fn document_resource(&self, doc_id: &DocumentId) -> Option<ResourceId>;
    fn document_revision(&self, doc_id: &DocumentId) -> Option<DocRevision>;
    fn document_is_dirty(&self, doc_id: &DocumentId) -> bool;
    fn document_line_count(&self, doc_id: &DocumentId) -> Option<usize>;
    fn document_line_info(&self, doc_id: &DocumentId, line: usize) -> Option<DocumentLineInfo>;
    /// Batch-read a contiguous 0-based line range `[range.start..range.end)` under a single
    /// buffer read lock (avoids per-line RwLock thrashing and repeated Rope B-tree lookups).
    fn document_lines_info(
        &self,
        doc_id: &DocumentId,
        range: Range<usize>,
    ) -> Vec<(usize, DocumentLineInfo)> {
        let mut out = Vec::with_capacity(range.len());
        for line in range {
            if let Some(info) = self.document_line_info(doc_id, line) {
                out.push((line, info));
            }
        }
        out
    }
    fn apply_byte_edit(
        &mut self,
        doc_id: &DocumentId,
        byte_range: Range<usize>,
        replacement: &str,
    ) -> Result<DocRevision, String>;
    fn save_document(&mut self, doc_id: &DocumentId) -> Result<DocRevision, String>;
}

/// A merged contiguous line slice within a single document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Excerpt {
    pub excerpt_id: usize,
    pub document_id: DocumentId,
    pub resource: ResourceId,
    /// 0-based half-open line range `[start..end)` in the underlying document.
    pub line_range: Range<usize>,
}

/// A single virtual display row in the unified multibuffer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum MultibufferRow {
    FileHeader {
        document_id: DocumentId,
        resource: ResourceId,
        dirty: bool,
        revision: DocRevision,
        excerpt_count: usize,
    },
    ExcerptLine {
        excerpt_id: usize,
        document_id: DocumentId,
        resource: ResourceId,
        /// 0-based line index in the underlying document.
        doc_line: usize,
        /// Exact UTF-8 byte range of the line content (excluding line terminator) in the document.
        byte_range: Range<usize>,
        /// Exact UTF-8 byte range including trailing `\r\n` or `\n` in the document.
        full_line_byte_range: Range<usize>,
        /// Current text of this line (without trailing line terminator).
        text: String,
    },
    Separator {
        document_id: DocumentId,
        resource: ResourceId,
        /// Number of hidden lines between the adjacent excerpts in this file.
        skipped_lines: usize,
    },
}

/// Expand `(start_line, end_line, context_lines)` requests (0-based inclusive) to
/// `[start - ctx ..= end + ctx]`, clamp to `0..total_lines`, and merge overlapping or
/// adjacent half-open ranges `[start..end)`.
pub fn merge_expanded_ranges(
    requests: &[(usize, usize, usize)],
    total_lines: usize,
) -> Vec<Range<usize>> {
    if requests.is_empty() || total_lines == 0 {
        return Vec::new();
    }

    let mut expanded: Vec<Range<usize>> = requests
        .iter()
        .map(|&(start, end, ctx)| {
            let lo = start.min(end).saturating_sub(ctx).min(total_lines.saturating_sub(1));
            let hi_inclusive = start
                .max(end)
                .saturating_add(ctx)
                .min(total_lines.saturating_sub(1));
            lo..(hi_inclusive + 1)
        })
        .collect();

    expanded.sort_by_key(|r| (r.start, r.end));

    let mut merged: Vec<Range<usize>> = Vec::with_capacity(expanded.len());
    for range in expanded {
        if let Some(last) = merged.last_mut()
            && range.start <= last.end
        {
            if range.end > last.end {
                last.end = range.end;
            }
            continue;
        }
        merged.push(range);
    }

    merged
}
