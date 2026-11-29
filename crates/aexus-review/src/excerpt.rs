//! Structural Fix #3: True Editable ±8-line Overlapping-Merge Multi-File Slice Multibuffer.
//!
//! `MultibufferProjection` projects N files' expanded `[start - ctx .. end + ctx]` slices
//! (merging overlapping and adjacent ranges within the same file) into a single virtual row
//! sequence (`FileHeader | ExcerptLine | Separator`), backed directly by the shared
//! `DocumentStore` so edits in the multibuffer mutate the exact same buffer and `DocRevision`
//! as normal single-file tabs.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Range;

use aexus_contract::{
    DocRevision, DocumentId, ExcerptSliceRequest, ResourceId, SaveFileOutcome,
};
use aexus_doc::DocumentStore;
use serde::{Deserialize, Serialize};
use thiserror::Error;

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

/// Editable multi-file slice projection backed directly by a shared `DocumentStore`.
#[derive(Debug, Clone, Default)]
pub struct MultibufferProjection {
    /// Ordered list of unique documents in display order.
    file_order: Vec<DocumentId>,
    /// Merged excerpts across all files.
    excerpts: Vec<Excerpt>,
    /// Projected unified display rows.
    rows: Vec<MultibufferRow>,
}

impl MultibufferProjection {
    /// Build a multibuffer projection from a list of `ExcerptSliceRequest`s across N files.
    ///
    /// Preserves first-seen file order, expands each slice by `±context_lines` (default 8),
    /// clamps to each document's line count, and merges overlapping or adjacent slices within
    /// the same file.
    pub fn from_requests<S: MultibufferDocumentStore>(
        store: &mut S,
        requests: &[ExcerptSliceRequest],
    ) -> Result<Self, MultibufferError> {
        let mut file_order: Vec<DocumentId> = Vec::new();
        let mut resource_to_doc: HashMap<ResourceId, DocumentId> = HashMap::new();
        let mut grouped: HashMap<DocumentId, Vec<(usize, usize, usize)>> = HashMap::new();

        for req in requests {
            let doc_id = if let Some(existing) = resource_to_doc.get(&req.resource) {
                existing.clone()
            } else {
                let opened = store
                    .open_resource(&req.resource)
                    .map_err(|message| MultibufferError::OpenFailed {
                        resource: req.resource.clone(),
                        message,
                    })?;
                resource_to_doc.insert(req.resource.clone(), opened.clone());
                file_order.push(opened.clone());
                opened
            };
            grouped
                .entry(doc_id)
                .or_default()
                .push((req.start_line, req.end_line, req.context_lines));
        }

        let mut excerpts = Vec::new();
        let mut next_excerpt_id = 0usize;

        for doc_id in &file_order {
            let total_lines = store.document_line_count(doc_id).unwrap_or(0);
            let resource = store
                .document_resource(doc_id)
                .unwrap_or_else(|| ResourceId::local(""));
            let ranges = grouped
                .get(doc_id)
                .map(|reqs| merge_expanded_ranges(reqs, total_lines))
                .unwrap_or_default();

            for line_range in ranges {
                excerpts.push(Excerpt {
                    excerpt_id: next_excerpt_id,
                    document_id: doc_id.clone(),
                    resource: resource.clone(),
                    line_range,
                });
                next_excerpt_id += 1;
            }
        }

        let mut projection = Self {
            file_order,
            excerpts,
            rows: Vec::new(),
        };
        projection.refresh(store);
        Ok(projection)
    }

    pub fn file_order(&self) -> &[DocumentId] {
        &self.file_order
    }

    pub fn excerpts(&self) -> &[Excerpt] {
        &self.excerpts
    }

    pub fn rows(&self) -> &[MultibufferRow] {
        &self.rows
    }

    pub fn row(&self, row_index: usize) -> Option<&MultibufferRow> {
        self.rows.get(row_index)
    }

