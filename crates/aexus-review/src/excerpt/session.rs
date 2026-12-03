//! `DocumentStore` adapter and high-level `MultibufferSession` facade.

use std::ops::Range;

use aexus_contract::{
    DocRevision, DocumentId, ExcerptSliceRequest, ResourceId, SaveFileOutcome,
};
use aexus_doc::DocumentStore;

use super::{
    DocumentLineInfo, Excerpt, MultibufferDocumentStore, MultibufferError, MultibufferProjection,
    MultibufferRow,
};

impl MultibufferDocumentStore for DocumentStore {
    fn open_resource(&mut self, resource: &ResourceId) -> Result<DocumentId, String> {
        if let Some(existing) = self.find_by_resource(resource) {
            return Ok(existing);
        }
        if resource.is_local() {
            self.open_local(&resource.path).map_err(|e| e.to_string())
        } else {
            Err(format!(
                "remote resource {} must be preloaded into DocumentStore before opening multibuffer",
                resource
            ))
        }
    }

    fn document_resource(&self, doc_id: &DocumentId) -> Option<ResourceId> {
        let lock = self.get(doc_id)?;
        let buf = lock.read().unwrap_or_else(|e| e.into_inner());
        Some(buf.resource().clone())
    }

    fn document_revision(&self, doc_id: &DocumentId) -> Option<DocRevision> {
        let lock = self.get(doc_id)?;
        let buf = lock.read().unwrap_or_else(|e| e.into_inner());
        Some(buf.revision())
    }

    fn document_is_dirty(&self, doc_id: &DocumentId) -> bool {
        self.get(doc_id)
            .map(|lock| lock.read().unwrap_or_else(|e| e.into_inner()).is_dirty())
            .unwrap_or(false)
    }

    fn document_line_count(&self, doc_id: &DocumentId) -> Option<usize> {
        let lock = self.get(doc_id)?;
        let buf = lock.read().unwrap_or_else(|e| e.into_inner());
        Some(buf.len_lines())
    }

    fn document_line_info(&self, doc_id: &DocumentId, line: usize) -> Option<DocumentLineInfo> {
        let lock = self.get(doc_id)?;
        let buf = lock.read().unwrap_or_else(|e| e.into_inner());
        let byte_range = buf.line_byte_range(line)?;
        let full_line_byte_range = buf.line_byte_range_with_newline(line)?;
        let text = buf.line_text(line)?;
        Some(DocumentLineInfo {
            byte_range,
            full_line_byte_range,
            text,
        })
    }

    fn document_lines_info(
        &self,
        doc_id: &DocumentId,
        range: Range<usize>,
    ) -> Vec<(usize, DocumentLineInfo)> {
        if range.start >= range.end {
            return Vec::new();
        }
        let Some(lock) = self.get(doc_id) else {
            return Vec::new();
        };
        let buf = lock.read().unwrap_or_else(|e| e.into_inner());
        let rope = buf.rope();
        let total_lines = rope.len_lines();
        if range.start >= total_lines {
            return Vec::new();
        }
        let end = range.end.min(total_lines);
        let mut out = Vec::with_capacity(end - range.start);
        let mut byte_cursor = rope.line_to_byte(range.start);

        for (offset, slice) in rope
            .lines_at(range.start)
            .take(end - range.start)
            .enumerate()
        {
            let doc_line = range.start + offset;
            let raw_len = slice.len_bytes();
            let mut text = slice.to_string();
            let content_len = if text.ends_with('\n') {
                text.pop();
                raw_len - 1
            } else {
                raw_len
            };
            out.push((
                doc_line,
                DocumentLineInfo {
                    byte_range: byte_cursor..(byte_cursor + content_len),
                    full_line_byte_range: byte_cursor..(byte_cursor + raw_len),
                    text,
                },
            ));
            byte_cursor += raw_len;
        }
        out
    }

    fn apply_byte_edit(
        &mut self,
        doc_id: &DocumentId,
        byte_range: Range<usize>,
        replacement: &str,
    ) -> Result<DocRevision, String> {
        self.edit(doc_id, byte_range, replacement)
            .map_err(|e| e.to_string())
    }

    fn save_document(&mut self, doc_id: &DocumentId) -> Result<DocRevision, String> {
        let outcome = self.save_local(doc_id, false);
        if outcome.ok {
            Ok(outcome.new_revision.unwrap_or_default())
        } else {
            Err(outcome
                .error
                .unwrap_or_else(|| "failed to save document".to_owned()))
        }
    }
}

/// High-level editable Multibuffer session directly wired to a shared `aexus_doc::DocumentStore`.
#[derive(Debug, Clone)]
pub struct MultibufferSession {
    store: DocumentStore,
    projection: MultibufferProjection,
}

impl MultibufferSession {
    pub fn open(
        mut store: DocumentStore,
        requests: &[ExcerptSliceRequest],
    ) -> Result<Self, MultibufferError> {
        let projection = MultibufferProjection::from_requests(&mut store, requests)?;
        Ok(Self { store, projection })
    }

    pub fn store(&self) -> &DocumentStore {
        &self.store
    }

    pub fn projection(&self) -> &MultibufferProjection {
        &self.projection
    }

    pub fn file_order(&self) -> &[DocumentId] {
        self.projection.file_order()
    }

    pub fn excerpts(&self) -> &[Excerpt] {
        self.projection.excerpts()
    }

    pub fn rows(&self) -> &[MultibufferRow] {
        self.projection.rows()
    }

    pub fn refresh(&mut self) {
        self.projection.refresh(&self.store);
    }

    pub fn replace_row_text(
        &mut self,
        row_index: usize,
        new_text: &str,
    ) -> Result<DocRevision, MultibufferError> {
        self.projection
            .replace_row_text(&mut self.store, row_index, new_text)
    }

    pub fn edit_in_row(
        &mut self,
        row_index: usize,
        col_byte_range: Range<usize>,
        replacement: &str,
    ) -> Result<DocRevision, MultibufferError> {
        self.projection
            .edit_in_row(&mut self.store, row_index, col_byte_range, replacement)
    }

    pub fn delete_row(&mut self, row_index: usize) -> Result<DocRevision, MultibufferError> {
        self.projection.delete_row(&mut self.store, row_index)
    }

    pub fn save_all(&mut self) -> Vec<SaveFileOutcome> {
        self.projection.save_all(&mut self.store)
    }

    pub fn expand_separator(
        &mut self,
        row_index: usize,
        step_lines: usize,
    ) -> Result<usize, MultibufferError> {
        self.projection
            .expand_separator(&self.store, row_index, step_lines)
    }

    pub fn expand_document_edges(
        &mut self,
        document_id: &DocumentId,
        before_first: usize,
        after_last: usize,
    ) -> usize {
        self.projection
            .expand_document_edges(&self.store, document_id, before_first, after_last)
    }
}
