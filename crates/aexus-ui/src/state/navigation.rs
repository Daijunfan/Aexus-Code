//! Navigation history (`⌃-` / `⌃⇧-`), recently closed tabs (`⇧⌘T`), and unified
//! center tab ordering across code documents, Native Agent PTY tabs, and special tabs (VIS-09).

use std::collections::HashSet;
use std::path::PathBuf;

use aexus_contract::{CenterViewKind, DocumentId, ResourceId, SessionId};

/// Default capacity of the Back/Forward editor navigation history stack.
pub const MAX_NAV_HISTORY: usize = 64;

/// Default capacity of the recently closed tabs stack (`⇧⌘T`).
pub const MAX_CLOSED_TABS: usize = 20;

/// Line-distance threshold within the same file below which consecutive cursor jumps are coalesced.
const NAV_SAME_FILE_LINE_THRESHOLD: usize = 5;

/// Editor / Center-View navigation history entry (`⌃-` Back / `⌃⇧-` Forward).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NavLocation {
    File {
        path: PathBuf,
        line_1based: Option<usize>,
        col_1based: Option<usize>,
    },
    RemoteFile {
        resource: ResourceId,
        line_1based: Option<usize>,
        col_1based: Option<usize>,
    },
    Special(CenterViewKind),
}

impl NavLocation {
    /// Returns `true` when `self` and `other` represent effectively the same location
    /// (same file within 5 lines, or identical special/session center view).
    pub fn is_same_target(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::File {
                    path: a,
                    line_1based: la,
                    ..
                },
                Self::File {
                    path: b,
                    line_1based: lb,
                    ..
                },
            ) => {
                if a != b {
                    false
                } else {
                    match (la, lb) {
                        (Some(x), Some(y)) => x.abs_diff(*y) < NAV_SAME_FILE_LINE_THRESHOLD,
                        _ => true,
                    }
                }
            }
            (
                Self::RemoteFile {
                    resource: a,
                    line_1based: la,
                    ..
                },
                Self::RemoteFile {
                    resource: b,
                    line_1based: lb,
                    ..
                },
            ) => {
                if a != b {
                    false
                } else {
                    match (la, lb) {
                        (Some(x), Some(y)) => x.abs_diff(*y) < NAV_SAME_FILE_LINE_THRESHOLD,
                        _ => true,
                    }
                }
            }
            (Self::Special(a), Self::Special(b)) => a == b,
            _ => false,
        }
    }
}

/// Bounded Back/Forward navigation history with deduplication and suppression during replay.
#[derive(Clone, Debug)]
pub struct NavigationHistory {
    back: Vec<NavLocation>,
    forward: Vec<NavLocation>,
    max_entries: usize,
    suppressed: bool,
}

impl Default for NavigationHistory {
    fn default() -> Self {
        Self::new()
    }
}

impl NavigationHistory {
    pub fn new() -> Self {
        Self::with_capacity(MAX_NAV_HISTORY)
    }

    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            back: Vec::new(),
            forward: Vec::new(),
            max_entries: max_entries.max(1),
            suppressed: false,
        }
    }

    #[inline]
    pub fn is_suppressed(&self) -> bool {
        self.suppressed
    }

    #[inline]
    pub fn set_suppressed(&mut self, suppressed: bool) {
        self.suppressed = suppressed;
    }

    #[inline]
    pub fn can_go_back(&self) -> bool {
        !self.back.is_empty()
    }

    #[inline]
    pub fn can_go_forward(&self) -> bool {
        !self.forward.is_empty()
    }

    #[inline]
    pub fn back_len(&self) -> usize {
        self.back.len()
    }

    #[inline]
    pub fn forward_len(&self) -> usize {
        self.forward.len()
    }

    /// Records `prev` before transitioning to `target`, skipping if suppressed or redundant,
    /// capping the back stack at `max_entries`, and clearing forward history.
    pub fn record_transition(&mut self, prev: NavLocation, target: &NavLocation) {
        if self.suppressed || prev.is_same_target(target) {
            return;
        }
        if self.back.last() != Some(&prev) {
            self.back.push(prev);
            if self.back.len() > self.max_entries {
                let overflow = self.back.len() - self.max_entries;
                self.back.drain(0..overflow);
            }
        }
        self.forward.clear();
    }

    /// Pops the previous location from the back stack and records `current` onto the forward stack.
    pub fn go_back(&mut self, current: Option<NavLocation>) -> Option<NavLocation> {
        let target = self.back.pop()?;
        if let Some(curr) = current
            && self.forward.last() != Some(&curr)
        {
            self.forward.push(curr);
            if self.forward.len() > self.max_entries {
                let overflow = self.forward.len() - self.max_entries;
                self.forward.drain(0..overflow);
            }
        }
        Some(target)
    }

    /// Pops the next location from the forward stack and records `current` onto the back stack.
    pub fn go_forward(&mut self, current: Option<NavLocation>) -> Option<NavLocation> {
        let target = self.forward.pop()?;
        if let Some(curr) = current
            && self.back.last() != Some(&curr)
        {
            self.back.push(curr);
            if self.back.len() > self.max_entries {
                let overflow = self.back.len() - self.max_entries;
                self.back.drain(0..overflow);
            }
        }
        Some(target)
    }

    pub fn clear(&mut self) {
        self.back.clear();
        self.forward.clear();
    }
}