    /// Recompute all virtual display rows from the live `DocumentStore` state.
    pub fn refresh<S: MultibufferDocumentStore>(&mut self, store: &S) {
        let mut excerpts_by_doc: BTreeMap<usize, Vec<&Excerpt>> = BTreeMap::new();
        let doc_order_index: HashMap<&DocumentId, usize> = self
            .file_order
            .iter()
            .enumerate()
            .map(|(i, id)| (id, i))
            .collect();

        for excerpt in &self.excerpts {
            if let Some(&order_idx) = doc_order_index.get(&excerpt.document_id) {
                excerpts_by_doc.entry(order_idx).or_default().push(excerpt);
            }
        }

        let mut rows = Vec::new();

        for (order_idx, doc_excerpts) in excerpts_by_doc {
            let doc_id = &self.file_order[order_idx];
            let resource = store
                .document_resource(doc_id)
                .or_else(|| doc_excerpts.first().map(|e| e.resource.clone()))
                .unwrap_or_else(|| ResourceId::local(""));
            let dirty = store.document_is_dirty(doc_id);
            let revision = store.document_revision(doc_id).unwrap_or_default();
            let total_lines = store.document_line_count(doc_id).unwrap_or(0);

            rows.push(MultibufferRow::FileHeader {
                document_id: doc_id.clone(),
                resource: resource.clone(),
                dirty,
                revision,
                excerpt_count: doc_excerpts.len(),
            });

            let mut prev_end: Option<usize> = None;
            for excerpt in doc_excerpts {
                let start = excerpt.line_range.start.min(total_lines);
                let end = excerpt.line_range.end.min(total_lines);

                if let Some(prev) = prev_end
                    && start > prev
                {
                    rows.push(MultibufferRow::Separator {
                        document_id: doc_id.clone(),
                        resource: resource.clone(),
                        skipped_lines: start - prev,
                    });
                }

                for doc_line in start..end {
                    if let Some(info) = store.document_line_info(doc_id, doc_line) {
                        rows.push(MultibufferRow::ExcerptLine {
                            excerpt_id: excerpt.excerpt_id,
                            document_id: doc_id.clone(),
                            resource: resource.clone(),
                            doc_line,
                            byte_range: info.byte_range,
                            full_line_byte_range: info.full_line_byte_range,
                            text: info.text,
                        });
                    }
                }
                prev_end = Some(end);
            }
        }

        self.rows = rows;
    }

    /// Replace the entire content (excluding line terminator) of an editable row in the
    /// underlying shared `DocumentStore`. Inserting `\n` inside `new_text` dynamically
    /// expands this excerpt and shifts all subsequent excerpts in the same file.
    pub fn replace_row_text<S: MultibufferDocumentStore>(
        &mut self,
        store: &mut S,
        row_index: usize,
        new_text: &str,
    ) -> Result<DocRevision, MultibufferError> {
        let (excerpt_id, document_id, doc_line, byte_range) =
            self.resolve_editable_row(row_index)?;

        let added_newlines = count_newlines(new_text) as isize;

        let new_revision = store
            .apply_byte_edit(&document_id, byte_range, new_text)
            .map_err(|message| MultibufferError::EditFailed {
                document_id: document_id.clone(),
                message,
            })?;

        self.adjust_excerpts_after_line_delta(&document_id, excerpt_id, doc_line, added_newlines);
        self.refresh(store);
        Ok(new_revision)
    }

    /// Edit a UTF-8 byte sub-range within an editable row (0-based relative to the row's start).
    /// Supports both single-line typing and inserting/deleting newlines.
    pub fn edit_in_row<S: MultibufferDocumentStore>(
        &mut self,
        store: &mut S,
        row_index: usize,
        col_byte_range: Range<usize>,
        replacement: &str,
    ) -> Result<DocRevision, MultibufferError> {
        let (excerpt_id, document_id, doc_line, byte_range) =
            self.resolve_editable_row(row_index)?;

        let line_len = byte_range.end.saturating_sub(byte_range.start);
        if col_byte_range.start > col_byte_range.end || col_byte_range.end > line_len {
            return Err(MultibufferError::InvalidColumnRange {
                start: col_byte_range.start,
                end: col_byte_range.end,
                line_len,
            });
        }

        let abs_range = (byte_range.start + col_byte_range.start)
            ..(byte_range.start + col_byte_range.end);
        let added_newlines = count_newlines(replacement) as isize;

        let new_revision = store
            .apply_byte_edit(&document_id, abs_range, replacement)
            .map_err(|message| MultibufferError::EditFailed {
                document_id: document_id.clone(),
                message,
            })?;

        self.adjust_excerpts_after_line_delta(&document_id, excerpt_id, doc_line, added_newlines);
        self.refresh(store);
        Ok(new_revision)
    }

