use std::collections::{HashMap, HashSet};
use std::fs;
use std::ops::Range;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::UNIX_EPOCH;

use aexus_contract::{
    DocRevision, DocumentId, EditorTabSummary, ResourceId, SaveFileOutcome,
};
use tokio::sync::broadcast;

use crate::buffer::{TextBuffer, content_hash_64};
use crate::error::DocError;
use crate::highlight::{HighlightSpan, SyntaxHighlighter};

const DEFAULT_BROADCAST_CAPACITY: usize = 256;

/// Change events broadcast by `DocumentStore` whenever documents open, mutate, save, close, or highlight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocChangeEvent {
    Opened {
        doc_id: DocumentId,
        resource: ResourceId,
        revision: DocRevision,
    },
    Edited {
        doc_id: DocumentId,
        resource: ResourceId,
        revision: DocRevision,
        byte_range: Range<usize>,
        inserted_len: usize,
    },
    Undone {
        doc_id: DocumentId,
        resource: ResourceId,
        revision: DocRevision,
    },
    Redone {
        doc_id: DocumentId,
        resource: ResourceId,
        revision: DocRevision,
    },
    Saved {
        doc_id: DocumentId,
        resource: ResourceId,
        revision: DocRevision,
    },
    Closed {
        doc_id: DocumentId,
        resource: ResourceId,
    },
    HighlightsUpdated {
        doc_id: DocumentId,
        revision: DocRevision,
    },
}

#[derive(Default)]
struct StoreState {
    docs: HashMap<DocumentId, Arc<RwLock<TextBuffer>>>,
    by_resource: HashMap<ResourceId, DocumentId>,
    tab_order: Vec<DocumentId>,
    active_doc: Option<DocumentId>,
    pinned_docs: HashSet<DocumentId>,
}

struct DocumentStoreInner {
    state: RwLock<StoreState>,
    highlighter: SyntaxHighlighter,
    changes_tx: broadcast::Sender<DocChangeEvent>,
}

/// Thread-safe, cheaply cloneable single source-of-truth document engine shared by
/// ordinary code editor tabs AND true editable multi-file slice Multibuffer Diff.
#[derive(Clone)]
pub struct DocumentStore {
    inner: Arc<DocumentStoreInner>,
}

impl std::fmt::Debug for DocumentStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.inner.state.read().map(|s| s.docs.len()).unwrap_or(0);
        f.debug_struct("DocumentStore")
            .field("open_documents", &count)
            .finish()
    }
}

impl Default for DocumentStore {
    fn default() -> Self {
        Self::new()
    }
}

impl DocumentStore {
    pub fn new() -> Self {
        let (changes_tx, _) = broadcast::channel(DEFAULT_BROADCAST_CAPACITY);
        let tx_for_hl = changes_tx.clone();
        let highlighter = SyntaxHighlighter::with_callback(Some(Arc::new(move |doc_id, revision| {
            let _ = tx_for_hl.send(DocChangeEvent::HighlightsUpdated { doc_id, revision });
        })));

        Self {
            inner: Arc::new(DocumentStoreInner {
                state: RwLock::new(StoreState::default()),
                highlighter,
                changes_tx,
            }),
        }
    }

    /// Open a local file from disk (or return the existing `DocumentId` if already open).
    /// Records `disk_mtime_ms` and `disk_hash` for safe external-write conflict detection.
    pub fn open_local(&self, path: impl AsRef<Path>) -> Result<DocumentId, DocError> {
        let path_ref = path.as_ref();
        let resource = ResourceId::local(path_ref.to_string_lossy().into_owned());

        if let Some(existing) = self.find_by_resource(&resource) {
            return Ok(existing);
        }

        let raw_bytes = fs::read(path_ref).map_err(|source| DocError::Io {
            path: path_ref.to_path_buf(),
            source,
        })?;
        let mtime_ms = read_mtime_ms(path_ref);

        let doc_id = DocumentId::generate();
        let buffer = TextBuffer::from_disk_bytes(doc_id.clone(), resource.clone(), &raw_bytes, mtime_ms)
            .map_err(|source| DocError::InvalidUtf8 {
                path: path_ref.to_path_buf(),
                source,
            })?;

        let revision = buffer.revision();
        let hl_lang = buffer.syntax_language();
        let hl_rope = hl_lang.map(|_| buffer.rope().clone());

        let final_id = {
            let mut state = self.inner.state.write().unwrap();
            if let Some(existing) = state.by_resource.get(&resource) {
                return Ok(existing.clone());
            }
            state
                .docs
                .insert(doc_id.clone(), Arc::new(RwLock::new(buffer)));
            state.by_resource.insert(resource.clone(), doc_id.clone());
            state.tab_order.push(doc_id.clone());
            if state.active_doc.is_none() {
                state.active_doc = Some(doc_id.clone());
            }
            doc_id
        };

        if let (Some(lang), Some(rope)) = (hl_lang, hl_rope) {
            self.inner
                .highlighter
                .schedule_rope(final_id.clone(), revision, lang, rope);
        }

        let _ = self.inner.changes_tx.send(DocChangeEvent::Opened {
            doc_id: final_id.clone(),
            resource,
            revision,
        });

        Ok(final_id)
    }