/// Entry stored in [`ClosedTabStack`] so `⇧⌘T` (`ReopenClosedTab`) restores both code files
/// (local & remote SFTP) and closed special / Native Agent PTY tabs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClosedTabEntry {
    Resource(ResourceId),
    Special(CenterViewKind),
}

/// Bounded deduplicated LIFO stack of recently closed center tabs (`⇧⌘T`).
#[derive(Clone, Debug)]
pub struct ClosedTabStack {
    entries: Vec<ClosedTabEntry>,
    max_entries: usize,
}

impl Default for ClosedTabStack {
    fn default() -> Self {
        Self::new()
    }
}

impl ClosedTabStack {
    pub fn new() -> Self {
        Self::with_capacity(MAX_CLOSED_TABS)
    }

    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            entries: Vec::new(),
            max_entries: max_entries.max(1),
        }
    }

    pub fn push(&mut self, entry: ClosedTabEntry) {
        self.entries.retain(|existing| existing != &entry);
        self.entries.push(entry);
        if self.entries.len() > self.max_entries {
            let overflow = self.entries.len() - self.max_entries;
            self.entries.drain(0..overflow);
        }
    }

    pub fn push_resource(&mut self, resource: ResourceId) {
        self.push(ClosedTabEntry::Resource(resource));
    }

    pub fn push_local_path(&mut self, path: PathBuf) {
        self.push_resource(ResourceId::local(path.to_string_lossy().into_owned()));
    }

    pub fn push_special(&mut self, kind: CenterViewKind) {
        if kind != CenterViewKind::Editor {
            self.push(ClosedTabEntry::Special(kind));
        }
    }

    pub fn pop(&mut self) -> Option<ClosedTabEntry> {
        self.entries.pop()
    }

    /// Pops the most recently closed file `ResourceId` (local or remote), leaving any non-file
    /// entries untouched if interleaved above it.
    pub fn pop_resource(&mut self) -> Option<ResourceId> {
        let pos = self
            .entries
            .iter()
            .rposition(|e| matches!(e, ClosedTabEntry::Resource(_)))?;
        match self.entries.remove(pos) {
            ClosedTabEntry::Resource(res) => Some(res),
            ClosedTabEntry::Special(_) => None,
        }
    }

    /// Pops the most recently closed local file path.
    pub fn pop_local_path(&mut self) -> Option<PathBuf> {
        let pos = self.entries.iter().rposition(|e| {
            matches!(e, ClosedTabEntry::Resource(res) if res.is_local())
        })?;
        match self.entries.remove(pos) {
            ClosedTabEntry::Resource(res) => Some(PathBuf::from(res.path)),
            ClosedTabEntry::Special(_) => None,
        }
    }

    /// Removes any closed-tab entry referring to `session_id` (used on permanent deletion).
    pub fn remove_session(&mut self, session_id: &SessionId) {
        self.entries.retain(|entry| {
            !matches!(
                entry,
                ClosedTabEntry::Special(CenterViewKind::Session { session_id: sid })
                    if sid == session_id
            )
        });
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    #[inline]
    pub fn entries(&self) -> &[ClosedTabEntry] {
        &self.entries
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

/// Unified center tab identity allowing code documents AND special views
/// (`Session`, `MultiDiff`, `Multibuffer`, `CloudHosts`, `Surface`) to share a single
/// drag-reorderable center tab bar (fixing VIS-09).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CenterTabEntry {
    Document(DocumentId),
    Special(CenterViewKind),
}

impl CenterTabEntry {
    #[inline]
    pub fn document(doc_id: DocumentId) -> Self {
        Self::Document(doc_id)
    }

    #[inline]
    pub fn session(session_id: SessionId) -> Self {
        Self::Special(CenterViewKind::Session { session_id })
    }

    /// Wraps a non-`Editor` [`CenterViewKind`] as a unified tab entry.
    pub fn special(kind: CenterViewKind) -> Option<Self> {
        match kind {
            CenterViewKind::Editor => None,
            other => Some(Self::Special(other)),
        }
    }

    #[inline]
    pub fn as_document(&self) -> Option<&DocumentId> {
        match self {
            Self::Document(id) => Some(id),
            Self::Special(_) => None,
        }
    }

    #[inline]
    pub fn as_special(&self) -> Option<&CenterViewKind> {
        match self {
            Self::Special(kind) => Some(kind),
            Self::Document(_) => None,
        }
    }

    #[inline]
    pub fn as_session(&self) -> Option<&SessionId> {
        match self {
            Self::Special(CenterViewKind::Session { session_id }) => Some(session_id),
            _ => None,
        }
    }

    #[inline]
    pub fn is_document(&self) -> bool {
        matches!(self, Self::Document(_))
    }

    #[inline]
    pub fn is_session(&self) -> bool {
        matches!(self, Self::Special(CenterViewKind::Session { .. }))
    }

    #[inline]
    pub fn is_special(&self) -> bool {
        matches!(self, Self::Special(_))
    }

    /// Stable string identifier for `UiInspectSnapshot::open_tabs` and drag payloads.
    pub fn inspect_key(&self) -> String {
        match self {
            Self::Document(doc_id) => format!("doc:{}", doc_id.as_str()),
            Self::Special(CenterViewKind::Session { session_id }) => {
                format!("session:{}", session_id.as_str())
            }
            Self::Special(CenterViewKind::MultiDiff) => "multi_diff".to_owned(),
            Self::Special(CenterViewKind::Multibuffer) => "multibuffer".to_owned(),
            Self::Special(CenterViewKind::CloudHosts) => "cloud_hosts".to_owned(),
            Self::Special(CenterViewKind::Surface { surface_id }) => {
                format!("surface:{}", surface_id.as_str())
            }
            Self::Special(CenterViewKind::Editor) => "editor".to_owned(),
        }
    }
}

/// Unified ordered collection of all open center tabs (code documents + Agent PTY + special tabs).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CenterTabOrder {
    tabs: Vec<CenterTabEntry>,
}