    /// Delete an entire line (including its line terminator) from the underlying document,
    /// shrinking the containing excerpt and shifting subsequent excerpts up by 1 line.
    pub fn delete_row<S: MultibufferDocumentStore>(
        &mut self,
        store: &mut S,
        row_index: usize,
    ) -> Result<DocRevision, MultibufferError> {
        let row_count = self.rows.len();
        let Some(row) = self.rows.get(row_index) else {
            return Err(MultibufferError::RowOutOfBounds {
                row_index,
                row_count,
            });
        };
        let MultibufferRow::ExcerptLine {
            excerpt_id,
            document_id,
            doc_line,
            byte_range,
            full_line_byte_range,
            ..
        } = row.clone()
        else {
            return Err(MultibufferError::RowNotEditable { row_index });
        };

        let had_newline = full_line_byte_range.end > byte_range.end;
        let delta = if had_newline { -1isize } else { 0isize };

        let new_revision = store
            .apply_byte_edit(&document_id, full_line_byte_range, "")
            .map_err(|message| MultibufferError::EditFailed {
                document_id: document_id.clone(),
                message,
            })?;

        if delta != 0 {
            self.adjust_excerpts_after_line_delta(&document_id, excerpt_id, doc_line, delta);
        }
        self.refresh(store);
        Ok(new_revision)
    }

    /// Save every modified document in this multibuffer independently, returning a
    /// `SaveFileOutcome` per modified file (never silently overwriting external disk writes).
    pub fn save_all<S: MultibufferDocumentStore>(&mut self, store: &mut S) -> Vec<SaveFileOutcome> {
        let mut outcomes = Vec::new();
        let mut seen = HashSet::new();

        for doc_id in &self.file_order {
            if !seen.insert(doc_id.clone()) {
                continue;
            }
            if !store.document_is_dirty(doc_id) {
                continue;
            }
            let resource = store
                .document_resource(doc_id)
                .unwrap_or_else(|| ResourceId::local(""));
            match store.save_document(doc_id) {
                Ok(new_revision) => outcomes.push(SaveFileOutcome {
                    resource,
                    ok: true,
                    error: None,
                    new_revision: Some(new_revision),
                }),
                Err(err) => outcomes.push(SaveFileOutcome {
                    resource,
                    ok: false,
                    error: Some(err),
                    new_revision: None,
                }),
            }
        }

        self.refresh(store);
        outcomes
    }

    fn resolve_editable_row(
        &self,
        row_index: usize,
    ) -> Result<(usize, DocumentId, usize, Range<usize>), MultibufferError> {
        let row_count = self.rows.len();
        let Some(row) = self.rows.get(row_index) else {
            return Err(MultibufferError::RowOutOfBounds {
                row_index,
                row_count,
            });
        };
        match row {
            MultibufferRow::ExcerptLine {
                excerpt_id,
                document_id,
                doc_line,
                byte_range,
                ..
            } => Ok((*excerpt_id, document_id.clone(), *doc_line, byte_range.clone())),
            MultibufferRow::FileHeader { .. } | MultibufferRow::Separator { .. } => {
                Err(MultibufferError::RowNotEditable { row_index })
            }
        }
    }

    fn adjust_excerpts_after_line_delta(
        &mut self,
        document_id: &DocumentId,
        edited_excerpt_id: usize,
        edited_doc_line: usize,
        delta: isize,
    ) {
        if delta == 0 {
            return;
        }
        for excerpt in &mut self.excerpts {
            if &excerpt.document_id != document_id {
                continue;
            }
            if excerpt.excerpt_id == edited_excerpt_id {
                let new_end = shift_usize(excerpt.line_range.end, delta);
                excerpt.line_range.end = new_end.max(excerpt.line_range.start);
            } else if excerpt.line_range.start > edited_doc_line {
                excerpt.line_range.start = shift_usize(excerpt.line_range.start, delta);
                excerpt.line_range.end = shift_usize(excerpt.line_range.end, delta);
            }
        }
    }
}

/// Alias matching the architecture spec (`ExcerptProjection` / `MultibufferProjection`).
pub type ExcerptProjection = MultibufferProjection;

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
        let buf = lock.read().unwrap();
        Some(buf.resource().clone())
    }

    fn document_revision(&self, doc_id: &DocumentId) -> Option<DocRevision> {
        let lock = self.get(doc_id)?;
        let buf = lock.read().unwrap();
        Some(buf.revision())
    }

    fn document_is_dirty(&self, doc_id: &DocumentId) -> bool {
        self.get(doc_id)
            .map(|lock| lock.read().unwrap().is_dirty())
            .unwrap_or(false)
    }

    fn document_line_count(&self, doc_id: &DocumentId) -> Option<usize> {
        let lock = self.get(doc_id)?;
        let buf = lock.read().unwrap();
        Some(buf.len_lines())
    }

    fn document_line_info(&self, doc_id: &DocumentId, line: usize) -> Option<DocumentLineInfo> {
        let lock = self.get(doc_id)?;
        let buf = lock.read().unwrap();
        let byte_range = buf.line_byte_range(line)?;
        let full_line_byte_range = buf.line_byte_range_with_newline(line)?;
        let text = buf.line_text(line)?;
        Some(DocumentLineInfo {
            byte_range,
            full_line_byte_range,
            text,
        })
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
}

