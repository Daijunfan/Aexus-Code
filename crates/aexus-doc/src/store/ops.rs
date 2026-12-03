use std::fs;
use std::path::Path;

use aexus_contract::{DocRevision, DocumentId, ResourceId, SaveFileOutcome};

use crate::buffer::content_hash_64;
use crate::error::DocError;
use crate::highlight::HighlightBackend;

use super::{DocChangeEvent, DocumentStore, read_disk_fingerprint, write_local_file_atomic};

impl DocumentStore {
    /// Reorder tab `id` to `target_index` in `tab_order` (clamped to valid range).
    pub fn reorder_tab(&self, id: &DocumentId, target_index: usize) -> bool {
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        let Some(cur_idx) = state.tab_order.iter().position(|d| d == id) else {
            return false;
        };
        let doc_id = state.tab_order.remove(cur_idx);
        let dst = target_index.min(state.tab_order.len());
        state.tab_order.insert(dst, doc_id);
        if cur_idx != dst {
            self.bump_tabs_version();
        }
        true
    }

    /// Activate the next tab in `tab_order` (wrapping around), returning the newly active `DocumentId`.
    pub fn activate_next_tab(&self) -> Option<DocumentId> {
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        if state.tab_order.is_empty() {
            return None;
        }
        let next_idx = match state
            .active_doc
            .as_ref()
            .and_then(|cur| state.tab_order.iter().position(|d| d == cur))
        {
            Some(idx) => (idx + 1) % state.tab_order.len(),
            None => 0,
        };
        let next = state.tab_order[next_idx].clone();
        if state.active_doc.as_ref() != Some(&next) {
            state.active_doc = Some(next.clone());
            self.bump_tabs_version();
        }
        Some(next)
    }

    /// Activate the previous tab in `tab_order` (wrapping around), returning the newly active `DocumentId`.
    pub fn activate_prev_tab(&self) -> Option<DocumentId> {
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        if state.tab_order.is_empty() {
            return None;
        }
        let prev_idx = match state
            .active_doc
            .as_ref()
            .and_then(|cur| state.tab_order.iter().position(|d| d == cur))
        {
            Some(0) | None => state.tab_order.len() - 1,
            Some(idx) => idx - 1,
        };
        let prev = state.tab_order[prev_idx].clone();
        if state.active_doc.as_ref() != Some(&prev) {
            state.active_doc = Some(prev.clone());
            self.bump_tabs_version();
        }
        Some(prev)
    }

    /// Activate tab by 0-based index (`Cmd+1..9` support).
    pub fn activate_tab_at(&self, index: usize) -> Option<DocumentId> {
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        let target = state.tab_order.get(index)?.clone();
        if state.active_doc.as_ref() != Some(&target) {
            state.active_doc = Some(target.clone());
            self.bump_tabs_version();
        }
        Some(target)
    }

