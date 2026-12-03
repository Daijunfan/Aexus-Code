//! Debounced, storm-safe filesystem watcher publishing [`FsChangeEvent`] over `tokio::sync::broadcast`.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::path::normalize_local_path;

/// Default debounce window for coalescing bursts of filesystem events.
pub const DEFAULT_WATCHER_DEBOUNCE: Duration = Duration::from_millis(120);
/// Maximum paths accumulated per batch before an immediate flush (prevents unbounded heap growth).
const MAX_BATCH_PATHS: usize = 1024;
/// Default broadcast channel capacity.
const DEFAULT_BROADCAST_CAPACITY: usize = 256;

/// Coarse classification of a filesystem change event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FsChangeKind {
    Created,
    Modified,
    Removed,
    Renamed,
    Other,
}

/// Batched, debounced filesystem change notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsChangeEvent {
    pub paths: Vec<String>,
    pub kind: FsChangeKind,
}

/// Watches a workspace root recursively using `notify::RecommendedWatcher`,
/// debouncing rapid event bursts with a bounded maximum batch delay (preventing starvation
/// during continuous build/edit storms) and broadcasting [`FsChangeEvent`]s.
pub struct WorkspaceWatcher {
    root: PathBuf,
    tx: broadcast::Sender<FsChangeEvent>,
    _watcher: Option<RecommendedWatcher>,
    raw_tx: Option<mpsc::SyncSender<RawFsEvent>>,
    worker: Option<JoinHandle<()>>,
}

struct RawFsEvent {
    paths: Vec<String>,
    kind: FsChangeKind,
}

impl WorkspaceWatcher {
    /// Creates a new [`WorkspaceWatcher`] with [`DEFAULT_WATCHER_DEBOUNCE`].
    pub fn with_default_debounce(root: impl AsRef<Path>) -> Result<Self> {
        Self::new(root, DEFAULT_WATCHER_DEBOUNCE)
    }

    /// Starts watching `root` recursively and coalescing events over `debounce`.
    pub fn new(root: impl AsRef<Path>, debounce: Duration) -> Result<Self> {
        let root_path = root.as_ref().to_path_buf();
        if !root_path.exists() {
            anyhow::bail!("watch root does not exist: {}", root_path.display());
        }

        let (tx, _) = broadcast::channel(DEFAULT_BROADCAST_CAPACITY);
        let (raw_tx, raw_rx) = mpsc::sync_channel::<RawFsEvent>(256);
        let overflowed = Arc::new(AtomicBool::new(false));

        let watch_root = root_path.clone();
        let canon_watch_root = std::fs::canonicalize(&root_path).ok();
        let callback_tx = raw_tx.clone();
        let callback_overflow = Arc::clone(&overflowed);
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else {
                return;
            };
            if matches!(event.kind, EventKind::Access(_)) {
                return;
            }
            let kind = map_event_kind(&event.kind);
            let paths: Vec<String> = event
                .paths
                .into_iter()
                .filter(|p| {
                    !is_ignored_watch_path_under_root(
                        p,
                        &watch_root,
                        canon_watch_root.as_deref(),
                    )
                })
                .map(|p| normalize_local_path(p.to_string_lossy()))
                .filter(|p| !p.is_empty())
                .collect();

            if paths.is_empty() {
                return;
            }
            if let Err(mpsc::TrySendError::Full(_)) =
                callback_tx.try_send(RawFsEvent { paths, kind })
            {
                callback_overflow.store(true, Ordering::Release);
            }
        })
        .context("failed to initialize filesystem watcher")?;

        watcher
            .watch(&root_path, RecursiveMode::Recursive)
            .with_context(|| format!("failed to watch directory: {}", root_path.display()))?;

        let broadcast_tx = tx.clone();
        let norm_root = normalize_local_path(root_path.to_string_lossy());
        let worker = thread::Builder::new()
            .name("aexus-fs-watcher-debounce".to_owned())
            .spawn(move || debounce_loop(raw_rx, broadcast_tx, debounce, overflowed, norm_root))
            .context("failed to spawn watcher debounce thread")?;

        Ok(Self {
            root: root_path,
            tx,
            _watcher: Some(watcher),
            raw_tx: Some(raw_tx),
            worker: Some(worker),
        })
    }

    /// Subscribes to debounced [`FsChangeEvent`] notifications.
    pub fn subscribe(&self) -> broadcast::Receiver<FsChangeEvent> {
        self.tx.subscribe()
    }

    /// Returns the watched workspace root path.
    pub fn root(&self) -> &Path {
        &self.root
    }
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        self._watcher.take();
        self.raw_tx.take();
        if let Some(handle) = self.worker.take()
            && handle.thread().id() != thread::current().id()
        {
            let _ = handle.join();
        }
    }
}