impl CenterTabOrder {
    pub fn new() -> Self {
        Self { tabs: Vec::new() }
    }

    #[inline]
    pub fn as_slice(&self) -> &[CenterTabEntry] {
        &self.tabs
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.tabs.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.tabs.is_empty()
    }

    #[inline]
    pub fn get(&self, index: usize) -> Option<&CenterTabEntry> {
        self.tabs.get(index)
    }

    #[inline]
    pub fn contains(&self, entry: &CenterTabEntry) -> bool {
        self.tabs.contains(entry)
    }

    #[inline]
    pub fn position(&self, entry: &CenterTabEntry) -> Option<usize> {
        self.tabs.iter().position(|e| e == entry)
    }

    /// Ensures `entry` is present in the unified tab list, appending it if missing, and returns its index.
    pub fn ensure(&mut self, entry: CenterTabEntry) -> usize {
        if let Some(idx) = self.position(&entry) {
            return idx;
        }
        self.tabs.push(entry);
        self.tabs.len() - 1
    }

    /// Replaces `old_doc` in-place with `new_doc` (preserving preview-tab slot position),
    /// or ensures `new_doc` at the end if `old_doc` was absent.
    pub fn replace_document_or_ensure(
        &mut self,
        old_doc: Option<&DocumentId>,
        new_doc: DocumentId,
    ) -> usize {
        let new_entry = CenterTabEntry::Document(new_doc);
        if let Some(existing_idx) = self.position(&new_entry) {
            return existing_idx;
        }
        if let Some(old_id) = old_doc {
            let old_entry = CenterTabEntry::Document(old_id.clone());
            if let Some(slot) = self.position(&old_entry) {
                self.tabs[slot] = new_entry;
                return slot;
            }
        }
        self.ensure(new_entry)
    }

