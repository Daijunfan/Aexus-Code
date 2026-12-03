use std::collections::HashMap;
use std::ops::Range;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock, mpsc};
use std::time::{Duration, Instant};

use aexus_contract::{DocRevision, DocumentId, TwoGenCache};
use ropey::Rope;
use tree_sitter::{InputEdit, Parser, Tree};

use super::lexical::highlight_lexical_rope;
use super::markdown::collect_markdown_spans;
use super::tree_sitter::{collect_code_spans, compute_incremental_code_spans, parse_rope};
use super::{HighlightBackend, HighlightSpan, SyntaxLanguage, normalize_spans};

enum HighlightSource {
    Text(String),
    Rope(Rope),
}

impl HighlightSource {
    fn into_rope(self) -> Rope {
        match self {
            Self::Text(s) => Rope::from_str(&s),
            Self::Rope(r) => r,
        }
    }
}

struct HighlightRequest {
    doc_id: DocumentId,
    base_revision: Option<DocRevision>,
    revision: DocRevision,
    backend: HighlightBackend,
    source: HighlightSource,
    edits: Vec<InputEdit>,
}

enum WorkerMsg {
    Request(Box<HighlightRequest>),
    Remove(DocumentId),
}

struct WorkerTreeCache {
    language: SyntaxLanguage,
    revision: DocRevision,
    tree: Tree,
    spans: Arc<Vec<HighlightSpan>>,
}

const LINE_CACHE_GENERATION_CAP: usize = 2048;

struct DocHighlightState {
    latest_requested_revision: DocRevision,
    completed_revision: Option<DocRevision>,
    spans: Arc<Vec<HighlightSpan>>,
    rope: Rope,
    line_cache: Mutex<TwoGenCache<usize, Arc<[HighlightSpan]>>>,
}

impl Default for DocHighlightState {
    fn default() -> Self {
        Self {
            latest_requested_revision: DocRevision::default(),
            completed_revision: None,
            spans: Arc::default(),
            rope: Rope::new(),
            line_cache: Mutex::new(TwoGenCache::new(LINE_CACHE_GENERATION_CAP)),
        }
    }
}

static EMPTY_HIGHLIGHT_SPANS: OnceLock<Arc<[HighlightSpan]>> = OnceLock::new();

#[inline]
fn empty_highlight_spans() -> Arc<[HighlightSpan]> {
    Arc::clone(EMPTY_HIGHLIGHT_SPANS.get_or_init(|| Arc::from(&[][..])))
}

impl std::fmt::Debug for DocHighlightState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DocHighlightState")
            .field("latest_requested_revision", &self.latest_requested_revision)
            .field("completed_revision", &self.completed_revision)
            .field("span_count", &self.spans.len())
            .finish()
    }
}

/// Callback invoked whenever a background highlight job commits fresh spans.
pub type HighlightReadyCallback = Arc<dyn Fn(DocumentId, DocRevision) + Send + Sync>;

/// Thread-safe background `tree-sitter` syntax highlighter that uses incremental
/// `Tree::edit` + zero-copy `Rope` chunk parsing, automatically cancels stale revisions,
/// and serves O(1) cached per-line `Arc<[HighlightSpan]>` as well as O(log N) viewport queries.
pub struct SyntaxHighlighter {
    tx: Mutex<Option<mpsc::Sender<WorkerMsg>>>,
    state: Arc<RwLock<HashMap<DocumentId, DocHighlightState>>>,
    ready_notify: Arc<(Mutex<u64>, Condvar)>,
    cancelled_count: Arc<AtomicU64>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl std::fmt::Debug for SyntaxHighlighter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyntaxHighlighter")
            .field("cancelled_count", &self.cancelled_count.load(Ordering::Relaxed))
            .finish()
    }
}

impl Default for SyntaxHighlighter {
    fn default() -> Self {
        Self::new()
    }
}

impl SyntaxHighlighter {
    pub fn new() -> Self {
        Self::with_callback(None)
    }

    /// Creates a lightweight no-op highlighter with zero background worker threads
    /// (used by isolated `DocumentStore::new_isolated()` snapshots such as Multi-Diff).
    pub fn disabled() -> Self {
        Self {
            tx: Mutex::new(None),
            state: Arc::new(RwLock::new(HashMap::new())),
            ready_notify: Arc::new((Mutex::new(0u64), Condvar::new())),
            cancelled_count: Arc::new(AtomicU64::new(0)),
            worker: Mutex::new(None),
        }
    }