    /// Save a local document to disk, preserving original BOM and `LineEnding`.
    ///
    /// **External-write conflict protection**: Unless `force == true`, checks the current
    /// on-disk content hash against the recorded `disk_hash`.
    pub fn save_local(&self, id: &DocumentId, force: bool) -> SaveFileOutcome {
        let Some(buf_lock) = self.get(id) else {
            return SaveFileOutcome {
                resource: ResourceId::local(""),
                ok: false,
                error: Some(format!("document not found: {id}")),
                new_revision: None,
            };
        };

        let (resource, expected_hash, bytes, snapshot_rev) = {
            let buf = buf_lock.read().unwrap_or_else(|e| e.into_inner());
            let resource = buf.resource().clone();
            if buf.image_format().is_some() {
                return SaveFileOutcome {
                    error: Some(DocError::ReadOnlyImage(resource.clone()).to_string()),
                    resource,
                    ok: false,
                    new_revision: None,
                };
            }
            if !resource.is_local() {
                return SaveFileOutcome {
                    resource,
                    ok: false,
                    error: Some("cannot save remote resource via save_local".to_owned()),
                    new_revision: None,
                };
            }
            if self.is_untitled(id) {
                return SaveFileOutcome {
                    resource,
                    ok: false,
                    error: Some(
                        "cannot save untitled document without a path; use save_as_local"
                            .to_owned(),
                    ),
                    new_revision: None,
                };
            }
            (resource, buf.disk_hash(), buf.to_disk_bytes(), buf.revision())
        };

        let path = Path::new(&resource.path);

        if !force
            && path.exists()
            && let Some(expected_hash) = expected_hash
        {
            match fs::read(path) {
                Ok(disk_bytes) => {
                    let actual_hash = content_hash_64(&disk_bytes);
                    if actual_hash != expected_hash {
                        return SaveFileOutcome {
                            resource,
                            ok: false,
                            error: Some(
                                "external modification conflict: file changed on disk since open/save"
                                    .to_owned(),
                            ),
                            new_revision: None,
                        };
                    }
                }
                Err(err) => {
                    return SaveFileOutcome {
                        resource,
                        ok: false,
                        error: Some(format!("failed to verify disk state before save: {err}")),
                        new_revision: None,
                    };
                }
            }
        }

        if let Err(err) = write_local_file_atomic(path, &bytes) {
            return SaveFileOutcome {
                resource,
                ok: false,
                error: Some(format!("failed to write file: {err}")),
                new_revision: None,
            };
        }

        let fingerprint = read_disk_fingerprint(path);
        let new_mtime_ms = fingerprint.map(|(ns, _)| (ns / 1_000_000) as u64);
        {
            let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
            let matches_written = buf.to_disk_bytes().as_slice() == bytes.as_slice();
            let _ = buf.record_saved_snapshot(snapshot_rev, &bytes, new_mtime_ms);
            if !matches_written {
                buf.ensure_dirty();
            }
        }
        if let Some(fp) = fingerprint {
            let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
            state.disk_fingerprints.insert(id.clone(), fp);
        }

        self.promote_if_preview(id);

        let _ = self.inner.changes_tx.send(DocChangeEvent::Saved {
            doc_id: id.clone(),
            resource: resource.clone(),
            revision: snapshot_rev,
        });

        SaveFileOutcome {
            resource,
            ok: true,
            error: None,
            new_revision: Some(snapshot_rev),
        }
    }

    /// Marks a remote SSH document as saved after SFTP write succeeds.
    ///
    /// Compares `buf.to_disk_bytes()` against `bytes_written` while holding the buffer write lock:
    /// - If the live buffer matches `bytes_written`, marks the current revision clean, promotes any
    ///   preview tab, emits `DocChangeEvent::Saved`, and returns `ok: true`.
    /// - If newer unsaved edits (or undo to an older baseline) occurred while SFTP was in flight,
    ///   updates the persisted remote baseline (`disk_hash`, `saved_rope_hash`, `saved_len_bytes`,
    ///   `saved_line_ending`, `saved_has_bom`), forces `dirty == true`, skips preview promotion and
    ///   `DocChangeEvent::Saved`, and returns `ok: false`.
    pub fn mark_remote_saved(
        &self,
        id: &DocumentId,
        bytes_written: &[u8],
    ) -> Option<SaveFileOutcome> {
        let buf_lock = self.get(id)?;
        let (resource, live_rev, matches_live) = {
            let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
            let resource = buf.resource().clone();
            if buf.image_format().is_some() {
                return Some(SaveFileOutcome {
                    error: Some(DocError::ReadOnlyImage(resource.clone()).to_string()),
                    resource,
                    ok: false,
                    new_revision: None,
                });
            }
            let matches_live = buf.to_disk_bytes().as_slice() == bytes_written;
            if matches_live {
                buf.mark_saved(None, content_hash_64(bytes_written));
            } else {
                if let Err(err) =
                    buf.record_saved_snapshot(DocRevision::new(0), bytes_written, None)
                {
                    buf.ensure_dirty();
                    return Some(SaveFileOutcome {
                        resource,
                        ok: false,
                        error: Some(format!("invalid UTF-8 in remote saved bytes: {err}")),
                        new_revision: None,
                    });
                }
                buf.ensure_dirty();
            }
            (resource, buf.revision(), matches_live)
        };
        if matches_live {
            self.promote_if_preview(id);
            let _ = self.inner.changes_tx.send(DocChangeEvent::Saved {
                doc_id: id.clone(),
                resource: resource.clone(),
                revision: live_rev,
            });
            Some(SaveFileOutcome {
                resource,
                ok: true,
                error: None,
                new_revision: Some(live_rev),
            })
        } else {
            Some(SaveFileOutcome {
                resource,
                ok: false,
                error: Some("document modified locally while remote save was in flight".to_owned()),
                new_revision: None,
            })
        }
    }