    /// Open a document from in-memory content (e.g., remote SSH file or unit tests).
    /// If `resource` is already open, returns the existing `DocumentId`.
    pub fn open_with_content(
        &self,
        resource: ResourceId,
        content: impl Into<String>,
    ) -> DocumentId {
        if let Some(existing) = self.find_by_resource(&resource) {
            return existing;
        }

        let content_str = content.into();
        let doc_id = DocumentId::generate();
        let buffer = TextBuffer::from_content(doc_id.clone(), resource.clone(), &content_str);
        let revision = buffer.revision();
        let hl_lang = buffer.syntax_language();
        let hl_rope = hl_lang.map(|_| buffer.rope().clone());

        let final_id = {
            let mut state = self.inner.state.write().unwrap();
            if let Some(existing) = state.by_resource.get(&resource) {
                return existing.clone();
            }
            state
                .docs
                .insert(doc_id.clone(), Arc::new(RwLock::new(buffer)));
            state.by_resource.insert(resource.clone(), doc_id.clone());
            state.tab_order.push(doc_id.clone());
            if state.active_doc.is_none() {
                state.active_doc = Some(doc_id.clone());
            }
            doc_id
        };

        if let (Some(lang), Some(rope)) = (hl_lang, hl_rope) {
            self.inner
                .highlighter
                .schedule_rope(final_id.clone(), revision, lang, rope);
        }

        let _ = self.inner.changes_tx.send(DocChangeEvent::Opened {
            doc_id: final_id.clone(),
            resource,
            revision,
        });

        final_id
    }

    /// Return the shared thread-safe `TextBuffer` handle for `id`.
    pub fn get(&self, id: &DocumentId) -> Option<Arc<RwLock<TextBuffer>>> {
        self.inner.state.read().unwrap().docs.get(id).cloned()
    }

    /// Look up an open document by its `ResourceId`.
    pub fn find_by_resource(&self, resource: &ResourceId) -> Option<DocumentId> {
        self.inner
            .state
            .read()
            .unwrap()
            .by_resource
            .get(resource)
            .cloned()
    }

    /// Return all open tabs in tab order as `EditorTabSummary` snapshots.
    pub fn list_tabs(&self) -> Vec<EditorTabSummary> {
        let state = self.inner.state.read().unwrap();
        let mut out = Vec::with_capacity(state.tab_order.len());
        for doc_id in &state.tab_order {
            if let Some(buf_lock) = state.docs.get(doc_id) {
                let buf = buf_lock.read().unwrap();
                let title = file_title(&buf.resource().path);
                out.push(EditorTabSummary {
                    document_id: doc_id.clone(),
                    resource: buf.resource().clone(),
                    title,
                    language_id: buf.language_id().map(ToOwned::to_owned),
                    dirty: buf.is_dirty(),
                    active: state.active_doc.as_ref() == Some(doc_id),
                    pinned: state.pinned_docs.contains(doc_id),
                    revision: buf.revision(),
                    line_ending: buf.line_ending(),
                    line_count: buf.len_lines(),
                });
            }
        }
        out
    }

    pub fn active_document(&self) -> Option<DocumentId> {
        self.inner.state.read().unwrap().active_doc.clone()
    }

    pub fn set_active(&self, id: &DocumentId) -> bool {
        let mut state = self.inner.state.write().unwrap();
        if state.docs.contains_key(id) {
            state.active_doc = Some(id.clone());
            true
        } else {
            false
        }
    }

    pub fn set_pinned(&self, id: &DocumentId, pinned: bool) -> bool {
        let mut state = self.inner.state.write().unwrap();
        if !state.docs.contains_key(id) {
            return false;
        }
        if pinned {
            state.pinned_docs.insert(id.clone());
        } else {
            state.pinned_docs.remove(id);
        }
        true
    }