fn debounce_loop(
    rx: mpsc::Receiver<RawFsEvent>,
    tx: broadcast::Sender<FsChangeEvent>,
    debounce: Duration,
    overflowed: Arc<AtomicBool>,
    norm_root: String,
) {
    let max_batch_wait = debounce
        .saturating_mul(4)
        .clamp(Duration::from_millis(120), Duration::from_millis(600));
    let mut pending_paths: BTreeSet<String> = BTreeSet::new();
    let mut pending_kind: Option<FsChangeKind> = None;
    let mut quiet_deadline: Option<Instant> = None;
    let mut max_deadline: Option<Instant> = None;

    loop {
        if overflowed.swap(false, Ordering::AcqRel) {
            let now = Instant::now();
            if !norm_root.is_empty() {
                pending_paths.insert(norm_root.clone());
            }
            pending_kind = Some(merge_kind(pending_kind, FsChangeKind::Modified));
            quiet_deadline = Some(now + debounce);
            if max_deadline.is_none() {
                max_deadline = Some(now + max_batch_wait);
            }
        }
        let effective_deadline = match (quiet_deadline, max_deadline) {
            (Some(q), Some(m)) => Some(q.min(m)),
            (Some(q), None) => Some(q),
            (None, Some(m)) => Some(m),
            (None, None) => None,
        };

        let next_event = match effective_deadline {
            None => match rx.recv() {
                Ok(ev) => Some(ev),
                Err(_) => break,
            },
            Some(dl) => {
                let now = Instant::now();
                if now >= dl {
                    flush_pending(&mut pending_paths, &mut pending_kind, &tx);
                    quiet_deadline = None;
                    max_deadline = None;
                    continue;
                }
                match rx.recv_timeout(dl.saturating_duration_since(now)) {
                    Ok(ev) => Some(ev),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        flush_pending(&mut pending_paths, &mut pending_kind, &tx);
                        quiet_deadline = None;
                        max_deadline = None;
                        continue;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        flush_pending(&mut pending_paths, &mut pending_kind, &tx);
                        break;
                    }
                }
            }
        };

        if let Some(ev) = next_event {
            let now = Instant::now();
            for p in ev.paths {
                pending_paths.insert(p);
            }
            pending_kind = Some(merge_kind(pending_kind, ev.kind));

            if pending_paths.len() >= MAX_BATCH_PATHS {
                flush_pending(&mut pending_paths, &mut pending_kind, &tx);
                quiet_deadline = None;
                max_deadline = None;
            } else {
                quiet_deadline = Some(now + debounce);
                if max_deadline.is_none() {
                    max_deadline = Some(now + max_batch_wait);
                }
            }
        }
    }
}

fn flush_pending(
    paths: &mut BTreeSet<String>,
    kind: &mut Option<FsChangeKind>,
    tx: &broadcast::Sender<FsChangeEvent>,
) {
    if paths.is_empty() {
        *kind = None;
        return;
    }
    let event = FsChangeEvent {
        paths: std::mem::take(paths).into_iter().collect(),
        kind: kind.take().unwrap_or(FsChangeKind::Other),
    };
    let _ = tx.send(event);
}