    /// Records the exact remote SFTP snapshot `(expected_revision, bytes_written)` under the buffer
    /// write lock, updating the persisted baseline (`saved_revision`, `saved_rope_hash`, `saved_len_bytes`,
    /// `saved_line_ending`, `saved_has_bom`, `disk_hash`) and recomputing `is_dirty()` without mutating
    /// live text or undo history.
    pub fn mark_remote_saved_snapshot(
        &self,
        id: &DocumentId,
        expected_revision: DocRevision,
        bytes_written: &[u8],
    ) -> Option<SaveFileOutcome> {
        let buf_lock = self.get(id)?;
        let (resource, matches_live) = {
            let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
            let resource = buf.resource().clone();
            if buf.image_format().is_some() {
                return Some(SaveFileOutcome {
                    error: Some(DocError::ReadOnlyImage(resource.clone()).to_string()),
                    resource,
                    ok: false,
                    new_revision: None,
                });
            }
            let matches_live = buf.to_disk_bytes().as_slice() == bytes_written;
            if let Err(err) = buf.record_saved_snapshot(expected_revision, bytes_written, None) {
                if !matches_live {
                    buf.ensure_dirty();
                }
                return Some(SaveFileOutcome {
                    resource,
                    ok: false,
                    error: Some(format!("invalid UTF-8 in remote saved bytes: {err}")),
                    new_revision: None,
                });
            }
            if !matches_live {
                buf.ensure_dirty();
            }
            (resource, matches_live)
        };
        if matches_live {
            self.promote_if_preview(id);
        }
        let _ = self.inner.changes_tx.send(DocChangeEvent::Saved {
            doc_id: id.clone(),
            resource: resource.clone(),
            revision: expected_revision,
        });
        Some(SaveFileOutcome {
            resource,
            ok: true,
            error: None,
            new_revision: Some(expected_revision),
        })
    }