    /// Removes `entry` from the unified tab list, returning its prior index if present.
    pub fn remove(&mut self, entry: &CenterTabEntry) -> Option<usize> {
        let idx = self.position(entry)?;
        self.tabs.remove(idx);
        Some(idx)
    }

    /// Moves the tab at `from` to index `to` (bounds-checked & clamped), returning `true` if order changed.
    pub fn reorder(&mut self, from: usize, to: usize) -> bool {
        if from >= self.tabs.len() || self.tabs.len() < 2 {
            return false;
        }
        let target = to.min(self.tabs.len() - 1);
        if from == target {
            return false;
        }
        let item = self.tabs.remove(from);
        self.tabs.insert(target, item);
        true
    }

    /// Moves `source` to the slot currently occupied by `target`.
    pub fn move_entry(&mut self, source: &CenterTabEntry, target: &CenterTabEntry) -> bool {
        let Some(from) = self.position(source) else {
            return false;
        };
        let Some(to) = self.position(target) else {
            return false;
        };
        self.reorder(from, to)
    }

    /// Reconciles document tabs against the authoritative open `DocumentId` list from `DocumentStore`
    /// while preserving existing interleaved positions of Agent PTY and special tabs.
    pub fn sync_documents(&mut self, open_doc_ids: &[DocumentId]) {
        let open_set: HashSet<&DocumentId> = open_doc_ids.iter().collect();
        self.tabs.retain(|entry| match entry {
            CenterTabEntry::Document(id) => open_set.contains(id),
            CenterTabEntry::Special(_) => true,
        });
        let present_docs: HashSet<DocumentId> = self
            .tabs
            .iter()
            .filter_map(|e| e.as_document().cloned())
            .collect();
        for doc_id in open_doc_ids {
            if !present_docs.contains(doc_id) {
                self.tabs.push(CenterTabEntry::Document(doc_id.clone()));
            }
        }
    }

    /// Returns the VS Code fallback tab after closing the tab at `closed_idx`:
    /// prefers the neighbor now at `closed_idx` (to the right), or the previous tab if rightmost.
    pub fn next_after_close(&self, closed_idx: usize) -> Option<CenterTabEntry> {
        if self.tabs.is_empty() {
            return None;
        }
        let fallback_idx = closed_idx.min(self.tabs.len() - 1);
        self.tabs.get(fallback_idx).cloned()
    }

    /// Returns the next (`delta = +1`) or previous (`delta = -1`) tab wrapping around the unified list.
    pub fn adjacent_tab(&self, current: &CenterTabEntry, delta: isize) -> Option<CenterTabEntry> {
        if self.tabs.is_empty() {
            return None;
        }
        let len = self.tabs.len() as isize;
        let next_idx = match self.position(current) {
            Some(idx) => (idx as isize + delta).rem_euclid(len) as usize,
            None => {
                if delta >= 0 {
                    0
                } else {
                    self.tabs.len() - 1
                }
            }
        };
        self.tabs.get(next_idx).cloned()
    }

    /// Returns all currently open special/session tabs in unified tab order.
    pub fn special_tabs(&self) -> Vec<CenterViewKind> {
        self.tabs
            .iter()
            .filter_map(|e| e.as_special().cloned())
            .collect()
    }

    /// Returns all currently open code document IDs in unified tab order.
    pub fn document_tabs(&self) -> Vec<DocumentId> {
        self.tabs
            .iter()
            .filter_map(|e| e.as_document().cloned())
            .collect()
    }

    /// Returns all currently open Agent PTY session IDs in unified tab order.
    pub fn session_tabs(&self) -> Vec<SessionId> {
        self.tabs
            .iter()
            .filter_map(|e| e.as_session().cloned())
            .collect()
    }

    pub fn clear(&mut self) {
        self.tabs.clear();
    }
}