    pub fn with_callback(on_ready: Option<HighlightReadyCallback>) -> Self {
        let (tx, rx) = mpsc::channel::<WorkerMsg>();
        let state: Arc<RwLock<HashMap<DocumentId, DocHighlightState>>> =
            Arc::new(RwLock::new(HashMap::new()));
        let ready_notify = Arc::new((Mutex::new(0u64), Condvar::new()));
        let cancelled_count = Arc::new(AtomicU64::new(0));

        let state_bg = Arc::clone(&state);
        let notify_bg = Arc::clone(&ready_notify);
        let cancelled_bg = Arc::clone(&cancelled_count);

        let handle = std::thread::Builder::new()
            .name("aexus-doc-highlighter".to_owned())
            .spawn(move || {
                Self::worker_loop(rx, state_bg, notify_bg, cancelled_bg, on_ready);
            })
            .expect("failed to spawn aexus-doc-highlighter thread");

        Self {
            tx: Mutex::new(Some(tx)),
            state,
            ready_notify,
            cancelled_count,
            worker: Mutex::new(Some(handle)),
        }
    }

    fn merge_queued_request(prev: HighlightRequest, mut next: HighlightRequest) -> HighlightRequest {
        if next.backend != prev.backend {
            return next;
        }
        if let (Some(prev_base), Some(next_base)) = (prev.base_revision, next.base_revision)
            && prev.revision == next_base
            && !prev.edits.is_empty()
            && !next.edits.is_empty()
        {
            let mut combined = prev.edits;
            combined.append(&mut next.edits);
            next.base_revision = Some(prev_base);
            next.edits = combined;
            return next;
        }
        if next.base_revision.is_some() && Some(prev.revision) != next.base_revision {
            next.base_revision = None;
            next.edits.clear();
        }
        next
    }