    /// Updates open local document resources in-place when a file or directory is renamed.
    pub fn rename_local_path(&self, old_path: &Path, new_path: &Path) -> Vec<DocumentId> {
        let canonical_old = old_path
            .parent()
            .and_then(|p| fs::canonicalize(p).ok())
            .and_then(|p| old_path.file_name().map(|name| p.join(name)));
        let canonical_new = fs::canonicalize(new_path).unwrap_or_else(|_| new_path.to_path_buf());
        let mut updated = Vec::new();
        let mut events = Vec::new();
        {
            let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
            let pairs: Vec<(DocumentId, ResourceId)> = state
                .docs
                .iter()
                .filter_map(|(id, lock)| {
                    let res = lock.read().unwrap_or_else(|e| e.into_inner()).resource().clone();
                    if !res.is_local() {
                        return None;
                    }
                    let p = Path::new(&res.path);
                    let canon_p = p
                        .parent()
                        .and_then(|parent| fs::canonicalize(parent).ok())
                        .and_then(|parent| p.file_name().map(|name| parent.join(name)));
                    if p == old_path || (canonical_old.is_some() && canon_p == canonical_old) {
                        Some((
                            id.clone(),
                            ResourceId::local(canonical_new.to_string_lossy().into_owned()),
                        ))
                    } else if let Ok(rel) = p.strip_prefix(old_path) {
                        let mapped = canonical_new.join(rel);
                        Some((
                            id.clone(),
                            ResourceId::local(mapped.to_string_lossy().into_owned()),
                        ))
                    } else if let (Some(cp), Some(co)) =
                        (canon_p.as_deref(), canonical_old.as_deref())
                        && let Ok(rel) = cp.strip_prefix(co)
                    {
                        let mapped = canonical_new.join(rel);
                        Some((
                            id.clone(),
                            ResourceId::local(mapped.to_string_lossy().into_owned()),
                        ))
                    } else {
                        None
                    }
                })
                .collect();
            for (doc_id, new_res) in pairs {
                if let Some(buf_lock) = state.docs.get(&doc_id).cloned() {
                    let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
                    let old_res = buf.resource().clone();
                    state.by_resource.remove(&old_res);
                    state.by_canonical_path.retain(|_, v| v != &doc_id);
                    buf.set_resource(new_res.clone());
                    let rev = buf.revision();
                    state.by_resource.insert(new_res.clone(), doc_id.clone());
                    if let Ok(canon) = fs::canonicalize(&new_res.path) {
                        state.by_canonical_path.insert(canon, doc_id.clone());
                    }
                    state.disk_fingerprints.remove(&doc_id);
                    updated.push(doc_id.clone());
                    events.push((doc_id, new_res, rev));
                }
            }
            if !updated.is_empty() {
                self.bump_tabs_version();
            }
        }
        for (doc_id, resource, revision) in events {
            if self.inner.background_indexing
                && let Some(buf_lock) = self.get(&doc_id)
            {
                let rope = buf_lock
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .rope()
                    .clone();
                if let Some(backend) = HighlightBackend::from_path(&resource.path) {
                    self.inner.highlighter.schedule_backend_rope(
                        doc_id.clone(),
                        None,
                        revision,
                        backend,
                        rope.clone(),
                        Vec::new(),
                    );
                } else {
                    self.inner.highlighter.remove(&doc_id);
                }
                self.inner.symbol_index.schedule_immediate(
                    doc_id.clone(),
                    revision,
                    resource.path.clone(),
                    rope,
                );
            }
            let _ = self.inner.changes_tx.send(DocChangeEvent::Saved {
                doc_id,
                resource,
                revision,
            });
        }
        updated
    }

