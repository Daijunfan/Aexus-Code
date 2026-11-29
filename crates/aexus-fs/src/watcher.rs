//! Debounced filesystem watcher publishing [`FsChangeEvent`] over `tokio::sync::broadcast`.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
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
/// debouncing rapid event bursts and broadcasting [`FsChangeEvent`]s.
pub struct WorkspaceWatcher {
    root: PathBuf,
    tx: broadcast::Sender<FsChangeEvent>,
    _watcher: RecommendedWatcher,
    raw_tx: Option<mpsc::Sender<RawFsEvent>>,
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
        let (raw_tx, raw_rx) = mpsc::channel::<RawFsEvent>();

        let callback_tx = raw_tx.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            let Ok(event) = res else {
                return;
            };
            let kind = map_event_kind(&event.kind);
            let paths: Vec<String> = event
                .paths
                .into_iter()
                .filter(|p| !is_ignored_watch_path(p))
                .map(|p| normalize_local_path(p.to_string_lossy()))
                .filter(|p| !p.is_empty())
                .collect();

            if paths.is_empty() {
                return;
            }
            let _ = callback_tx.send(RawFsEvent { paths, kind });
        })
        .context("failed to initialize filesystem watcher")?;

        watcher
            .watch(&root_path, RecursiveMode::Recursive)
            .with_context(|| format!("failed to watch directory: {}", root_path.display()))?;

        let broadcast_tx = tx.clone();
        let worker = thread::Builder::new()
            .name("aexus-fs-watcher-debounce".to_owned())
            .spawn(move || debounce_loop(raw_rx, broadcast_tx, debounce))
            .context("failed to spawn watcher debounce thread")?;

        Ok(Self {
            root: root_path,
            tx,
            _watcher: watcher,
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
        // Drop raw_tx first; watcher drop will also close its callback_tx clone.
        self.raw_tx.take();
        // Replace with a dummy watcher? No, _watcher drops after this Drop body,
        // so we only detach the worker thread rather than blocking on join while
        // _watcher still holds callback_tx.
        let _ = self.worker.take();
    }
}

fn debounce_loop(
    rx: mpsc::Receiver<RawFsEvent>,
    tx: broadcast::Sender<FsChangeEvent>,
    debounce: Duration,
) {
    let mut pending_paths: BTreeSet<String> = BTreeSet::new();
    let mut pending_kind: Option<FsChangeKind> = None;
    let mut deadline: Option<Instant> = None;

    loop {
        let next_event = match deadline {
            None => match rx.recv() {
                Ok(ev) => Some(ev),
                Err(_) => break,
            },
            Some(dl) => {
                let now = Instant::now();
                if now >= dl {
                    flush_pending(&mut pending_paths, &mut pending_kind, &tx);
                    deadline = None;
                    continue;
                }
                match rx.recv_timeout(dl.saturating_duration_since(now)) {
                    Ok(ev) => Some(ev),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        flush_pending(&mut pending_paths, &mut pending_kind, &tx);
                        deadline = None;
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
            for p in ev.paths {
                pending_paths.insert(p);
            }
            pending_kind = Some(merge_kind(pending_kind, ev.kind));
            deadline = Some(Instant::now() + debounce);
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

fn is_ignored_watch_path(path: &Path) -> bool {
    path.components().any(|c| {
        let name = c.as_os_str();
        name == ".git" || name == "target" || name == "node_modules"
    })
}