fn merge_kind(existing: Option<FsChangeKind>, incoming: FsChangeKind) -> FsChangeKind {
    match existing {
        None => incoming,
        Some(prev) if prev == incoming => prev,
        Some(_) => FsChangeKind::Modified,
    }
}

fn map_event_kind(kind: &EventKind) -> FsChangeKind {
    match kind {
        EventKind::Create(_) => FsChangeKind::Created,
        EventKind::Modify(ModifyKind::Name(_)) => FsChangeKind::Renamed,
        EventKind::Modify(_) => FsChangeKind::Modified,
        EventKind::Remove(_) => FsChangeKind::Removed,
        _ => FsChangeKind::Other,
    }
}

fn is_ignored_watch_path_under_root(
    path: &Path,
    root: &Path,
    canon_root: Option<&Path>,
) -> bool {
    if let Some(cr) = canon_root
        && let Ok(rel) = path.strip_prefix(cr)
    {
        return is_ignored_watch_path(rel);
    }
    if let Ok(rel) = path.strip_prefix(root) {
        return is_ignored_watch_path(rel);
    }
    let norm_path = normalize_local_path(path.to_string_lossy());
    let norm_root = normalize_local_path(root.to_string_lossy());
    if !norm_root.is_empty()
        && let Some(rest) = norm_path
            .strip_prefix(norm_root.trim_end_matches('/'))
            .and_then(|s| s.strip_prefix('/'))
    {
        return is_ignored_watch_path(Path::new(rest));
    }
    if let Some(cr) = canon_root {
        let norm_cr = normalize_local_path(cr.to_string_lossy());
        if !norm_cr.is_empty()
            && let Some(rest) = norm_path
                .strip_prefix(norm_cr.trim_end_matches('/'))
                .and_then(|s| s.strip_prefix('/'))
        {
            return is_ignored_watch_path(Path::new(rest));
        }
    }
    path.file_name()
        .is_some_and(|name| is_ignored_watch_path(Path::new(name)))
}

/// Returns `true` if `path` belongs to build/VCS directories or transient OS/editor swap files
/// that should never trigger workspace refresh storms (while allowing `.git/HEAD`, `.git/index`,
/// `.git/packed-refs`, merge/rebase state files, and `.git/refs/**` transitions through).
pub fn is_ignored_watch_path(path: &Path) -> bool {
    let mut comps = path.components().peekable();
    while let Some(c) = comps.next() {
        let name = c.as_os_str();
        if name == ".git" {
            let Some(next) = comps.next() else {
                return true;
            };
            let sub = next.as_os_str();
            if comps.peek().is_none() {
                if sub == "HEAD"
                    || sub == "index"
                    || sub == "packed-refs"
                    || sub == "MERGE_HEAD"
                    || sub == "REBASE_HEAD"
                    || sub == "CHERRY_PICK_HEAD"
                    || sub == "REVERT_HEAD"
                {
                    return false;
                }
                return true;
            }
            if sub == "refs" {
                let is_lock = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| {
                        n.ends_with(".lock")
                            || n.contains(".aexus-tmp.")
                            || n.ends_with(".swp")
                            || n.ends_with('~')
                    });
                return is_lock;
            }
            return true;
        }
        if name == "target"
            || name == "node_modules"
            || name == ".next"
            || name == "dist"
            || name == "build"
            || name == "__pycache__"
            || name == ".venv"
        {
            return true;
        }
    }

    if let Some(file_name) = path.file_name().and_then(|n| n.to_str())
        && (file_name == ".DS_Store"
            || file_name == "Thumbs.db"
            || file_name.contains(".aexus-tmp.")
            || file_name.ends_with(".swp")
            || file_name.ends_with(".swo")
            || file_name.ends_with('~'))
    {
        return true;
    }

    false
}