    /// Save all dirty local documents independently, returning one `SaveFileOutcome` per file.
    pub fn save_all(&self) -> Vec<SaveFileOutcome> {
        let dirty_local_ids: Vec<DocumentId> = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            state
                .tab_order
                .iter()
                .filter_map(|doc_id| {
                    if state.untitled_docs.contains(doc_id) {
                        return None;
                    }
                    let buf_lock = state.docs.get(doc_id)?;
                    let buf = buf_lock.read().unwrap_or_else(|e| e.into_inner());
                    if buf.is_dirty() && buf.resource().is_local() {
                        Some(doc_id.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };

        dirty_local_ids
            .iter()
            .map(|id| self.save_local(id, false))
            .collect()
    }

    /// Close an open document, removing it from the store and releasing its highlight & symbol caches.
    pub fn close(&self, id: &DocumentId) -> bool {
        let removed_resource = {
            let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
            let Some(buf_lock) = state.docs.remove(id) else {
                return false;
            };
            let resource = buf_lock
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .resource()
                .clone();
            state.by_resource.remove(&resource);
            state.by_canonical_path.retain(|_, v| v != id);
            state.disk_fingerprints.remove(id);
            let old_idx = state.tab_order.iter().position(|d| d == id);
            state.tab_order.retain(|d| d != id);
            state.pinned_docs.remove(id);
            if state.preview_doc.as_ref() == Some(id) {
                state.preview_doc = None;
            }
            state.untitled_docs.remove(id);
            if state.active_doc.as_ref() == Some(id) {
                state.active_doc = if state.tab_order.is_empty() {
                    None
                } else {
                    let next_idx = old_idx
                        .unwrap_or(state.tab_order.len())
                        .min(state.tab_order.len() - 1);
                    Some(state.tab_order[next_idx].clone())
                };
            }
            self.bump_tabs_version();
            resource
        };

        self.inner.highlighter.remove(id);
        self.inner.symbol_index.remove(id);
        let _ = self.inner.changes_tx.send(DocChangeEvent::Closed {
            doc_id: id.clone(),
            resource: removed_resource,
        });
        true
    }

    /// Close all open tabs except `keep_id` (optionally skipping dirty buffers).
    pub fn close_others(&self, keep_id: &DocumentId, include_dirty: bool) -> Vec<DocumentId> {
        let candidates: Vec<DocumentId> = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            state
                .tab_order
                .iter()
                .filter(|id| *id != keep_id)
                .filter(|id| {
                    include_dirty
                        || state.docs.get(*id).is_some_and(|b| {
                            !b.read().unwrap_or_else(|e| e.into_inner()).is_dirty()
                        })
                })
                .cloned()
                .collect()
        };
        let mut closed = Vec::with_capacity(candidates.len());
        for id in candidates {
            if self.close(&id) {
                closed.push(id);
            }
        }
        let _ = self.set_active(keep_id);
        closed
    }

    /// Close all tabs positioned to the right of `anchor_id` in `tab_order`.
    pub fn close_to_right(&self, anchor_id: &DocumentId, include_dirty: bool) -> Vec<DocumentId> {
        let candidates: Vec<DocumentId> = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            let Some(pos) = state.tab_order.iter().position(|d| d == anchor_id) else {
                return Vec::new();
            };
            state.tab_order[(pos + 1)..]
                .iter()
                .filter(|id| {
                    include_dirty
                        || state.docs.get(*id).is_some_and(|b| {
                            !b.read().unwrap_or_else(|e| e.into_inner()).is_dirty()
                        })
                })
                .cloned()
                .collect()
        };
        let mut closed = Vec::with_capacity(candidates.len());
        for id in candidates {
            if self.close(&id) {
                closed.push(id);
            }
        }
        closed
    }

    /// Close all clean (non-dirty, non-untitled) tabs.
    pub fn close_saved(&self) -> Vec<DocumentId> {
        let candidates: Vec<DocumentId> = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            state
                .tab_order
                .iter()
                .filter(|id| {
                    !state.untitled_docs.contains(*id)
                        && state.docs.get(*id).is_some_and(|b| {
                            !b.read().unwrap_or_else(|e| e.into_inner()).is_dirty()
                        })
                })
                .cloned()
                .collect()
        };
        let mut closed = Vec::with_capacity(candidates.len());
        for id in candidates {
            if self.close(&id) {
                closed.push(id);
            }
        }
        closed
    }