    fn worker_loop(
        rx: mpsc::Receiver<WorkerMsg>,
        state: Arc<RwLock<HashMap<DocumentId, DocHighlightState>>>,
        ready_notify: Arc<(Mutex<u64>, Condvar)>,
        cancelled_count: Arc<AtomicU64>,
        on_ready: Option<HighlightReadyCallback>,
    ) {
        let mut parsers: HashMap<SyntaxLanguage, Parser> = HashMap::new();
        let mut md_parser: Option<Parser> = None;
        let mut md_inline_parser: Option<Parser> = None;
        let mut tree_cache: HashMap<DocumentId, WorkerTreeCache> = HashMap::new();

        while let Ok(first_msg) = rx.recv() {
            let mut batch: HashMap<DocumentId, HighlightRequest> = HashMap::new();
            match first_msg {
                WorkerMsg::Request(req) => {
                    batch.insert(req.doc_id.clone(), *req);
                }
                WorkerMsg::Remove(doc_id) => {
                    tree_cache.remove(&doc_id);
                }
            }
            while let Ok(next_msg) = rx.try_recv() {
                match next_msg {
                    WorkerMsg::Remove(doc_id) => {
                        tree_cache.remove(&doc_id);
                        batch.remove(&doc_id);
                    }
                    WorkerMsg::Request(next_req) => {
                        let next_req = *next_req;
                        if let Some(prev) = batch.remove(&next_req.doc_id) {
                            cancelled_count.fetch_add(1, Ordering::Relaxed);
                            if next_req.revision >= prev.revision {
                                let merged = Self::merge_queued_request(prev, next_req);
                                batch.insert(merged.doc_id.clone(), merged);
                            } else {
                                batch.insert(prev.doc_id.clone(), prev);
                            }
                        } else {
                            batch.insert(next_req.doc_id.clone(), next_req);
                        }
                    }
                }
            }

            if batch.is_empty() {
                continue;
            }

            {
                let guard = state.read().unwrap_or_else(|e| e.into_inner());
                tree_cache.retain(|doc_id, _| guard.contains_key(doc_id));
            }

            for (_doc_id, req) in batch {
                let is_stale_before = {
                    let guard = state.read().unwrap_or_else(|e| e.into_inner());
                    guard
                        .get(&req.doc_id)
                        .is_none_or(|s| req.revision < s.latest_requested_revision)
                };
                if is_stale_before {
                    if !req.edits.is_empty() {
                        tree_cache.remove(&req.doc_id);
                    }
                    cancelled_count.fetch_add(1, Ordering::Relaxed);
                    Self::bump_notify(&ready_notify);
                    continue;
                }

                let rope = req.source.into_rope();
                let mut incremental_dirty: Option<Range<usize>> = None;

                let spans: Arc<Vec<HighlightSpan>> = match req.backend {
                    HighlightBackend::TreeSitter(SyntaxLanguage::Markdown) => {
                        let prev_cached = tree_cache.remove(&req.doc_id);
                        let old_md_tree = if !req.edits.is_empty()
                            && let Some(mut prev) = prev_cached
                            && prev.language == SyntaxLanguage::Markdown
                            && Some(prev.revision) == req.base_revision
                        {
                            for edit in &req.edits {
                                prev.tree.edit(edit);
                            }
                            Some(prev.tree)
                        } else {
                            None
                        };
                        let parser = md_parser.get_or_insert_with(|| {
                            let mut p = Parser::new();
                            let _ = p.set_language(&SyntaxLanguage::Markdown.ts_language());
                            p
                        });
                        if let Some(tree) = parse_rope(parser, &rope, old_md_tree.as_ref()) {
                            let inline = md_inline_parser.get_or_insert_with(|| {
                                let mut p = Parser::new();
                                let _ = p.set_language(&tree_sitter_md::INLINE_LANGUAGE.into());
                                p
                            });
                            let mut out = Vec::new();
                            collect_markdown_spans(
                                tree.root_node(),
                                &rope,
                                inline,
                                &mut parsers,
                                &mut out,
                            );
                            normalize_spans(&mut out);
                            let shared = Arc::new(out);
                            tree_cache.insert(
                                req.doc_id.clone(),
                                WorkerTreeCache {
                                    language: SyntaxLanguage::Markdown,
                                    revision: req.revision,
                                    tree,
                                    spans: Arc::clone(&shared),
                                },
                            );
                            shared
                        } else {
                            Arc::new(Vec::new())
                        }
                    }
                    HighlightBackend::TreeSitter(lang) => {
                        let parser = parsers.entry(lang).or_insert_with(|| {
                            let mut p = Parser::new();
                            let _ = p.set_language(&lang.ts_language());
                            p
                        });

                        let prev_cached = tree_cache.remove(&req.doc_id);
                        let can_incremental = !req.edits.is_empty()
                            && prev_cached.as_ref().is_some_and(|c| {
                                c.language == lang && Some(c.revision) == req.base_revision
                            });

                        let parsed = if can_incremental {
                            let prev = prev_cached.unwrap();
                            compute_incremental_code_spans(
                                lang,
                                parser,
                                &rope,
                                prev.tree,
                                prev.spans,
                                &req.edits,
                            )
                        } else if let Some(tree) = parse_rope(parser, &rope, None) {
                            let mut out = Vec::new();
                            collect_code_spans(
                                lang,
                                tree.root_node(),
                                &rope,
                                0..rope.len_bytes(),
                                &mut out,
                            );
                            normalize_spans(&mut out);
                            Some((tree, out, None))
                        } else {
                            None
                        };

                        if let Some((tree, out, dirty_range)) = parsed {
                            incremental_dirty = dirty_range;
                            let shared = Arc::new(out);
                            tree_cache.insert(
                                req.doc_id.clone(),
                                WorkerTreeCache {
                                    language: lang,
                                    revision: req.revision,
                                    tree,
                                    spans: Arc::clone(&shared),
                                },
                            );
                            shared
                        } else {
                            Arc::new(Vec::new())
                        }
                    }
                    HighlightBackend::Lexical(lex_lang) => {
                        tree_cache.remove(&req.doc_id);
                        Arc::new(highlight_lexical_rope(lex_lang, &rope))
                    }
                };

                let committed = {
                    let mut guard = state.write().unwrap_or_else(|e| e.into_inner());
                    match guard.get_mut(&req.doc_id) {
                        Some(doc_state) if doc_state.latest_requested_revision == req.revision => {
                            let old_bytes = doc_state.rope.len_bytes();
                            let old_lines = doc_state.rope.len_lines();
                            doc_state.completed_revision = Some(req.revision);
                            doc_state.spans = spans;
                            doc_state.rope = rope;
                            let mut lc = doc_state
                                .line_cache
                                .lock()
                                .unwrap_or_else(|e| e.into_inner());
                            if let Some(dirty) = incremental_dirty {
                                let new_len = doc_state.rope.len_bytes();
                                let dirty_start_line =
                                    doc_state.rope.byte_to_line(dirty.start.min(new_len));
                                let dirty_end_line =
                                    doc_state.rope.byte_to_line(dirty.end.min(new_len));
                                if old_bytes == new_len && old_lines == doc_state.rope.len_lines()
                                {
                                    lc.retain(|&ln, _| ln < dirty_start_line || ln > dirty_end_line);
                                } else {
                                    lc.retain(|&ln, _| ln < dirty_start_line);
                                }
                            } else {
                                lc.clear();
                            }
                            true
                        }
                        _ => {
                            cancelled_count.fetch_add(1, Ordering::Relaxed);
                            false
                        }
                    }
                };

                Self::bump_notify(&ready_notify);
                if committed && let Some(cb) = &on_ready {
                    cb(req.doc_id, req.revision);
                }
            }
        }
    }

