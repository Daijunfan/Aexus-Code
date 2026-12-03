use std::ops::Range;

use aexus_contract::{DocRevision, DocumentId};

use crate::buffer::DEFAULT_UNDO_COALESCE_WINDOW_MS;
use crate::error::DocError;
use crate::highlight::HighlightBackend;

use super::{DocChangeEvent, DocumentStore};

impl DocumentStore {
    pub fn begin_undo_group(&self, id: &DocumentId) -> Result<(), DocError> {
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;
        buf_lock
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .begin_undo_group();
        Ok(())
    }

    pub fn end_undo_group(&self, id: &DocumentId) -> Result<(), DocError> {
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;
        buf_lock
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .end_undo_group();
        Ok(())
    }

    pub fn break_undo_coalescing(&self, id: &DocumentId) {
        if let Some(buf_lock) = self.get(id) {
            buf_lock
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .break_undo_coalescing();
        }
    }

    /// Replace `range` (UTF-8 byte offsets) with `text` on document `id` using VS Code-grade
    /// word/deletion undo coalescing (`DEFAULT_UNDO_COALESCE_WINDOW_MS`).
    pub fn edit(
        &self,
        id: &DocumentId,
        range: Range<usize>,
        text: &str,
    ) -> Result<DocRevision, DocError> {
        self.edit_with_window(id, range, text, Some(DEFAULT_UNDO_COALESCE_WINDOW_MS))
    }

    /// Replace `range` with `text` as an explicit standalone undo group.
    pub fn edit_atomic(
        &self,
        id: &DocumentId,
        range: Range<usize>,
        text: &str,
    ) -> Result<DocRevision, DocError> {
        self.edit_with_window(id, range, text, None)
    }

    fn edit_with_window(
        &self,
        id: &DocumentId,
        range: Range<usize>,
        text: &str,
        coalesce_window_ms: Option<u64>,
    ) -> Result<DocRevision, DocError> {
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;

        let (
            prev_rev,
            revision,
            resource,
            hl_backend,
            hl_rope,
            sym_rope,
            ts_edit,
            clamped_range,
            inserted_len,
        ) = {
            let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
            if buf.image_format().is_some() {
                return Err(DocError::ReadOnlyImage(buf.resource().clone()));
            }
            let prev_rev = buf.revision();
            let start = buf.clamp_char_boundary(range.start);
            let end = buf.clamp_char_boundary(range.end).max(start);
            let (rev, ts_edit) =
                buf.replace_range_with_tree_edit(start..end, text, coalesce_window_ms, None);
            let inserted_len = ts_edit.new_end_byte - ts_edit.start_byte;
            let resource = buf.resource().clone();
            let backend = self
                .inner
                .background_indexing
                .then(|| HighlightBackend::from_path(&resource.path))
                .flatten();
            let sym_rope = self.inner.background_indexing.then(|| buf.rope().clone());
            let rope = backend.and_then(|_| sym_rope.clone());
            (
                prev_rev,
                rev,
                resource,
                backend,
                rope,
                sym_rope,
                ts_edit,
                start..end,
                inserted_len,
            )
        };

        self.promote_if_preview(id);

        if self.inner.background_indexing {
            if let (Some(backend), Some(rope)) = (hl_backend, hl_rope) {
                self.inner.highlighter.schedule_backend_rope(
                    id.clone(),
                    Some(prev_rev),
                    revision,
                    backend,
                    rope,
                    vec![ts_edit],
                );
            }
            if let Some(sym_rope) = sym_rope {
                self.inner
                    .symbol_index
                    .schedule(id.clone(), revision, resource.path.clone(), sym_rope);
            }
        }

        let _ = self.inner.changes_tx.send(DocChangeEvent::Edited {
            doc_id: id.clone(),
            resource,
            revision,
            byte_range: clamped_range,
            inserted_len,
        });

        Ok(revision)
    }