fn count_newlines(text: &str) -> usize {
    text.bytes().filter(|&b| b == b'\n').count()
}

fn shift_usize(value: usize, delta: isize) -> usize {
    if delta >= 0 {
        value.saturating_add(delta as usize)
    } else {
        value.saturating_sub(delta.unsigned_abs())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "aexus-review-excerpt-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn merge_expanded_ranges_clamps_and_merges_overlapping_and_adjacent() {
        // Overlapping ±8 ranges: [10..=12] -> 2..21, [20..=22] -> 12..31 => merged 2..31
        let merged = merge_expanded_ranges(&[(10, 12, 8), (20, 22, 8)], 100);
        assert_eq!(merged, vec![2..31]);

        // Adjacent ±8 ranges: [0..=2] -> 0..11, [19..=20] -> 11..29 => adjacent, merged 0..29
        let adjacent = merge_expanded_ranges(&[(0, 2, 8), (19, 20, 8)], 100);
        assert_eq!(adjacent, vec![0..29]);

        // Clamping at file bounds + non-overlapping gap
        let clamped = merge_expanded_ranges(&[(2, 3, 8), (45, 48, 8)], 50);
        assert_eq!(clamped, vec![0..12, 37..50]);
    }

    #[test]
    fn twenty_file_editable_multibuffer_merges_edits_shifts_and_respects_disk_conflicts() {
        let dir = make_temp_dir("20files");
        let mut paths = Vec::with_capacity(20);
        let mut resources = Vec::with_capacity(20);

        for file_idx in 0..20 {
            let path = dir.join(format!("file_{file_idx:02}.rs"));
            let content = (0..50)
                .map(|line| format!("// file {file_idx:02} line {line:02}"))
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            fs::write(&path, &content).unwrap();
            resources.push(ResourceId::local(path.to_string_lossy().into_owned()));
            paths.push(path);
        }

        let store = DocumentStore::new();

        // Pre-open file_00 as a normal single-file tab to verify shared buffer & DocRevision.
        let normal_tab_doc_id = store.open_local(&paths[0]).unwrap();
        let initial_tab_rev = store
            .list_tabs()
            .into_iter()
            .find(|t| t.document_id == normal_tab_doc_id)
            .unwrap()
            .revision;

        // Build slice requests across all 20 files:
        // - file_00 has 2 overlapping requests (lines 10..=12 and 20..=22, default ±8 -> 2..31)
        //   plus 1 separate request (lines 45..=46, default ±8 -> 37..51 clamped to file lines)
        // - files 01..=19 each have 1 slice request (lines 15..=16, default ±8 -> 7..25)
        let mut requests = vec![
            ExcerptSliceRequest::new(resources[0].clone(), 10, 12),
            ExcerptSliceRequest::new(resources[0].clone(), 20, 22),
            ExcerptSliceRequest::new(resources[0].clone(), 45, 46),
        ];
        for res in &resources[1..] {
            requests.push(ExcerptSliceRequest::new(res.clone(), 15, 16));
        }

        let mut session = MultibufferSession::open(store.clone(), &requests).unwrap();

        // Verify all 20 files are present in display order.
        assert_eq!(session.file_order().len(), 20);
        assert_eq!(session.file_order()[0], normal_tab_doc_id);

        let file0_excerpts: Vec<&Excerpt> = session
            .excerpts()
            .iter()
            .filter(|e| e.document_id == normal_tab_doc_id)
            .collect();
        assert_eq!(
            file0_excerpts.len(),
            2,
            "overlapping slices in file_00 must merge into 1 excerpt, leaving 2 total"
        );
        assert_eq!(file0_excerpts[0].line_range, 2..31);
        assert_eq!(file0_excerpts[1].line_range.start, 37);

        // Verify a Separator row exists between file_00's two non-overlapping excerpts.
        assert!(session.rows().iter().any(|r| matches!(
            r,
            MultibufferRow::Separator {
                document_id,
                skipped_lines: 6,
                ..
            } if document_id == &normal_tab_doc_id
        )));

        // Verify editing a row in file_00 updates the exact same DocumentStore buffer & DocRevision.
        let target_row_idx = session
            .rows()
            .iter()
            .position(|r| matches!(
                r,
                MultibufferRow::ExcerptLine {
                    document_id,
                    doc_line: 10,
                    ..
                } if document_id == &normal_tab_doc_id
            ))
            .expect("line 10 of file_00 must be projected");

        let rev_after_edit = session
            .replace_row_text(target_row_idx, "// file 00 line 10 EDITED")
            .unwrap();
        assert!(rev_after_edit > initial_tab_rev);

        // Confirm normal tab immediately sees the new revision, dirty flag, and edited text!
        let tab0 = store
            .list_tabs()
            .into_iter()
            .find(|t| t.document_id == normal_tab_doc_id)
            .unwrap();
        assert_eq!(tab0.revision, rev_after_edit);
        assert!(tab0.dirty);
        assert_eq!(
            store
                .get(&normal_tab_doc_id)
                .unwrap()
                .read()
                .unwrap()
                .line_text(10)
                .as_deref(),
            Some("// file 00 line 10 EDITED")
        );

        // Insert 2 newlines inside excerpt #0 of file_00 and verify excerpt #1 shifts cleanly by +2!
        let old_second_start = session
            .excerpts()
            .iter()
            .filter(|e| e.document_id == normal_tab_doc_id)
            .nth(1)
            .unwrap()
            .line_range
            .start;

        session
            .replace_row_text(
                target_row_idx,
                "// file 00 line 10 EDITED\n// inserted_a\n// inserted_b",
            )
            .unwrap();

        let file0_excerpts_after: Vec<&Excerpt> = session
            .excerpts()
            .iter()
            .filter(|e| e.document_id == normal_tab_doc_id)
            .collect();
        assert_eq!(file0_excerpts_after[0].line_range, 2..33);
        assert_eq!(file0_excerpts_after[1].line_range.start, old_second_start + 2);

        // Verify the first line of excerpt #1 still points to the exact original line 37 content!
        let shifted_first_line = session.rows().iter().find_map(|r| match r {
            MultibufferRow::ExcerptLine {
                excerpt_id,
                doc_line,
                text,
                ..
            } if *excerpt_id == file0_excerpts_after[1].excerpt_id
                && *doc_line == old_second_start + 2 =>
            {
                Some(text.clone())
            }
            _ => None,
        });
        assert_eq!(
            shifted_first_line.as_deref(),
            Some("// file 00 line 37"),
            "subsequent excerpt must shift cleanly and keep pointing to original line 37"
        );

        // Also edit file_05 and file_12 through the multibuffer.
        let row_file5 = session
            .rows()
            .iter()
            .position(|r| matches!(
                r,
                MultibufferRow::ExcerptLine { resource, doc_line: 15, .. }
                    if resource == &resources[5]
            ))
            .unwrap();
        session
            .replace_row_text(row_file5, "// file 05 line 15 EDITED")
            .unwrap();

        let row_file12 = session
            .rows()
            .iter()
            .position(|r| matches!(
                r,
                MultibufferRow::ExcerptLine { resource, doc_line: 15, .. }
                    if resource == &resources[12]
            ))
            .unwrap();
        session
            .replace_row_text(row_file12, "// file 12 line 15 EDITED")
            .unwrap();

        // Simulate an external process modifying file_05 on disk before save_all().
        let external_disk_content = "// externally written by another tool\n";
        fs::write(&paths[5], external_disk_content).unwrap();

        let outcomes = session.save_all();
        assert_eq!(outcomes.len(), 3, "only the 3 modified files should be saved");

        let out0 = outcomes.iter().find(|o| o.resource == resources[0]).unwrap();
        assert!(out0.ok, "file_00 should save cleanly: {:?}", out0.error);
        assert!(out0.new_revision.is_some());

        let out5 = outcomes.iter().find(|o| o.resource == resources[5]).unwrap();
        assert!(
            !out5.ok,
            "file_05 MUST fail save due to external disk conflict"
        );
        assert!(
            out5.error
                .as_deref()
                .unwrap_or("")
                .contains("external modification conflict")
        );

        let out12 = outcomes
            .iter()
            .find(|o| o.resource == resources[12])
            .unwrap();
        assert!(out12.ok, "file_12 should save cleanly: {:?}", out12.error);

        // Verify disk contents: file_00 and file_12 persisted; file_05 was NOT clobbered!
        assert!(
            fs::read_to_string(&paths[0])
                .unwrap()
                .contains("// inserted_b")
        );
        assert_eq!(
            fs::read_to_string(&paths[5]).unwrap(),
            external_disk_content
        );
        assert!(
            fs::read_to_string(&paths[12])
                .unwrap()
                .contains("// file 12 line 15 EDITED")
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
