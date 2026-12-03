use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use aexus_contract::{DocRevision, DocumentId};
use ropey::Rope;
use tokio::sync::Notify;

use super::DocumentSymbol;
use super::extract::extract_document_symbols_rope;

/// Default trailing debounce interval for symbol extraction on edits (250 ms).
pub const DEFAULT_SYMBOL_DEBOUNCE_MS: u64 = 250;

/// Callback invoked whenever a background symbol extraction job commits fresh symbols.
pub type SymbolReadyCallback = Arc<dyn Fn(DocumentId, DocRevision) + Send + Sync>;

struct PendingSymbolJob {
    revision: DocRevision,
    path_or_lang: String,
    rope: Rope,
    due: Instant,
}

#[derive(Default)]
struct QueueState {
    pending: HashMap<DocumentId, PendingSymbolJob>,
    shutdown: bool,
}

#[derive(Default)]
struct DocSymbolState {
    latest_requested_revision: DocRevision,
    completed_revision: Option<DocRevision>,
    symbols: Arc<[DocumentSymbol]>,
}

static EMPTY_SYMBOLS: OnceLock<Arc<[DocumentSymbol]>> = OnceLock::new();

#[inline]
fn empty_symbols() -> Arc<[DocumentSymbol]> {
    Arc::clone(EMPTY_SYMBOLS.get_or_init(|| Arc::from(&[][..])))
}

/// Non-blocking, debounced background symbol index worker.
///
/// Accepts O(1)-cloned `ropey::Rope` snapshots + file path/language + `DocRevision`
/// so the UI thread never calls `buf.text()` or blocks on symbol parsing (PERF-01).
/// Serves O(1) `Arc<[DocumentSymbol]>` reads per `(DocumentId, DocRevision)` and wakes
/// subscribers via `tokio::sync::Notify` and/or `SymbolReadyCallback` with 0% idle CPU.
pub struct SymbolIndex {
    debounce: Duration,
    queue: Arc<(Mutex<QueueState>, Condvar)>,
    cache: Arc<RwLock<HashMap<DocumentId, DocSymbolState>>>,
    ready_notify: Arc<(Mutex<u64>, Condvar)>,
    async_notify: Arc<Notify>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl std::fmt::Debug for SymbolIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let cached = self.cache.read().map(|c| c.len()).unwrap_or(0);
        f.debug_struct("SymbolIndex")
            .field("debounce", &self.debounce)
            .field("cached_documents", &cached)
            .finish()
    }
}

impl Default for SymbolIndex {
    fn default() -> Self {
        Self::new()
    }
}

impl SymbolIndex {
    /// Creates a `SymbolIndex` with the default 250ms edit debounce.
    pub fn new() -> Self {
        Self::with_options(Duration::from_millis(DEFAULT_SYMBOL_DEBOUNCE_MS), None)
    }

    /// Creates a lightweight disabled `SymbolIndex` with zero background worker threads.
    pub fn disabled() -> Self {
        let queue = Arc::new((
            Mutex::new(QueueState {
                pending: HashMap::new(),
                shutdown: true,
            }),
            Condvar::new(),
        ));
        Self {
            debounce: Duration::from_millis(DEFAULT_SYMBOL_DEBOUNCE_MS),
            queue,
            cache: Arc::new(RwLock::new(HashMap::new())),
            ready_notify: Arc::new((Mutex::new(0u64), Condvar::new())),
            async_notify: Arc::new(Notify::new()),
            worker: Mutex::new(None),
        }
    }