    fn bump_notify(ready_notify: &(Mutex<u64>, Condvar)) {
        let (lock, cvar) = ready_notify;
        let mut seq = lock.lock().unwrap_or_else(|e| e.into_inner());
        *seq = seq.wrapping_add(1);
        cvar.notify_all();
    }

    /// Schedule background syntax highlighting for `(doc_id, revision)` from a `String`.
    /// Any older in-flight or queued revision for `doc_id` is automatically cancelled.
    pub fn schedule(
        &self,
        doc_id: DocumentId,
        revision: DocRevision,
        language: SyntaxLanguage,
        text: String,
    ) {
        self.schedule_request(
            doc_id,
            None,
            revision,
            HighlightBackend::TreeSitter(language),
            HighlightSource::Text(text),
            Vec::new(),
        );
    }

    /// Schedule background syntax highlighting using an O(1) cloned `ropey::Rope` snapshot,
    /// avoiding any full-document string allocation on the foreground edit thread.
    pub fn schedule_rope(
        &self,
        doc_id: DocumentId,
        revision: DocRevision,
        language: SyntaxLanguage,
        rope: Rope,
    ) {
        self.schedule_request(
            doc_id,
            None,
            revision,
            HighlightBackend::TreeSitter(language),
            HighlightSource::Rope(rope),
            Vec::new(),
        );
    }

    pub(crate) fn schedule_backend_rope(
        &self,
        doc_id: DocumentId,
        base_revision: Option<DocRevision>,
        revision: DocRevision,
        backend: HighlightBackend,
        rope: Rope,
        edits: Vec<InputEdit>,
    ) {
        self.schedule_request(
            doc_id,
            base_revision,
            revision,
            backend,
            HighlightSource::Rope(rope),
            edits,
        );
    }

    fn schedule_request(
        &self,
        doc_id: DocumentId,
        base_revision: Option<DocRevision>,
        revision: DocRevision,
        backend: HighlightBackend,
        source: HighlightSource,
        edits: Vec<InputEdit>,
    ) {
        {
            let mut guard = self.state.write().unwrap_or_else(|e| e.into_inner());
            let entry = guard.entry(doc_id.clone()).or_default();
            if revision < entry.latest_requested_revision {
                self.cancelled_count.fetch_add(1, Ordering::Relaxed);
                return;
            }
            entry.latest_requested_revision = revision;
        }

        let tx_guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = tx_guard.as_ref() {
            let _ = tx.send(WorkerMsg::Request(Box::new(HighlightRequest {
                doc_id,
                base_revision,
                revision,
                backend,
                source,
                edits,
            })));
        }
    }

    /// Remove cached highlight state for a closed document and immediately evict its worker tree.
    pub fn remove(&self, doc_id: &DocumentId) {
        self.state
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(doc_id);
        let tx_guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = tx_guard.as_ref() {
            let _ = tx.send(WorkerMsg::Remove(doc_id.clone()));
        }
    }