    /// Close all open tabs (or all non-dirty tabs when `include_dirty == false`).
    pub fn close_all(&self, include_dirty: bool) -> Vec<DocumentId> {
        let candidates: Vec<DocumentId> = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            state
                .tab_order
                .iter()
                .filter(|id| {
                    include_dirty
                        || state.docs.get(*id).is_some_and(|b| {
                            !b.read().unwrap_or_else(|e| e.into_inner()).is_dirty()
                        })
                })
                .cloned()
                .collect()
        };
        let mut closed = Vec::with_capacity(candidates.len());
        for id in candidates {
            if self.close(&id) {
                closed.push(id);
            }
        }
        closed
    }

    /// Reloads a local document from disk if its on-disk content changed.
    pub fn reload_local(
        &self,
        id: &DocumentId,
        force_discard_dirty: bool,
    ) -> Result<bool, DocError> {
        if self.is_untitled(id) {
            return Ok(false);
        }
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;

        let (resource, is_dirty, old_hash) = {
            let buf = buf_lock.read().unwrap_or_else(|e| e.into_inner());
            if buf.image_format().is_some() {
                return Ok(false);
            }
            (buf.resource().clone(), buf.is_dirty(), buf.disk_hash())
        };
        if !resource.is_local() || (is_dirty && !force_discard_dirty) {
            return Ok(false);
        }

        let path = Path::new(&resource.path);
        let cur_fingerprint = match read_disk_fingerprint(path) {
            Some(fp) => Some(fp),
            None => {
                if !path.exists() {
                    return Ok(false);
                }
                None
            }
        };
        if !is_dirty
            && let Some(cur_fp) = cur_fingerprint
        {
            let prev_fp = self
                .inner
                .state
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .disk_fingerprints
                .get(id)
                .copied();
            if prev_fp == Some(cur_fp) {
                return Ok(false);
            }
        }
        let raw_bytes = fs::read(path).map_err(|source| DocError::Io {
            path: path.to_path_buf(),
            source,
        })?;
        let new_hash = content_hash_64(&raw_bytes);
        if !is_dirty && old_hash == Some(new_hash) {
            if let Some(fp) = cur_fingerprint {
                self.inner
                    .state
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .disk_fingerprints
                    .insert(id.clone(), fp);
            }
            return Ok(false);
        }
        let mtime_ms = cur_fingerprint.map(|(ns, _)| (ns / 1_000_000) as u64);

        let reloaded = {
            let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
            if buf.is_dirty() && !force_discard_dirty {
                return Ok(false);
            }
            let old_len = buf.len_bytes();
            let changed = buf
                .reload_from_disk_bytes(&raw_bytes, mtime_ms)
                .map_err(|source| DocError::InvalidUtf8 {
                    path: path.to_path_buf(),
                    source,
                })?;
            if !changed {
                None
            } else {
                let rev = buf.revision();
                let new_len = buf.len_bytes();
                let backend = self
                    .inner
                    .background_indexing
                    .then(|| HighlightBackend::from_path(&resource.path))
                    .flatten();
                let sym_rope = self.inner.background_indexing.then(|| buf.rope().clone());
                let rope = backend.and_then(|_| sym_rope.clone());
                Some((rev, old_len, new_len, backend, rope, sym_rope))
            }
        };

        if let Some(fp) = cur_fingerprint {
            self.inner
                .state
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .disk_fingerprints
                .insert(id.clone(), fp);
        }

        if let Some((revision, old_len, new_len, hl_backend, hl_rope, sym_rope)) = reloaded {
            if self.inner.background_indexing {
                if let (Some(backend), Some(rope)) = (hl_backend, hl_rope) {
                    self.inner.highlighter.schedule_backend_rope(
                        id.clone(),
                        None,
                        revision,
                        backend,
                        rope,
                        Vec::new(),
                    );
                }
                if let Some(sym_rope) = sym_rope {
                    self.inner.symbol_index.schedule_immediate(
                        id.clone(),
                        revision,
                        resource.path.clone(),
                        sym_rope,
                    );
                }
            }
            let _ = self.inner.changes_tx.send(DocChangeEvent::Edited {
                doc_id: id.clone(),
                resource,
                revision,
                byte_range: 0..old_len,
                inserted_len: new_len,
            });
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Scans all currently open clean local tabs and reloads any whose on-disk bytes changed.
    pub fn sync_external_changes(&self) -> Vec<DocumentId> {
        let candidates: Vec<DocumentId> = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            state
                .tab_order
                .iter()
                .filter(|id| !state.untitled_docs.contains(*id))
                .cloned()
                .collect()
        };
        let mut refreshed = Vec::new();
        for id in candidates {
            if matches!(self.reload_local(&id, false), Ok(true)) {
                refreshed.push(id);
            }
        }
        refreshed
    }
}