    /// Apply multiple sequential edits inside a single atomic undo group with one batched
    /// incremental highlight and debounced symbol update.
    pub fn edit_batch(
        &self,
        id: &DocumentId,
        edits: &[(Range<usize>, &str)],
    ) -> Result<DocRevision, DocError> {
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;

        if edits.is_empty() {
            return Ok(buf_lock.read().unwrap_or_else(|e| e.into_inner()).revision());
        }

        let reverse_disjoint_ascending = edits.len() >= 2
            && edits
                .windows(2)
                .all(|w| w[0].0.end <= w[1].0.start && w[0].0.start < w[1].0.start);

        let (
            prev_rev,
            revision,
            resource,
            hl_backend,
            hl_rope,
            sym_rope,
            ts_edits,
            span_range,
            total_ins,
        ) = {
            let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
            if buf.image_format().is_some() {
                return Err(DocError::ReadOnlyImage(buf.resource().clone()));
            }
            let prev_rev = buf.revision();
            let prev_coalesce = buf.take_coalesce_state();
            buf.begin_undo_group();
            let mut ts_edits = Vec::with_capacity(edits.len());
            let mut min_start = usize::MAX;
            let mut max_end = 0usize;
            let mut total_ins = 0usize;

            let mut apply_one = |(range, text): &(Range<usize>, &str)| {
                let start = buf.clamp_char_boundary(range.start);
                let end = buf.clamp_char_boundary(range.end).max(start);
                min_start = min_start.min(start);
                max_end = max_end.max(end);
                let (_rev, ts_edit) =
                    buf.replace_range_with_tree_edit(start..end, text, None, None);
                total_ins += ts_edit.new_end_byte - ts_edit.start_byte;
                ts_edits.push(ts_edit);
            };
            if reverse_disjoint_ascending {
                for item in edits.iter().rev() {
                    apply_one(item);
                }
            } else {
                for item in edits {
                    apply_one(item);
                }
            }
            buf.end_undo_group_coalesced(prev_coalesce, DEFAULT_UNDO_COALESCE_WINDOW_MS);

            let rev = buf.revision();
            let resource = buf.resource().clone();
            let backend = self
                .inner
                .background_indexing
                .then(|| HighlightBackend::from_path(&resource.path))
                .flatten();
            let sym_rope = self.inner.background_indexing.then(|| buf.rope().clone());
            let rope = backend.and_then(|_| sym_rope.clone());
            (
                prev_rev,
                rev,
                resource,
                backend,
                rope,
                sym_rope,
                ts_edits,
                min_start.min(max_end)..max_end,
                total_ins,
            )
        };

        self.promote_if_preview(id);

        if self.inner.background_indexing {
            if let (Some(backend), Some(rope)) = (hl_backend, hl_rope) {
                self.inner.highlighter.schedule_backend_rope(
                    id.clone(),
                    Some(prev_rev),
                    revision,
                    backend,
                    rope,
                    ts_edits,
                );
            }
            if let Some(sym_rope) = sym_rope {
                self.inner
                    .symbol_index
                    .schedule(id.clone(), revision, resource.path.clone(), sym_rope);
            }
        }

        let _ = self.inner.changes_tx.send(DocChangeEvent::Edited {
            doc_id: id.clone(),
            resource,
            revision,
            byte_range: span_range,
            inserted_len: total_ins,
        });

        Ok(revision)
    }

    /// Undo the latest edit group on document `id`.
    pub fn undo(&self, id: &DocumentId) -> Result<Option<DocRevision>, DocError> {
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;

        let result = {
            let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
            let prev_rev = buf.revision();
            buf.undo_with_tree_edits().map(|(rev, ts_edits)| {
                let resource = buf.resource().clone();
                let backend = self
                    .inner
                    .background_indexing
                    .then(|| HighlightBackend::from_path(&resource.path))
                    .flatten();
                let sym_rope = self.inner.background_indexing.then(|| buf.rope().clone());
                let rope = backend.and_then(|_| sym_rope.clone());
                (prev_rev, rev, resource, backend, rope, sym_rope, ts_edits)
            })
        };

        if let Some((prev_rev, revision, resource, hl_backend, hl_rope, sym_rope, ts_edits)) = result
        {
            if self.inner.background_indexing {
                if let (Some(backend), Some(rope)) = (hl_backend, hl_rope) {
                    self.inner.highlighter.schedule_backend_rope(
                        id.clone(),
                        Some(prev_rev),
                        revision,
                        backend,
                        rope,
                        ts_edits,
                    );
                }
                if let Some(sym_rope) = sym_rope {
                    self.inner
                        .symbol_index
                        .schedule(id.clone(), revision, resource.path.clone(), sym_rope);
                }
            }
            let _ = self.inner.changes_tx.send(DocChangeEvent::Undone {
                doc_id: id.clone(),
                resource,
                revision,
            });
            Ok(Some(revision))
        } else {
            Ok(None)
        }
    }

    /// Redo the most recently undone edit group on document `id`.
    pub fn redo(&self, id: &DocumentId) -> Result<Option<DocRevision>, DocError> {
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;

        let result = {
            let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
            let prev_rev = buf.revision();
            buf.redo_with_tree_edits().map(|(rev, ts_edits)| {
                let resource = buf.resource().clone();
                let backend = self
                    .inner
                    .background_indexing
                    .then(|| HighlightBackend::from_path(&resource.path))
                    .flatten();
                let sym_rope = self.inner.background_indexing.then(|| buf.rope().clone());
                let rope = backend.and_then(|_| sym_rope.clone());
                (prev_rev, rev, resource, backend, rope, sym_rope, ts_edits)
            })
        };

        if let Some((prev_rev, revision, resource, hl_backend, hl_rope, sym_rope, ts_edits)) = result
        {
            if self.inner.background_indexing {
                if let (Some(backend), Some(rope)) = (hl_backend, hl_rope) {
                    self.inner.highlighter.schedule_backend_rope(
                        id.clone(),
                        Some(prev_rev),
                        revision,
                        backend,
                        rope,
                        ts_edits,
                    );
                }
                if let Some(sym_rope) = sym_rope {
                    self.inner
                        .symbol_index
                        .schedule(id.clone(), revision, resource.path.clone(), sym_rope);
                }
            }
            let _ = self.inner.changes_tx.send(DocChangeEvent::Redone {
                doc_id: id.clone(),
                resource,
                revision,
            });
            Ok(Some(revision))
        } else {
            Ok(None)
        }
    }
}
