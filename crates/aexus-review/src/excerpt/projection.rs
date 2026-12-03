//! Core editable multi-file slice projection (`MultibufferProjection`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Range;

use aexus_contract::{
    DocRevision, DocumentId, ExcerptSliceRequest, ResourceId, SaveFileOutcome,
};

use super::{
    Excerpt, MultibufferDocumentStore, MultibufferError, MultibufferRow, merge_expanded_ranges,
};

/// Editable multi-file slice projection backed directly by a shared `DocumentStore`.
#[derive(Debug, Clone, Default)]
pub struct MultibufferProjection {
    /// Ordered list of unique documents in display order.
    file_order: Vec<DocumentId>,
    /// Merged excerpts across all files.
    excerpts: Vec<Excerpt>,
    /// Projected unified display rows.
    rows: Vec<MultibufferRow>,
    /// Last projected `DocRevision` per document (detects external edits before byte-range splices).
    doc_revisions: HashMap<DocumentId, DocRevision>,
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
            doc_revisions: HashMap::new(),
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
        self.doc_revisions.clear();

        for (order_idx, doc_excerpts) in excerpts_by_doc {
            let doc_id = &self.file_order[order_idx];
            let resource = store
                .document_resource(doc_id)
                .or_else(|| doc_excerpts.first().map(|e| e.resource.clone()))
                .unwrap_or_else(|| ResourceId::local(""));
            let dirty = store.document_is_dirty(doc_id);
            let revision = store.document_revision(doc_id).unwrap_or_default();
            let total_lines = store.document_line_count(doc_id).unwrap_or(0);
            self.doc_revisions.insert(doc_id.clone(), revision);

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

                for (doc_line, info) in store.document_lines_info(doc_id, start..end) {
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
        let row_index = self.ensure_fresh_row(store, row_index)?;
        let (excerpt_id, document_id, doc_line, byte_range) =
            self.resolve_editable_row(row_index)?;

        let old_total_lines = store.document_line_count(&document_id);
        let old_full_end = match self.rows.get(row_index) {
            Some(MultibufferRow::ExcerptLine {
                full_line_byte_range,
                ..
            }) => full_line_byte_range.end,
            _ => byte_range.end,
        };
        let normalized_newlines = count_normalized_newlines(new_text) as isize;

        let new_revision = store
            .apply_byte_edit(&document_id, byte_range, new_text)
            .map_err(|message| MultibufferError::EditFailed {
                document_id: document_id.clone(),
                message,
            })?;

        let new_total_lines = store.document_line_count(&document_id);
        let line_delta = match (old_total_lines, new_total_lines) {
            (Some(old_n), Some(new_n)) => new_n as isize - old_n as isize,
            _ => normalized_newlines,
        };
        if line_delta == 0 && normalized_newlines == 0 && new_total_lines == old_total_lines {
            self.refresh_single_line_in_place(store, &document_id, row_index, old_full_end);
        } else {
            self.adjust_excerpts_after_line_delta(
                &document_id,
                excerpt_id,
                doc_line,
                line_delta,
            );
            if let Some(total) = new_total_lines {
                self.normalize_doc_excerpts(&document_id, total);
            }
            self.refresh(store);
        }
        self.doc_revisions.insert(document_id, new_revision);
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
        let row_index = self.ensure_fresh_row(store, row_index)?;
        let (excerpt_id, document_id, doc_line, byte_range) =
            self.resolve_editable_row(row_index)?;

        let line_len = byte_range.end.saturating_sub(byte_range.start);
        let valid_char_boundaries = match self.rows.get(row_index) {
            Some(MultibufferRow::ExcerptLine { text, .. }) => {
                text.len() == line_len
                    && text.is_char_boundary(col_byte_range.start)
                    && text.is_char_boundary(col_byte_range.end)
            }
            _ => false,
        };
        if col_byte_range.start > col_byte_range.end
            || col_byte_range.end > line_len
            || !valid_char_boundaries
        {
            return Err(MultibufferError::InvalidColumnRange {
                start: col_byte_range.start,
                end: col_byte_range.end,
                line_len,
            });
        }

        let old_total_lines = store.document_line_count(&document_id);
        let old_full_end = match self.rows.get(row_index) {
            Some(MultibufferRow::ExcerptLine {
                full_line_byte_range,
                ..
            }) => full_line_byte_range.end,
            _ => byte_range.end,
        };
        let abs_range = (byte_range.start + col_byte_range.start)
            ..(byte_range.start + col_byte_range.end);
        let normalized_newlines = count_normalized_newlines(replacement) as isize;

        let new_revision = store
            .apply_byte_edit(&document_id, abs_range, replacement)
            .map_err(|message| MultibufferError::EditFailed {
                document_id: document_id.clone(),
                message,
            })?;

        let new_total_lines = store.document_line_count(&document_id);
        let line_delta = match (old_total_lines, new_total_lines) {
            (Some(old_n), Some(new_n)) => new_n as isize - old_n as isize,
            _ => normalized_newlines,
        };
        if line_delta == 0 && normalized_newlines == 0 && new_total_lines == old_total_lines {
            self.refresh_single_line_in_place(store, &document_id, row_index, old_full_end);
        } else {
            self.adjust_excerpts_after_line_delta(
                &document_id,
                excerpt_id,
                doc_line,
                line_delta,
            );
            if let Some(total) = new_total_lines {
                self.normalize_doc_excerpts(&document_id, total);
            }
            self.refresh(store);
        }
        self.doc_revisions.insert(document_id, new_revision);
        Ok(new_revision)
    }

    /// Delete an entire line (including its line terminator) from the underlying document,
    /// shrinking the containing excerpt and shifting subsequent excerpts up by 1 line.
    pub fn delete_row<S: MultibufferDocumentStore>(
        &mut self,
        store: &mut S,
        row_index: usize,
    ) -> Result<DocRevision, MultibufferError> {
        let row_index = self.ensure_fresh_row(store, row_index)?;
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
        let (delete_byte_range, delta) = if had_newline {
            (full_line_byte_range, -1isize)
        } else if doc_line > 0
            && let Some(prev_info) = store.document_line_info(&document_id, doc_line - 1)
            && prev_info.full_line_byte_range.end == full_line_byte_range.start
            && prev_info.full_line_byte_range.end > prev_info.byte_range.end
        {
            (prev_info.byte_range.end..full_line_byte_range.end, -1isize)
        } else {
            (full_line_byte_range, 0isize)
        };

        let new_revision = store
            .apply_byte_edit(&document_id, delete_byte_range, "")
            .map_err(|message| MultibufferError::EditFailed {
                document_id: document_id.clone(),
                message,
            })?;

        if delta != 0 {
            self.adjust_excerpts_after_line_delta(&document_id, excerpt_id, doc_line, delta);
        }
        if let Some(total) = store.document_line_count(&document_id) {
            self.normalize_doc_excerpts(&document_id, total);
        }
        self.refresh(store);
        self.doc_revisions.insert(document_id, new_revision);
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

    /// Expand a `MultibufferRow::Separator` gap at `row_index` by `step_lines` from both adjacent
    /// excerpts (or bridge the entire gap when `step_lines == 0` or `skipped_lines <= step_lines * 2`).
    /// Automatically merges the two excerpts when they touch.
    pub fn expand_separator<S: MultibufferDocumentStore>(
        &mut self,
        store: &S,
        row_index: usize,
        step_lines: usize,
    ) -> Result<usize, MultibufferError> {
        let row_count = self.rows.len();
        let Some(row) = self.rows.get(row_index) else {
            return Err(MultibufferError::RowOutOfBounds {
                row_index,
                row_count,
            });
        };
        let MultibufferRow::Separator {
            document_id,
            skipped_lines,
            ..
        } = row.clone()
        else {
            return Err(MultibufferError::RowNotEditable { row_index });
        };

        let prev_excerpt_id = self.rows[..row_index].iter().rev().find_map(|r| match r {
            MultibufferRow::ExcerptLine {
                excerpt_id,
                document_id: d,
                ..
            } if d == &document_id => Some(*excerpt_id),
            _ => None,
        });
        let next_excerpt_id = self.rows[(row_index + 1)..].iter().find_map(|r| match r {
            MultibufferRow::ExcerptLine {
                excerpt_id,
                document_id: d,
                ..
            } if d == &document_id => Some(*excerpt_id),
            _ => None,
        });

        let (Some(prev_id), Some(next_id)) = (prev_excerpt_id, next_excerpt_id) else {
            return Ok(0);
        };
        let Some(prev_pos) = self.excerpts.iter().position(|e| e.excerpt_id == prev_id) else {
            return Ok(0);
        };
        let Some(next_pos) = self.excerpts.iter().position(|e| e.excerpt_id == next_id) else {
            return Ok(0);
        };

        let prev_end = self.excerpts[prev_pos].line_range.end;
        let next_start = self.excerpts[next_pos].line_range.start;
        let next_end = self.excerpts[next_pos].line_range.end;
        let gap = next_start.saturating_sub(prev_end).max(skipped_lines);

        let revealed = if step_lines == 0 || gap <= step_lines.saturating_mul(2) {
            self.excerpts[prev_pos].line_range.end = next_end;
            self.excerpts.remove(next_pos);
            gap
        } else {
            self.excerpts[prev_pos].line_range.end = prev_end + step_lines;
            self.excerpts[next_pos].line_range.start = next_start - step_lines;
            step_lines * 2
        };

        self.refresh(store);
        Ok(revealed)
    }

    /// Expand the leading and/or trailing boundaries of `document_id`'s excerpts toward the
    /// start (`0`) and end (`total_lines`) of the underlying document.
    pub fn expand_document_edges<S: MultibufferDocumentStore>(
        &mut self,
        store: &S,
        document_id: &DocumentId,
        before_first: usize,
        after_last: usize,
    ) -> usize {
        let total_lines = store.document_line_count(document_id).unwrap_or(0);
        if total_lines == 0 || (before_first == 0 && after_last == 0) {
            return 0;
        }
        let doc_positions: Vec<usize> = self
            .excerpts
            .iter()
            .enumerate()
            .filter_map(|(i, e)| (&e.document_id == document_id).then_some(i))
            .collect();
        let (Some(&first_idx), Some(&last_idx)) = (doc_positions.first(), doc_positions.last())
        else {
            return 0;
        };

        let mut revealed = 0usize;
        if before_first > 0 {
            let old_start = self.excerpts[first_idx].line_range.start;
            let new_start = old_start.saturating_sub(before_first);
            revealed += old_start - new_start;
            self.excerpts[first_idx].line_range.start = new_start;
        }
        if after_last > 0 {
            let old_end = self.excerpts[last_idx].line_range.end.min(total_lines);
            let new_end = (old_end + after_last).min(total_lines);
            revealed += new_end.saturating_sub(old_end);
            self.excerpts[last_idx].line_range.end = new_end;
        }
        if revealed > 0 {
            self.normalize_doc_excerpts(document_id, total_lines);
            self.refresh(store);
        }
        revealed
    }

    fn ensure_fresh_row<S: MultibufferDocumentStore>(
        &mut self,
        store: &S,
        row_index: usize,
    ) -> Result<usize, MultibufferError> {
        let row_count = self.rows.len();
        let Some(row) = self.rows.get(row_index) else {
            return Err(MultibufferError::RowOutOfBounds {
                row_index,
                row_count,
            });
        };
        let (document_id, doc_line) = match row {
            MultibufferRow::ExcerptLine {
                document_id,
                doc_line,
                ..
            } => (document_id.clone(), *doc_line),
            MultibufferRow::FileHeader { .. } | MultibufferRow::Separator { .. } => {
                return Err(MultibufferError::RowNotEditable { row_index });
            }
        };

        if let (Some(&cached_rev), Some(live_rev)) = (
            self.doc_revisions.get(&document_id),
            store.document_revision(&document_id),
        ) && cached_rev != live_rev
        {
            if let Some(total) = store.document_line_count(&document_id) {
                self.normalize_doc_excerpts(&document_id, total);
            }
            self.refresh(store);
            if let Some(new_idx) = self.rows.iter().position(|r| {
                matches!(
                    r,
                    MultibufferRow::ExcerptLine {
                        document_id: d,
                        doc_line: ln,
                        ..
                    } if d == &document_id && *ln == doc_line
                )
            }) {
                return Ok(new_idx);
            }
            return Err(MultibufferError::EditFailed {
                document_id,
                message: "underlying document changed externally; projection refreshed".to_owned(),
            });
        }
        Ok(row_index)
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

    /// Fast-path O(rows_in_edited_doc) incremental update for single-line edits (`delta_lines == 0`).
    fn refresh_single_line_in_place<S: MultibufferDocumentStore>(
        &mut self,
        store: &S,
        document_id: &DocumentId,
        edited_row_index: usize,
        old_full_line_end: usize,
    ) {
        let dirty = store.document_is_dirty(document_id);
        let revision = store.document_revision(document_id).unwrap_or_default();
        self.doc_revisions.insert(document_id.clone(), revision);
        let Some(MultibufferRow::ExcerptLine { doc_line, .. }) = self.rows.get(edited_row_index)
        else {
            self.refresh(store);
            return;
        };
        let edited_doc_line = *doc_line;
        let Some(updated_info) = store.document_line_info(document_id, edited_doc_line) else {
            self.refresh(store);
            return;
        };
        let actual_byte_delta =
            updated_info.full_line_byte_range.end as isize - old_full_line_end as isize;

        for (idx, row) in self.rows.iter_mut().enumerate() {
            match row {
                MultibufferRow::FileHeader {
                    document_id: d,
                    dirty: h_dirty,
                    revision: h_rev,
                    ..
                } if d == document_id => {
                    *h_dirty = dirty;
                    *h_rev = revision;
                }
                MultibufferRow::ExcerptLine {
                    document_id: d,
                    doc_line: row_doc_line,
                    byte_range,
                    full_line_byte_range,
                    text,
                    ..
                } if d == document_id => {
                    if idx == edited_row_index || *row_doc_line == edited_doc_line {
                        *byte_range = updated_info.byte_range.clone();
                        *full_line_byte_range = updated_info.full_line_byte_range.clone();
                        *text = updated_info.text.clone();
                    } else if *row_doc_line > edited_doc_line && actual_byte_delta != 0 {
                        byte_range.start = shift_usize(byte_range.start, actual_byte_delta);
                        byte_range.end = shift_usize(byte_range.end, actual_byte_delta);
                        full_line_byte_range.start =
                            shift_usize(full_line_byte_range.start, actual_byte_delta);
                        full_line_byte_range.end =
                            shift_usize(full_line_byte_range.end, actual_byte_delta);
                    }
                }
                _ => {}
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

    fn normalize_doc_excerpts(&mut self, document_id: &DocumentId, total_lines: usize) {
        let mut doc_excerpts: Vec<Excerpt> = Vec::new();
        for excerpt in &self.excerpts {
            if &excerpt.document_id != document_id {
                continue;
            }
            let start = excerpt.line_range.start.min(total_lines);
            let end = excerpt.line_range.end.min(total_lines).max(start);
            if start == end {
                continue;
            }
            if let Some(prev) = doc_excerpts.last_mut()
                && start <= prev.line_range.end
            {
                prev.line_range.end = prev.line_range.end.max(end);
            } else {
                let mut clamped = excerpt.clone();
                clamped.line_range = start..end;
                doc_excerpts.push(clamped);
            }
        }
        if doc_excerpts.is_empty()
            && total_lines > 0
            && let Some(first) = self
                .excerpts
                .iter()
                .find(|e| &e.document_id == document_id)
                .cloned()
        {
            let anchor = first.line_range.start.min(total_lines - 1);
            doc_excerpts.push(Excerpt {
                line_range: anchor..(anchor + 1),
                ..first
            });
        }

        let mut rebuilt = Vec::with_capacity(self.excerpts.len());
        let mut inserted = false;
        for excerpt in self.excerpts.drain(..) {
            if &excerpt.document_id == document_id {
                if !inserted {
                    rebuilt.extend(doc_excerpts.drain(..));
                    inserted = true;
                }
            } else {
                rebuilt.push(excerpt);
            }
        }
        self.excerpts = rebuilt;
    }
}

fn count_normalized_newlines(text: &str) -> usize {
    let bytes = text.as_bytes();
    let mut count = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            count += 1;
            if bytes.get(i + 1) == Some(&b'\n') {
                i += 2;
                continue;
            }
        } else if bytes[i] == b'\n' {
            count += 1;
        }
        i += 1;
    }
    count
}

fn shift_usize(value: usize, delta: isize) -> usize {
    if delta >= 0 {
        value.saturating_add(delta as usize)
    } else {
        value.saturating_sub(delta.unsigned_abs())
    }
}