    /// Return the latest revision whose highlights have been committed for `doc_id`.
    pub fn completed_revision(&self, doc_id: &DocumentId) -> Option<DocRevision> {
        self.state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(doc_id)
            .and_then(|s| s.completed_revision)
    }

    /// Return the highest revision requested for `doc_id`.
    pub fn latest_requested_revision(&self, doc_id: &DocumentId) -> Option<DocRevision> {
        self.state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(doc_id)
            .map(|s| s.latest_requested_revision)
    }

    /// Number of stale highlight revisions skipped or discarded.
    pub fn cancelled_count(&self) -> u64 {
        self.cancelled_count.load(Ordering::Relaxed)
    }

    /// Block up to `timeout` until `doc_id` reaches at least `target_revision` (returns `true` if reached).
    pub fn wait_for_revision(
        &self,
        doc_id: &DocumentId,
        target_revision: DocRevision,
        timeout: Duration,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        let (lock, cvar) = &*self.ready_notify;
        let mut seq = lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if self
                .completed_revision(doc_id)
                .is_some_and(|r| r >= target_revision)
            {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let (new_seq, wait_res) = cvar
                .wait_timeout(seq, deadline - now)
                .unwrap_or_else(|e| e.into_inner());
            seq = new_seq;
            if wait_res.timed_out() {
                return self
                    .completed_revision(doc_id)
                    .is_some_and(|r| r >= target_revision);
            }
        }
    }

    /// Zero-allocation cached single-line highlight lookup (`Arc<[HighlightSpan]>`).
    /// Lazily slices and caches spans overlapping `line` (0-based) so repeated 120Hz frame renders
    /// of unchanged viewport lines perform an O(1) `Arc` clone with zero heap allocations.
    pub fn highlights_for_line(&self, doc_id: &DocumentId, line: usize) -> Arc<[HighlightSpan]> {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        let Some(doc_state) = guard.get(doc_id) else {
            return empty_highlight_spans();
        };
        let total_lines = doc_state.rope.len_lines();
        if doc_state.spans.is_empty() || line >= total_lines {
            return empty_highlight_spans();
        }
        {
            let mut lc = doc_state
                .line_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = lc.get_promote(&line) {
                return Arc::clone(cached);
            }
        }

        let start_byte = doc_state.rope.line_to_byte(line);
        let end_byte = if line + 1 < total_lines {
            doc_state.rope.line_to_byte(line + 1)
        } else {
            doc_state.rope.len_bytes()
        };
        if start_byte >= end_byte {
            return empty_highlight_spans();
        }

        let first_idx = doc_state
            .spans
            .partition_point(|span| span.byte_range.end <= start_byte);
        let mut line_spans = Vec::new();
        for span in &doc_state.spans[first_idx..] {
            if span.byte_range.start >= end_byte {
                break;
            }
            line_spans.push(span.clone());
        }
        let arc_slice: Arc<[HighlightSpan]> = line_spans.into();
        doc_state
            .line_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(line, Arc::clone(&arc_slice));
        arc_slice
    }

    /// Fast O(log N + visible_spans) viewport query returning all highlight spans overlapping
    /// `line_range` (`start_line..end_line`, 0-based).
    pub fn highlights_for_line_range(
        &self,
        doc_id: &DocumentId,
        line_range: Range<usize>,
    ) -> Vec<HighlightSpan> {
        if line_range.start >= line_range.end {
            return Vec::new();
        }
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        let Some(doc_state) = guard.get(doc_id) else {
            return Vec::new();
        };
        let total_lines = doc_state.rope.len_lines();
        if doc_state.spans.is_empty() || line_range.start >= total_lines {
            return Vec::new();
        }

        let start_byte = doc_state.rope.line_to_byte(line_range.start);
        let end_byte = if line_range.end < total_lines {
            doc_state.rope.line_to_byte(line_range.end)
        } else {
            doc_state.rope.len_bytes()
        };

        if start_byte >= end_byte {
            return Vec::new();
        }

        let first_idx = doc_state
            .spans
            .partition_point(|span| span.byte_range.end <= start_byte);

        let mut out = Vec::new();
        for span in &doc_state.spans[first_idx..] {
            if span.byte_range.start >= end_byte {
                break;
            }
            out.push(span.clone());
        }
        out
    }