    /// Creates a `SymbolIndex` with custom debounce interval and optional completion callback.
    pub fn with_options(debounce: Duration, on_ready: Option<SymbolReadyCallback>) -> Self {
        let queue = Arc::new((Mutex::new(QueueState::default()), Condvar::new()));
        let cache: Arc<RwLock<HashMap<DocumentId, DocSymbolState>>> =
            Arc::new(RwLock::new(HashMap::new()));
        let ready_notify = Arc::new((Mutex::new(0u64), Condvar::new()));
        let async_notify = Arc::new(Notify::new());

        let queue_bg = Arc::clone(&queue);
        let cache_bg = Arc::clone(&cache);
        let ready_bg = Arc::clone(&ready_notify);
        let async_bg = Arc::clone(&async_notify);

        let handle = std::thread::Builder::new()
            .name("aexus-doc-symbols".to_owned())
            .spawn(move || {
                Self::worker_loop(queue_bg, cache_bg, ready_bg, async_bg, on_ready);
            })
            .expect("failed to spawn aexus-doc-symbols thread");

        Self {
            debounce,
            queue,
            cache,
            ready_notify,
            async_notify,
            worker: Mutex::new(Some(handle)),
        }
    }

    fn worker_loop(
        queue: Arc<(Mutex<QueueState>, Condvar)>,
        cache: Arc<RwLock<HashMap<DocumentId, DocSymbolState>>>,
        ready_notify: Arc<(Mutex<u64>, Condvar)>,
        async_notify: Arc<Notify>,
        on_ready: Option<SymbolReadyCallback>,
    ) {
        let (q_lock, q_cvar) = &*queue;

        loop {
            let due_jobs: Vec<(DocumentId, PendingSymbolJob)> = {
                let mut guard = q_lock.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if guard.shutdown {
                        return;
                    }
                    if guard.pending.is_empty() {
                        guard = q_cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
                        continue;
                    }
                    let now = Instant::now();
                    let next_due = guard.pending.values().map(|j| j.due).min().unwrap();
                    if next_due > now {
                        let wait = next_due.saturating_duration_since(now);
                        let (g, _) = q_cvar
                            .wait_timeout(guard, wait)
                            .unwrap_or_else(|e| e.into_inner());
                        guard = g;
                        continue;
                    }
                    let ready_ids: Vec<DocumentId> = guard
                        .pending
                        .iter()
                        .filter(|(_, job)| job.due <= now)
                        .map(|(id, _)| id.clone())
                        .collect();
                    let mut batch = Vec::with_capacity(ready_ids.len());
                    for id in ready_ids {
                        if let Some(job) = guard.pending.remove(&id) {
                            batch.push((id, job));
                        }
                    }
                    break batch;
                }
            };

            for (doc_id, job) in due_jobs {
                // Skip before parsing if a newer revision has already been requested or doc closed.
                let is_stale_before = {
                    let guard = cache.read().unwrap_or_else(|e| e.into_inner());
                    guard
                        .get(&doc_id)
                        .is_none_or(|s| job.revision < s.latest_requested_revision)
                };
                if is_stale_before {
                    continue;
                }

                let extracted: Arc<[DocumentSymbol]> =
                    extract_document_symbols_rope(&job.path_or_lang, &job.rope).into();

                let committed = {
                    let mut guard = cache.write().unwrap_or_else(|e| e.into_inner());
                    match guard.get_mut(&doc_id) {
                        Some(entry) if entry.latest_requested_revision == job.revision => {
                            entry.completed_revision = Some(job.revision);
                            entry.symbols = extracted;
                            true
                        }
                        _ => false,
                    }
                };

                if committed {
                    {
                        let (r_lock, r_cvar) = &*ready_notify;
                        let mut seq = r_lock.lock().unwrap_or_else(|e| e.into_inner());
                        *seq = seq.wrapping_add(1);
                        r_cvar.notify_all();
                    }
                    async_notify.notify_waiters();
                    if let Some(cb) = &on_ready {
                        cb(doc_id, job.revision);
                    }
                }
            }
        }
    }

    /// Schedule debounced off-thread symbol extraction using an O(1) cloned `Rope`.
    /// Older revisions for `doc_id` are ignored; rapid edits coalesce to the latest revision.
    pub fn schedule(
        &self,
        doc_id: DocumentId,
        revision: DocRevision,
        path_or_lang: impl Into<String>,
        rope: Rope,
    ) {
        self.schedule_with_delay(doc_id, revision, path_or_lang.into(), rope, self.debounce);
    }

    /// Schedule immediate (zero-debounce) off-thread symbol extraction (e.g. on initial file open).
    pub fn schedule_immediate(
        &self,
        doc_id: DocumentId,
        revision: DocRevision,
        path_or_lang: impl Into<String>,
        rope: Rope,
    ) {
        self.schedule_with_delay(doc_id, revision, path_or_lang.into(), rope, Duration::ZERO);
    }

    fn schedule_with_delay(
        &self,
        doc_id: DocumentId,
        revision: DocRevision,
        path_or_lang: String,
        rope: Rope,
        delay: Duration,
    ) {
        {
            let mut guard = self.cache.write().unwrap_or_else(|e| e.into_inner());
            let entry = guard.entry(doc_id.clone()).or_default();
            if revision < entry.latest_requested_revision {
                return;
            }
            entry.latest_requested_revision = revision;
        }

        let (q_lock, q_cvar) = &*self.queue;
        let mut guard = q_lock.lock().unwrap_or_else(|e| e.into_inner());
        if guard.shutdown {
            return;
        }
        guard.pending.insert(
            doc_id,
            PendingSymbolJob {
                revision,
                path_or_lang,
                rope,
                due: Instant::now() + delay,
            },
        );
        q_cvar.notify_one();
    }

    /// Remove cached and pending symbols for a closed document.
    pub fn remove(&self, doc_id: &DocumentId) {
        self.cache
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(doc_id);
        let (q_lock, _) = &*self.queue;
        q_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending
            .remove(doc_id);
    }

    /// O(1) lookup returning `(completed_revision, Arc<[DocumentSymbol]>)` for `doc_id`.
    pub fn get(&self, doc_id: &DocumentId) -> Option<(DocRevision, Arc<[DocumentSymbol]>)> {
        let guard = self.cache.read().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(doc_id)?;
        let rev = entry.completed_revision?;
        Some((rev, Arc::clone(&entry.symbols)))
    }

    /// O(1) lookup returning `Arc<[DocumentSymbol]>` only if `revision` matches the cached version.
    pub fn get_for_revision(
        &self,
        doc_id: &DocumentId,
        revision: DocRevision,
    ) -> Option<Arc<[DocumentSymbol]>> {
        let guard = self.cache.read().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(doc_id)?;
        if entry.completed_revision == Some(revision) {
            Some(Arc::clone(&entry.symbols))
        } else {
            None
        }
    }

    /// O(1) lookup returning cached symbols or a shared empty `Arc<[]>` if not yet computed.
    pub fn symbols_or_empty(&self, doc_id: &DocumentId) -> Arc<[DocumentSymbol]> {
        let guard = self.cache.read().unwrap_or_else(|e| e.into_inner());
        match guard.get(doc_id) {
            Some(entry) if entry.completed_revision.is_some() => Arc::clone(&entry.symbols),
            _ => empty_symbols(),
        }
    }

    /// Returns the latest completed `DocRevision` for `doc_id`, if any.
    pub fn completed_revision(&self, doc_id: &DocumentId) -> Option<DocRevision> {
        self.cache
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(doc_id)
            .and_then(|e| e.completed_revision)
    }

    /// Async `tokio::sync::Notify` signaled via `notify_waiters()` whenever symbols refresh.
    pub fn notify(&self) -> Arc<Notify> {
        Arc::clone(&self.async_notify)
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
}

