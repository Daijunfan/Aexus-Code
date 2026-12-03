mod edit;
mod ops;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write as _;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::UNIX_EPOCH;

static DOC_ATOMIC_TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

use aexus_contract::{
    DocRevision, DocumentId, EditorTabSummary, ResourceId, SaveFileOutcome,
};
use tokio::sync::broadcast;

use crate::{RasterImageFormat, buffer::TextBuffer};
use crate::error::DocError;
use crate::highlight::{HighlightBackend, HighlightSpan, SyntaxHighlighter};
use crate::symbols::{DocumentSymbol, SymbolIndex};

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
pub(super) struct StoreState {
    pub(super) docs: HashMap<DocumentId, Arc<RwLock<TextBuffer>>>,
    pub(super) by_resource: HashMap<ResourceId, DocumentId>,
    pub(super) by_canonical_path: HashMap<PathBuf, DocumentId>,
    pub(super) disk_fingerprints: HashMap<DocumentId, (u128, u64)>,
    pub(super) tab_order: Vec<DocumentId>,
    pub(super) active_doc: Option<DocumentId>,
    /// Permanent ("Kept Open" / pinned) tabs. Preview tabs are absent from `pinned_docs`
    /// and tracked in `preview_doc`.
    pub(super) pinned_docs: HashSet<DocumentId>,
    /// Currently open transient VS Code Preview Tab (at most one at a time).
    pub(super) preview_doc: Option<DocumentId>,
    pub(super) untitled_docs: HashSet<DocumentId>,
    pub(super) next_untitled_seq: u64,
}

struct TabsSnapshotCache {
    version: u64,
    tabs: Arc<[EditorTabSummary]>,
    any_dirty: bool,
}

impl Default for TabsSnapshotCache {
    fn default() -> Self {
        Self {
            version: 0,
            tabs: Arc::from(&[][..]),
            any_dirty: false,
        }
    }
}

pub(super) struct DocumentStoreInner {
    pub(super) state: RwLock<StoreState>,
    pub(super) tabs_version: Arc<AtomicU64>,
    tabs_cache: RwLock<TabsSnapshotCache>,
    pub(super) background_indexing: bool,
    pub(super) highlighter: SyntaxHighlighter,
    pub(super) symbol_index: SymbolIndex,
    pub(super) changes_tx: broadcast::Sender<DocChangeEvent>,
}