    /// Replace `range` (UTF-8 byte offsets) with `text` on document `id`.
    /// Immediately advances `DocRevision`, schedules background tree-sitter re-highlighting
    /// (O(1) rope clone), and broadcasts `DocChangeEvent::Edited`.
    pub fn edit(
        &self,
        id: &DocumentId,
        range: Range<usize>,
        text: &str,
    ) -> Result<DocRevision, DocError> {
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;

        let (revision, resource, hl_lang, hl_rope, clamped_range, inserted_len) = {
            let mut buf = buf_lock.write().unwrap();
            let start = buf.clamp_char_boundary(range.start);
            let end = buf.clamp_char_boundary(range.end).max(start);
            let rev = buf.replace_range(start..end, text);
            let lang = buf.syntax_language();
            let rope = lang.map(|_| buf.rope().clone());
            (rev, buf.resource().clone(), lang, rope, start..end, text.len())
        };

        if let (Some(lang), Some(rope)) = (hl_lang, hl_rope) {
            self.inner
                .highlighter
                .schedule_rope(id.clone(), revision, lang, rope);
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

    /// Undo the latest edit group on document `id`.
    pub fn undo(&self, id: &DocumentId) -> Result<Option<DocRevision>, DocError> {
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;

        let result = {
            let mut buf = buf_lock.write().unwrap();
            buf.undo().map(|rev| {
                let lang = buf.syntax_language();
                let rope = lang.map(|_| buf.rope().clone());
                (rev, buf.resource().clone(), lang, rope)
            })
        };

        if let Some((revision, resource, hl_lang, hl_rope)) = result {
            if let (Some(lang), Some(rope)) = (hl_lang, hl_rope) {
                self.inner
                    .highlighter
                    .schedule_rope(id.clone(), revision, lang, rope);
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
            let mut buf = buf_lock.write().unwrap();
            buf.redo().map(|rev| {
                let lang = buf.syntax_language();
                let rope = lang.map(|_| buf.rope().clone());
                (rev, buf.resource().clone(), lang, rope)
            })
        };

        if let Some((revision, resource, hl_lang, hl_rope)) = result {
            if let (Some(lang), Some(rope)) = (hl_lang, hl_rope) {
                self.inner
                    .highlighter
                    .schedule_rope(id.clone(), revision, lang, rope);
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

    /// Save a local document to disk, preserving original BOM and `LineEnding`.
    ///
    /// **External-write conflict protection**: Unless `force == true`, checks the current
    /// on-disk content hash (and mtime when hash matches) against the recorded `disk_hash`.
    /// If another process modified the file on disk since open/last save, refuses to overwrite
    /// and returns `SaveFileOutcome { ok: false, error: Some(...), .. }`.
    pub fn save_local(&self, id: &DocumentId, force: bool) -> SaveFileOutcome {
        let Some(buf_lock) = self.get(id) else {
            return SaveFileOutcome {
                resource: ResourceId::local(""),
                ok: false,
                error: Some(format!("document not found: {id}")),
                new_revision: None,
            };
        };

        let mut buf = buf_lock.write().unwrap();
        let resource = buf.resource().clone();

        if !resource.is_local() {
            return SaveFileOutcome {
                resource,
                ok: false,
                error: Some("cannot save remote resource via save_local".to_owned()),
                new_revision: None,
            };
        }

        let path = Path::new(&resource.path);

        if !force && path.exists()
            && let Some(expected_hash) = buf.disk_hash() {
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

        let bytes = buf.to_disk_bytes();
        let new_hash = content_hash_64(&bytes);
        if let Err(err) = fs::write(path, &bytes) {
            return SaveFileOutcome {
                resource,
                ok: false,
                error: Some(format!("failed to write file: {err}")),
                new_revision: None,
            };
        }

        let new_mtime_ms = read_mtime_ms(path);
        buf.mark_saved(new_mtime_ms, new_hash);
        let revision = buf.revision();
        drop(buf);

        let _ = self.inner.changes_tx.send(DocChangeEvent::Saved {
            doc_id: id.clone(),
            resource: resource.clone(),
            revision,
        });

        SaveFileOutcome {
            resource,
            ok: true,
            error: None,
            new_revision: Some(revision),
        }
    }

    /// Save all dirty local documents independently, returning one `SaveFileOutcome` per file.
    /// A conflict or error on one file never blocks saving the remaining files.
    pub fn save_all(&self) -> Vec<SaveFileOutcome> {
        let dirty_local_ids: Vec<DocumentId> = {
            let state = self.inner.state.read().unwrap();
            state
                .tab_order
                .iter()
                .filter_map(|doc_id| {
                    let buf_lock = state.docs.get(doc_id)?;
                    let buf = buf_lock.read().unwrap();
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

    /// Close an open document, removing it from the store and releasing its highlight cache.
    pub fn close(&self, id: &DocumentId) -> bool {
        let removed_resource = {
            let mut state = self.inner.state.write().unwrap();
            let Some(buf_lock) = state.docs.remove(id) else {
                return false;
            };
            let resource = buf_lock.read().unwrap().resource().clone();
            state.by_resource.remove(&resource);
            state.tab_order.retain(|d| d != id);
            state.pinned_docs.remove(id);
            if state.active_doc.as_ref() == Some(id) {
                state.active_doc = state.tab_order.last().cloned();
            }
            resource
        };

        self.inner.highlighter.remove(id);
        let _ = self.inner.changes_tx.send(DocChangeEvent::Closed {
            doc_id: id.clone(),
            resource: removed_resource,
        });
        true
    }

    /// Subscribe to real-time document lifecycle and edit events.
    pub fn subscribe_changes(&self) -> broadcast::Receiver<DocChangeEvent> {
        self.inner.changes_tx.subscribe()
    }

    /// Access the background `SyntaxHighlighter`.
    pub fn highlighter(&self) -> &SyntaxHighlighter {
        &self.inner.highlighter
    }

    /// Fast O(log N + visible_spans) viewport highlight query for `doc_id`.
    pub fn highlights_for_line_range(
        &self,
        doc_id: &DocumentId,
        line_range: Range<usize>,
    ) -> Vec<HighlightSpan> {
        self.inner
            .highlighter
            .highlights_for_line_range(doc_id, line_range)
    }
}

fn read_mtime_ms(path: &Path) -> Option<u64> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as u64)
}

fn file_title(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_owned()
}