impl Drop for SymbolIndex {
    fn drop(&mut self) {
        {
            let (q_lock, q_cvar) = &*self.queue;
            let mut guard = q_lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.shutdown = true;
            guard.pending.clear();
            q_cvar.notify_all();
        }
        if let Some(handle) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take()
            && handle.thread().id() != std::thread::current().id()
        {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::symbols::{SymbolKind, active_symbol_at_line, extract_document_symbols};

    #[test]
    fn extracts_rust_markdown_and_python_symbols_equivalently_on_str_and_rope() {
        let src = "\
pub struct Engine {
    id: u32,
}

impl Engine {
    pub async fn start(&self) {}
    fn stop(&self) {}
}

pub fn run_all() {}
";
        let syms_str = extract_document_symbols("src/engine.rs", src);
        let syms_rope = extract_document_symbols_rope("src/engine.rs", &Rope::from_str(src));
        assert_eq!(syms_str, syms_rope);

        let names: Vec<(&str, SymbolKind, usize)> = syms_str
            .iter()
            .map(|s| (s.name.as_str(), s.kind, s.line))
            .collect();
        assert_eq!(
            names,
            vec![
                ("Engine", SymbolKind::Struct, 1),
                ("impl Engine", SymbolKind::Impl, 5),
                ("start", SymbolKind::Method, 6),
                ("stop", SymbolKind::Method, 7),
                ("run_all", SymbolKind::Function, 10),
            ]
        );
        assert_eq!(active_symbol_at_line(&syms_str, 6).unwrap().name, "start");
        assert_eq!(active_symbol_at_line(&syms_str, 10).unwrap().name, "run_all");

        let md = "# Title\n```md\n# Ignored\n```\n## Section A\n";
        let md_syms = extract_document_symbols("README.md", md);
        assert_eq!(md_syms.len(), 2);
        assert_eq!(md_syms[0].name, "Title");
        assert_eq!(md_syms[1].name, "Section A");
        assert_eq!(md_syms[1].depth, 1);

        let py = "class Runner:\n    async def execute(self):\n        pass\n";
        let py_syms = extract_document_symbols("main.py", py);
        assert_eq!(py_syms.len(), 2);
        assert_eq!(py_syms[0].kind, SymbolKind::Class);
        assert_eq!(py_syms[1].kind, SymbolKind::Method);
    }

    #[test]
    fn symbol_index_debounces_burst_and_serves_o1_arc_cache() {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_cb = Arc::clone(&calls);
        let index = SymbolIndex::with_options(
            Duration::from_millis(25),
            Some(Arc::new(move |_id, _rev| {
                calls_cb.fetch_add(1, Ordering::SeqCst);
            })),
        );
        let doc_id = DocumentId::new("doc-sym-debounce");

        for rev in 1..=15u64 {
            let src = format!("pub fn step_{rev}() {{}}\n");
            index.schedule(
                doc_id.clone(),
                DocRevision::new(rev),
                "src/lib.rs",
                Rope::from_str(&src),
            );
        }

        assert!(
            index.wait_for_revision(&doc_id, DocRevision::new(15), Duration::from_secs(2)),
            "debounced symbol job should finish"
        );
        // Rapid burst within 25ms coalesces into far fewer commits than 15
        assert!(calls.load(Ordering::SeqCst) <= 3);

        let arc_a = index
            .get_for_revision(&doc_id, DocRevision::new(15))
            .expect("rev 15 cached");
        let arc_b = index.symbols_or_empty(&doc_id);
        assert!(Arc::ptr_eq(&arc_a, &arc_b));
        assert_eq!(arc_a.len(), 1);
        assert_eq!(arc_a[0].name, "step_15");

        // Stale revision must be ignored
        index.schedule_immediate(
            doc_id.clone(),
            DocRevision::new(3),
            "src/lib.rs",
            Rope::from_str("pub fn stale() {}\n"),
        );
        std::thread::sleep(Duration::from_millis(20));
        assert_eq!(index.completed_revision(&doc_id), Some(DocRevision::new(15)));

        index.remove(&doc_id);
        assert!(index.get(&doc_id).is_none());
    }
}