/// Thread-safe, cheaply cloneable single source-of-truth document engine shared by
/// ordinary code editor tabs AND true editable multi-file slice Multibuffer Diff.
#[derive(Clone)]
pub struct DocumentStore {
    pub(super) inner: Arc<DocumentStoreInner>,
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
                tabs_version: Arc::new(AtomicU64::new(1)),
                tabs_cache: RwLock::new(TabsSnapshotCache::default()),
                background_indexing: true,
                highlighter,
                symbol_index: SymbolIndex::new(),
                changes_tx,
            }),
        }
    }

    /// Creates an isolated lightweight `DocumentStore` with zero background worker threads
    /// (for non-tab consumers such as Multi-Diff / editable multibuffer projections).
    pub fn new_isolated() -> Self {
        let (changes_tx, _) = broadcast::channel(16);
        Self {
            inner: Arc::new(DocumentStoreInner {
                state: RwLock::new(StoreState::default()),
                tabs_version: Arc::new(AtomicU64::new(1)),
                tabs_cache: RwLock::new(TabsSnapshotCache::default()),
                background_indexing: false,
                highlighter: SyntaxHighlighter::disabled(),
                symbol_index: SymbolIndex::disabled(),
                changes_tx,
            }),
        }
    }

    #[inline]
    pub(super) fn bump_tabs_version(&self) {
        self.inner.tabs_version.fetch_add(1, Ordering::Release);
    }

    /// Open a local file from disk as a permanent (kept-open) tab, or return the existing
    /// `DocumentId` if already open (promoting it from Preview to permanent if it was a preview tab).
    pub fn open_local(&self, path: impl AsRef<Path>) -> Result<DocumentId, DocError> {
        self.open_local_internal(path.as_ref(), false)
    }

    /// Open a local file from disk in VS Code **Preview Tab** mode (Explorer single-click).
    pub fn open_local_preview(&self, path: impl AsRef<Path>) -> Result<DocumentId, DocError> {
        self.open_local_internal(path.as_ref(), true)
    }

    fn open_local_internal(&self, path_ref: &Path, as_preview: bool) -> Result<DocumentId, DocError> {
        let resource = ResourceId::local(path_ref.to_string_lossy().into_owned());

        if let Some(existing) = self
            .find_by_resource(&resource)
            .or_else(|| self.find_by_canonical_local_path(path_ref))
        {
            let (exists_in_store, changed_tabs) = {
                let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
                if state.docs.contains_key(&existing) {
                    let mut changed = false;
                    if !as_preview {
                        if state.pinned_docs.insert(existing.clone()) {
                            changed = true;
                        }
                        if state.preview_doc.as_ref() == Some(&existing) {
                            state.preview_doc = None;
                            changed = true;
                        }
                    } else if state.active_doc.as_ref() != Some(&existing) {
                        state.active_doc = Some(existing.clone());
                        changed = true;
                    }
                    (true, changed)
                } else {
                    (false, false)
                }
            };
            if changed_tabs {
                self.bump_tabs_version();
            }
            if exists_in_store {
                let _ = self.reload_local(&existing, false);
                return Ok(existing);
            }
        }

        if let Some(format) = RasterImageFormat::from_path(path_ref) {
            return Ok(self.open_image(resource, format, as_preview));
        }

        let raw_bytes = fs::read(path_ref).map_err(|source| DocError::Io {
            path: path_ref.to_path_buf(),
            source,
        })?;
        let fingerprint = read_disk_fingerprint(path_ref);
        let mtime_ms = fingerprint.map(|(ns, _)| (ns / 1_000_000) as u64);

        let doc_id = DocumentId::generate();
        let buffer =
            TextBuffer::from_disk_bytes(doc_id.clone(), resource.clone(), &raw_bytes, mtime_ms)
                .map_err(|source| DocError::InvalidUtf8 {
                    path: path_ref.to_path_buf(),
                    source,
                })?;

        Ok(self.insert_opened_buffer(doc_id, resource, buffer, as_preview, fingerprint))
    }

    /// Registers a read-only image tab. The viewer loads the image bytes off the UI thread.
    pub fn open_image(&self, resource: ResourceId, format: RasterImageFormat, as_preview: bool) -> DocumentId {
        let doc_id = DocumentId::generate();
        let buffer = TextBuffer::for_image(doc_id.clone(), resource.clone(), format);
        self.insert_opened_buffer(doc_id, resource, buffer, as_preview, None)
    }

    /// Open a document from in-memory content (e.g., remote SSH file or unit tests) as a permanent tab.
    pub fn open_with_content(
        &self,
        resource: ResourceId,
        content: impl Into<String>,
    ) -> DocumentId {
        self.open_with_content_internal(resource, content.into(), false)
    }

    /// Open an in-memory/remote document in VS Code **Preview Tab** mode.
    pub fn open_with_content_preview(
        &self,
        resource: ResourceId,
        content: impl Into<String>,
    ) -> DocumentId {
        self.open_with_content_internal(resource, content.into(), true)
    }

    fn open_with_content_internal(
        &self,
        resource: ResourceId,
        content_str: String,
        as_preview: bool,
    ) -> DocumentId {
        if let Some(existing) = self.find_by_resource(&resource) {
            let mut changed = false;
            let found = {
                let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
                if state.docs.contains_key(&existing) {
                    if !as_preview {
                        if state.pinned_docs.insert(existing.clone()) {
                            changed = true;
                        }
                        if state.preview_doc.as_ref() == Some(&existing) {
                            state.preview_doc = None;
                            changed = true;
                        }
                    } else if state.active_doc.as_ref() != Some(&existing) {
                        state.active_doc = Some(existing.clone());
                        changed = true;
                    }
                    true
                } else {
                    false
                }
            };
            if changed {
                self.bump_tabs_version();
            }
            if found {
                return existing;
            }
        }

        let doc_id = DocumentId::generate();
        let buffer = TextBuffer::from_content(doc_id.clone(), resource.clone(), &content_str);
        self.insert_opened_buffer(doc_id, resource, buffer, as_preview, None)
    }

    fn insert_opened_buffer(
        &self,
        doc_id: DocumentId,
        resource: ResourceId,
        mut buffer: TextBuffer,
        as_preview: bool,
        disk_fingerprint: Option<(u128, u64)>,
    ) -> DocumentId {
        buffer.attach_change_counter(Arc::clone(&self.inner.tabs_version));
        let revision = buffer.revision();
        let is_image = buffer.image_format().is_some();
        let hl_backend = HighlightBackend::from_path(&resource.path);
        let hl_rope = hl_backend.map(|_| buffer.rope().clone());
        let sym_rope = buffer.rope().clone();
        let canon_path = if resource.is_local() {
            fs::canonicalize(&resource.path).ok()
        } else {
            None
        };

        let mut evicted_preview: Option<(DocumentId, ResourceId)> = None;

        let final_id = {
            let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = state.by_resource.get(&resource).cloned() {
                let mut changed = false;
                if !as_preview {
                    if state.pinned_docs.insert(existing.clone()) {
                        changed = true;
                    }
                    if state.preview_doc.as_ref() == Some(&existing) {
                        state.preview_doc = None;
                        changed = true;
                    }
                } else if state.active_doc.as_ref() != Some(&existing) {
                    state.active_doc = Some(existing.clone());
                    changed = true;
                }
                if changed {
                    self.bump_tabs_version();
                }
                return existing;
            }

            let mut replace_slot: Option<usize> = None;
            if as_preview
                && let Some(prev_id) = state.preview_doc.clone()
                && !state.pinned_docs.contains(&prev_id)
                && !state.untitled_docs.contains(&prev_id)
            {
                let prev_clean_res = state.docs.get(&prev_id).and_then(|lock| {
                    let b = lock.read().unwrap_or_else(|e| e.into_inner());
                    (!b.is_dirty()).then(|| b.resource().clone())
                });
                if let Some(old_res) = prev_clean_res {
                    state.docs.remove(&prev_id);
                    state.by_resource.remove(&old_res);
                    state.by_canonical_path.retain(|_, v| v != &prev_id);
                    state.disk_fingerprints.remove(&prev_id);
                    replace_slot = state.tab_order.iter().position(|d| *d == prev_id);
                    evicted_preview = Some((prev_id, old_res));
                }
            }

            state
                .docs
                .insert(doc_id.clone(), Arc::new(RwLock::new(buffer)));
            state.by_resource.insert(resource.clone(), doc_id.clone());
            if let Some(canon) = canon_path {
                state.by_canonical_path.insert(canon, doc_id.clone());
            }
            if let Some(fp) = disk_fingerprint {
                state.disk_fingerprints.insert(doc_id.clone(), fp);
            }

            if let Some(slot) = replace_slot {
                state.tab_order[slot] = doc_id.clone();
            } else {
                state.tab_order.push(doc_id.clone());
            }

            if as_preview {
                state.preview_doc = Some(doc_id.clone());
                state.active_doc = Some(doc_id.clone());
            } else {
                state.pinned_docs.insert(doc_id.clone());
                if state.active_doc.is_none() {
                    state.active_doc = Some(doc_id.clone());
                }
            }

            self.bump_tabs_version();
            doc_id
        };

        if let Some((old_id, old_res)) = evicted_preview {
            self.inner.highlighter.remove(&old_id);
            self.inner.symbol_index.remove(&old_id);
            let _ = self.inner.changes_tx.send(DocChangeEvent::Closed {
                doc_id: old_id,
                resource: old_res,
            });
        }

        if self.inner.background_indexing && !is_image {
            if let (Some(backend), Some(rope)) = (hl_backend, hl_rope) {
                self.inner.highlighter.schedule_backend_rope(
                    final_id.clone(),
                    None,
                    revision,
                    backend,
                    rope,
                    Vec::new(),
                );
            }
            self.inner.symbol_index.schedule_immediate(
                final_id.clone(),
                revision,
                resource.path.clone(),
                sym_rope,
            );
        }

        let _ = self.inner.changes_tx.send(DocChangeEvent::Opened {
            doc_id: final_id.clone(),
            resource,
            revision,
        });

        final_id
    }

    /// Create a new writable untitled buffer (`Untitled-1`, `Untitled-2`, ...),
    /// mark it permanent and active, and return its `DocumentId`.
    pub fn open_untitled(&self) -> DocumentId {
        let doc_id = DocumentId::generate();
        let (resource, revision) = {
            let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
            let mut seq = state.next_untitled_seq.saturating_add(1);
            let mut resource = ResourceId::local(format!("Untitled-{seq}"));
            while state.by_resource.contains_key(&resource) {
                seq = seq.saturating_add(1);
                resource = ResourceId::local(format!("Untitled-{seq}"));
            }
            state.next_untitled_seq = seq;

            let mut buffer = TextBuffer::from_content(doc_id.clone(), resource.clone(), "");
            buffer.attach_change_counter(Arc::clone(&self.inner.tabs_version));
            let revision = buffer.revision();

            state
                .docs
                .insert(doc_id.clone(), Arc::new(RwLock::new(buffer)));
            state.by_resource.insert(resource.clone(), doc_id.clone());
            state.tab_order.push(doc_id.clone());
            state.pinned_docs.insert(doc_id.clone());
            state.untitled_docs.insert(doc_id.clone());
            state.active_doc = Some(doc_id.clone());
            self.bump_tabs_version();
            (resource, revision)
        };

        let _ = self.inner.changes_tx.send(DocChangeEvent::Opened {
            doc_id: doc_id.clone(),
            resource,
            revision,
        });

        doc_id
    }

    /// Returns `true` if `id` is currently an unsaved untitled buffer.
    pub fn is_untitled(&self, id: &DocumentId) -> bool {
        self.inner
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .untitled_docs
            .contains(id)
    }

    /// Returns `true` if `id` is currently an unpinned VS Code Preview Tab.
    pub fn is_preview(&self, id: &DocumentId) -> bool {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        state.docs.contains_key(id)
            && !state.pinned_docs.contains(id)
            && !state.untitled_docs.contains(id)
    }

    /// Returns the current transient Preview Tab `DocumentId`, if one exists and is still unpinned.
    pub fn preview_document(&self) -> Option<DocumentId> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        state
            .preview_doc
            .as_ref()
            .filter(|id| state.docs.contains_key(*id) && !state.pinned_docs.contains(*id))
            .cloned()
    }

    /// Promotes a Preview Tab to a permanent ("Kept Open") tab (`pinned = true`, non-italic).
    pub fn pin_document(&self, id: &DocumentId) -> bool {
        self.set_pinned(id, true)
    }

    /// Save `id` to a new local `path` (Save As), rebinding its `ResourceId`, title,
    /// highlighter, and symbol index, promoting any preview state, and clearing dirty state.
    pub fn save_as_local(&self, id: &DocumentId, path: &Path) -> Result<SaveFileOutcome, DocError> {
        let buf_lock = self
            .get(id)
            .ok_or_else(|| DocError::NotFound(id.clone()))?;

        let (bytes, old_resource, snapshot_rev) = {
            let buf = buf_lock.read().unwrap_or_else(|e| e.into_inner());
            if buf.image_format().is_some() {
                return Err(DocError::ReadOnlyImage(buf.resource().clone()));
            }
            (buf.to_disk_bytes(), buf.resource().clone(), buf.revision())
        };

        write_local_file_atomic(path, &bytes).map_err(|source| DocError::Io {
            path: path.to_path_buf(),
            source,
        })?;

        let fingerprint = read_disk_fingerprint(path);
        let new_mtime_ms = fingerprint.map(|(ns, _)| (ns / 1_000_000) as u64);
        let new_resource = ResourceId::local(path.to_string_lossy().into_owned());
        let new_canon = fs::canonicalize(path).ok();

        let (revision, hl_backend, hl_rope, sym_rope) = {
            let mut buf = buf_lock.write().unwrap_or_else(|e| e.into_inner());
            buf.set_resource(new_resource.clone());
            buf.record_saved_snapshot(snapshot_rev, &bytes, new_mtime_ms)
                .map_err(|_| DocError::InvalidUtf8 {
                    path: path.to_path_buf(),
                    source: String::from_utf8(bytes.clone()).unwrap_err(),
                })?;
            let rev = buf.revision();
            let backend = HighlightBackend::from_path(&new_resource.path);
            let sym_r = buf.rope().clone();
            let hl_r = backend.map(|_| sym_r.clone());
            (rev, backend, hl_r, sym_r)
        };

        let mut evicted_others: Vec<(DocumentId, ResourceId)> = Vec::new();
        {
            let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
            let mut collide_ids: Vec<DocumentId> = Vec::new();
            if let Some(other) = state.by_resource.get(&new_resource)
                && other != id
            {
                collide_ids.push(other.clone());
            }
            if let Some(ref canon) = new_canon
                && let Some(other) = state.by_canonical_path.get(canon)
                && other != id
                && !collide_ids.contains(other)
            {
                collide_ids.push(other.clone());
            }
            for other_id in collide_ids {
                if let Some(other_lock) = state.docs.remove(&other_id) {
                    let other_res = other_lock.read().unwrap_or_else(|e| e.into_inner()).resource().clone();
                    state.by_resource.remove(&other_res);
                    state.by_canonical_path.retain(|_, v| v != &other_id);
                    state.disk_fingerprints.remove(&other_id);
                    state.tab_order.retain(|d| d != &other_id);
                    state.pinned_docs.remove(&other_id);
                    if state.preview_doc.as_ref() == Some(&other_id) {
                        state.preview_doc = None;
                    }
                    state.untitled_docs.remove(&other_id);
                    if state.active_doc.as_ref() == Some(&other_id) {
                        state.active_doc = Some(id.clone());
                    }
                    evicted_others.push((other_id, other_res));
                }
            }

            state.by_resource.remove(&old_resource);
            state
                .by_resource
                .insert(new_resource.clone(), id.clone());
            state.by_canonical_path.retain(|_, v| v != id);
            if let Some(canon) = new_canon {
                state.by_canonical_path.insert(canon, id.clone());
            }
            if let Some(fp) = fingerprint {
                state.disk_fingerprints.insert(id.clone(), fp);
            } else {
                state.disk_fingerprints.remove(id);
            }
            state.untitled_docs.remove(id);
            state.pinned_docs.insert(id.clone());
            if state.preview_doc.as_ref() == Some(id) {
                state.preview_doc = None;
            }
            self.bump_tabs_version();
        }

        for (other_id, other_res) in evicted_others {
            self.inner.highlighter.remove(&other_id);
            self.inner.symbol_index.remove(&other_id);
            let _ = self.inner.changes_tx.send(DocChangeEvent::Closed {
                doc_id: other_id,
                resource: other_res,
            });
        }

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
            } else {
                self.inner.highlighter.remove(id);
            }
            self.inner.symbol_index.schedule_immediate(
                id.clone(),
                revision,
                new_resource.path.clone(),
                sym_rope,
            );
        }

        let _ = self.inner.changes_tx.send(DocChangeEvent::Saved {
            doc_id: id.clone(),
            resource: new_resource.clone(),
            revision,
        });

        Ok(SaveFileOutcome {
            resource: new_resource,
            ok: true,
            error: None,
            new_revision: Some(revision),
        })
    }

    /// Return the shared thread-safe `TextBuffer` handle for `id`.
    pub fn get(&self, id: &DocumentId) -> Option<Arc<RwLock<TextBuffer>>> {
        self.inner.state.read().unwrap_or_else(|e| e.into_inner()).docs.get(id).cloned()
    }

    /// Look up an open document by its `ResourceId`.
    pub fn find_by_resource(&self, resource: &ResourceId) -> Option<DocumentId> {
        self.inner
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .by_resource
            .get(resource)
            .cloned()
    }

    /// Look up an open local document by exact or canonicalized filesystem path.
    pub fn find_by_local_path(&self, target_path: &Path) -> Option<DocumentId> {
        let resource = ResourceId::local(target_path.to_string_lossy().into_owned());
        self.find_by_resource(&resource)
            .or_else(|| self.find_by_canonical_local_path(target_path))
    }

    fn find_by_canonical_local_path(&self, target_path: &Path) -> Option<DocumentId> {
        let target_canon = fs::canonicalize(target_path).ok()?;
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        state.by_canonical_path.get(&target_canon).cloned()
    }

    /// Monotonic revision counter bumped whenever open tabs, order, active tab, pinned state,
    /// titles, line endings, revisions, or dirty flags change.
    pub fn tabs_revision(&self) -> u64 {
        self.inner.tabs_version.load(Ordering::Acquire)
    }

    /// O(1) number of currently open document tabs (zero allocations).
    pub fn tab_count(&self) -> usize {
        self.inner.state.read().unwrap_or_else(|e| e.into_inner()).tab_order.len()
    }

    /// Fast O(1) (cached) or zero-allocation short-circuiting check whether any open tab is dirty
    /// (fixes PERF-08).
    pub fn any_dirty(&self) -> bool {
        let cur_ver = self.inner.tabs_version.load(Ordering::Acquire);
        if let Ok(cache) = self.inner.tabs_cache.read()
            && cache.version == cur_ver
        {
            return cache.any_dirty;
        }
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        state.tab_order.iter().any(|doc_id| {
            state
                .docs
                .get(doc_id)
                .is_some_and(|lock| lock.read().unwrap_or_else(|e| e.into_inner()).is_dirty())
        })
    }

    /// Revision-cached O(1) `Arc<[EditorTabSummary]>` snapshot of all open tabs in tab order.
    ///
    /// Invalidated automatically only when tabs, dirty flags, titles, pinned/active states,
    /// revisions, or tab order actually change — eliminating per-frame `Vec`/`String` cloning
    /// across titlebar, tab bar, sidebar, and multibuffer views (fixes PERF-08).
    pub fn tabs_snapshot(&self) -> Arc<[EditorTabSummary]> {
        let cur_ver = self.inner.tabs_version.load(Ordering::Acquire);
        if let Ok(cache) = self.inner.tabs_cache.read()
            && cache.version == cur_ver
        {
            return Arc::clone(&cache.tabs);
        }

        let (tabs, any_dirty) = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            let mut out = Vec::with_capacity(state.tab_order.len());
            let mut dirty_any = false;
            for doc_id in &state.tab_order {
                if let Some(buf_lock) = state.docs.get(doc_id) {
                    let buf = buf_lock.read().unwrap_or_else(|e| e.into_inner());
                    let is_dirty = buf.is_dirty();
                    dirty_any |= is_dirty;
                    out.push(EditorTabSummary {
                        document_id: doc_id.clone(),
                        resource: buf.resource().clone(),
                        title: file_title(&buf.resource().path),
                        language_id: buf.language_id().map(ToOwned::to_owned),
                        dirty: is_dirty,
                        active: state.active_doc.as_ref() == Some(doc_id),
                        pinned: state.pinned_docs.contains(doc_id),
                        revision: buf.revision(),
                        line_ending: buf.line_ending(),
                        line_count: buf.len_lines(),
                    });
                }
            }
            let arc_tabs: Arc<[EditorTabSummary]> = out.into();
            (arc_tabs, dirty_any)
        };

        if let Ok(mut cache) = self.inner.tabs_cache.write()
            && cur_ver > cache.version
        {
            cache.version = cur_ver;
            cache.tabs = Arc::clone(&tabs);
            cache.any_dirty = any_dirty;
        }
        tabs
    }

    /// Return all open tabs in tab order as `EditorTabSummary` snapshots.
    pub fn list_tabs(&self) -> Vec<EditorTabSummary> {
        self.tabs_snapshot().to_vec()
    }

    pub fn active_document(&self) -> Option<DocumentId> {
        self.inner.state.read().unwrap_or_else(|e| e.into_inner()).active_doc.clone()
    }

    pub fn set_active(&self, id: &DocumentId) -> bool {
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        if state.docs.contains_key(id) {
            if state.active_doc.as_ref() != Some(id) {
                state.active_doc = Some(id.clone());
                self.bump_tabs_version();
            }
            true
        } else {
            false
        }
    }

    pub fn set_pinned(&self, id: &DocumentId, pinned: bool) -> bool {
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        if !state.docs.contains_key(id) {
            return false;
        }
        if pinned {
            state.pinned_docs.insert(id.clone());
            if state.preview_doc.as_ref() == Some(id) {
                state.preview_doc = None;
            }
        } else {
            state.pinned_docs.remove(id);
            state.preview_doc = Some(id.clone());
        }
        self.bump_tabs_version();
        true
    }

    pub(super) fn promote_if_preview(&self, id: &DocumentId) {
        let needs_promote = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            !state.pinned_docs.contains(id) || state.preview_doc.as_ref() == Some(id)
        };
        if needs_promote {
            let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
            if state.docs.contains_key(id) {
                state.pinned_docs.insert(id.clone());
                if state.preview_doc.as_ref() == Some(id) {
                    state.preview_doc = None;
                }
                self.bump_tabs_version();
            }
        }
    }

    /// Subscribe to real-time document lifecycle and edit events.
    pub fn subscribe_changes(&self) -> broadcast::Receiver<DocChangeEvent> {
        self.inner.changes_tx.subscribe()
    }

    /// Access the background `SyntaxHighlighter`.
    pub fn highlighter(&self) -> &SyntaxHighlighter {
        &self.inner.highlighter
    }

    /// Access the debounced off-thread `SymbolIndex`.
    pub fn symbol_index(&self) -> &SymbolIndex {
        &self.inner.symbol_index
    }

    /// O(1) cached document symbols for `doc_id` (returns shared empty `Arc<[]>` if pending).
    pub fn symbols_for_document(&self, doc_id: &DocumentId) -> Arc<[DocumentSymbol]> {
        self.inner.symbol_index.symbols_or_empty(doc_id)
    }

    /// Zero-allocation cached single-line highlight query (`Arc<[HighlightSpan]>`).
    pub fn highlights_for_line(&self, doc_id: &DocumentId, line: usize) -> Arc<[HighlightSpan]> {
        self.inner.highlighter.highlights_for_line(doc_id, line)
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

pub(super) fn write_local_file_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let write_target: PathBuf = if fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    } else {
        path.to_path_buf()
    };

    let parent = write_target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;

    #[cfg(unix)]
    let existing_perms = fs::metadata(&write_target).ok().map(|m| m.permissions());

    let file_name = write_target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_owned());
    let seq = DOC_ATOMIC_TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp_path = parent.join(format!(".{file_name}.aexus-tmp.{pid}.{seq}"));

    let write_res = (|| -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        #[cfg(unix)]
        if let Some(perms) = existing_perms {
            let _ = fs::set_permissions(&tmp_path, perms);
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    match fs::rename(&tmp_path, &write_target) {
        Ok(()) => Ok(()),
        Err(err) => {
            #[cfg(windows)]
            {
                if write_target.exists() {
                    let _ = fs::remove_file(&write_target);
                    if fs::rename(&tmp_path, &write_target).is_ok() {
                        return Ok(());
                    }
                }
            }
            let _ = fs::remove_file(&tmp_path);
            Err(err)
        }
    }
}

pub(super) fn read_disk_fingerprint(path: &Path) -> Option<(u128, u64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some((mtime_ns, meta.len()))
}

fn file_title(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_owned()
}