    /// Return all stored highlight spans for `doc_id`.
    pub fn all_highlights(&self, doc_id: &DocumentId) -> Vec<HighlightSpan> {
        self.state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(doc_id)
            .map(|s| (*s.spans).clone())
            .unwrap_or_default()
    }
}

impl Drop for SyntaxHighlighter {
    fn drop(&mut self) {
        self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(handle) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take()
            && handle.thread().id() != std::thread::current().id()
        {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::highlight::{HighlightScope, lex_line_spans};

    #[test]
    fn two_gen_line_cache_swaps_without_cliff_and_promotes_hot_lines() {
        let mut cache: TwoGenCache<usize, Arc<[HighlightSpan]>> =
            TwoGenCache::new(LINE_CACHE_GENERATION_CAP);
        for line in 0..LINE_CACHE_GENERATION_CAP {
            let span: Arc<[HighlightSpan]> = vec![HighlightSpan {
                byte_range: line..line + 1,
                scope: HighlightScope::Keyword,
            }]
            .into();
            cache.insert(line, span);
        }
        assert_eq!(cache.len(), LINE_CACHE_GENERATION_CAP);

        let extra: Arc<[HighlightSpan]> = vec![HighlightSpan {
            byte_range: 9999..10000,
            scope: HighlightScope::String,
        }]
        .into();
        cache.insert(LINE_CACHE_GENERATION_CAP, extra);
        assert_eq!(cache.len(), LINE_CACHE_GENERATION_CAP + 1);

        let hot_line = LINE_CACHE_GENERATION_CAP - 1;
        let hit = cache
            .get_promote(&hot_line)
            .expect("hot line must survive generation swap");
        assert_eq!(hit.len(), 1);
        assert_eq!(hit[0].byte_range, hot_line..hot_line + 1);

        cache.retain(|&ln, _| ln >= LINE_CACHE_GENERATION_CAP - 2);
        assert!(cache.get(&0).is_none());
        assert!(cache.get(&(LINE_CACHE_GENERATION_CAP - 2)).is_some());
    }

    #[test]
    fn unified_lex_line_spans_covers_all_fallback_languages() {
        let gi_comment = lex_line_spans("# build artifacts", 0, "/repo/.gitignore");
        assert!(gi_comment.iter().any(|s| s.scope == HighlightScope::Comment));

        let gi_neg = lex_line_spans("!target/*.rs", 10, "/repo/.gitignore");
        assert!(gi_neg.iter().any(|s| s.scope == HighlightScope::Keyword));
        assert!(gi_neg.iter().any(|s| s.scope == HighlightScope::Operator));

        let swift = lex_line_spans("@MainActor struct AppView { let x = 42 }", 0, "App.swift");
        assert!(swift.iter().any(|s| s.scope == HighlightScope::Attribute));
        assert!(swift.iter().any(|s| s.scope == HighlightScope::Keyword));
        assert!(swift.iter().any(|s| s.scope == HighlightScope::Type));
        assert!(swift.iter().any(|s| s.scope == HighlightScope::Number));

        let toml = lex_line_spans("version = \"1.0.0\" # semver", 0, "Cargo.toml");
        assert!(toml.iter().any(|s| s.scope == HighlightScope::Property));
        assert!(toml.iter().any(|s| s.scope == HighlightScope::String));
        assert!(toml.iter().any(|s| s.scope == HighlightScope::Comment));

        let sh = lex_line_spans("export PATH=\"$HOME/bin\"", 0, "deploy.sh");
        assert!(sh.iter().any(|s| s.scope == HighlightScope::Keyword));
        assert!(sh.iter().any(|s| s.scope == HighlightScope::Property));
        assert!(sh.iter().any(|s| s.scope == HighlightScope::String));

        for (src, path) in [
            ("pub async fn run<'a>(x: usize) -> bool { true }", "lib.rs"),
            ("export async function fetchItem(id: string) { return true; }", "api.ts"),
            ("export const Card = () => { const n: number = 1; };", "Card.tsx"),
            ("async function init() { const ok = true; }", "main.js"),
            ("async def compute(self, count): return True # ok", "worker.py"),
            ("SELECT id FROM users WHERE active = TRUE;", "query.sql"),
        ] {
            let spans = lex_line_spans(src, 0, path);
            assert!(
                spans.iter().any(|s| s.scope == HighlightScope::Keyword),
                "expected keyword spans for {path}"
            );
        }
    }
}
