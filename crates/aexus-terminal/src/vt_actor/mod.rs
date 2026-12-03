mod actor_loop;
mod search;
pub mod snapshot;
#[cfg(test)]
mod tests;

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, RwLock, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub use actor_loop::VT_FRAME_BUDGET_MS;
pub use snapshot::{
    CELL_FLAG_BOLD, CELL_FLAG_DIM, CELL_FLAG_INVERSE, CELL_FLAG_ITALIC, CELL_FLAG_STRIKETHROUGH,
    CELL_FLAG_UNDERLINE, CELL_FLAG_WIDE, CELL_FLAG_WIDE_SPACER, TerminalCellSnapshot,
    TerminalColor, TerminalCursorShape, TerminalRenderSnapshot, TerminalRowSnapshot,
    TerminalSearchMatch, TerminalSearchOutcome,
};

use actor_loop::{VtCommand, VtSharedQueue, run_vt_actor_loop};

/// Default bounded channel capacity (number of byte chunks in flight) for backpressure.
pub const DEFAULT_VT_CHANNEL_CAPACITY: usize = 256;

/// Default bounded scrollback history length in lines.
pub const DEFAULT_SCROLLBACK_LINES: usize = 4_000;

/// Lock-free callback invoked at most once per published VT frame (<= 120Hz) or exit event.
pub type VtNotifyCallback = Arc<dyn Fn() + Send + Sync>;

/// Configuration for spawning a single-actor VT parser thread.
#[derive(Debug, Clone, Copy)]
pub struct VtActorConfig {
    pub cols: u16,
    pub rows: u16,
    pub scrollback_lines: usize,
    pub channel_capacity: usize,
}

impl Default for VtActorConfig {
    fn default() -> Self {
        Self {
            cols: 80,
            rows: 24,
            scrollback_lines: DEFAULT_SCROLLBACK_LINES,
            channel_capacity: DEFAULT_VT_CHANNEL_CAPACITY,
        }
    }
}

/// Handle to a single-actor `alacritty_terminal` background parser thread.
///
/// Raw PTY bytes are pushed into a bounded byte queue to provide natural backpressure under
/// high-volume stdout floods, while UI control/query operations enqueue immediately without
/// head-of-line starvation. UI readers call [`VtActorHandle::snapshot`] to clone the latest
/// immutable `Arc<TerminalRenderSnapshot>` without contending with VT parsing.
pub struct VtActorHandle {
    queue: Arc<VtSharedQueue>,
    recycle_rx: Mutex<mpsc::Receiver<Vec<u8>>>,
    latest_snapshot: Arc<RwLock<Arc<TerminalRenderSnapshot>>>,
    notifier: Arc<RwLock<Option<VtNotifyCallback>>>,
    last_bell_at_ms: Arc<AtomicI64>,
    alive: Arc<AtomicBool>,
    shutdown_requested: Arc<AtomicBool>,
    join_handle: Mutex<Option<JoinHandle<()>>>,
}

const QUERY_RECV_TIMEOUT: Duration = Duration::from_millis(500);
const FLUSH_TIMEOUT: Duration = Duration::from_secs(2);

impl VtActorHandle {
    /// Spawns a dedicated background VT parser thread.
    pub fn spawn(config: VtActorConfig) -> Self {
        Self::spawn_with_notifier(config, None)
    }

    /// Spawns a dedicated background VT parser thread with an optional 120Hz frame notifier.
    pub fn spawn_with_notifier(config: VtActorConfig, on_dirty: Option<VtNotifyCallback>) -> Self {
        Self::spawn_with_bell_slot(config, on_dirty, Arc::new(AtomicI64::new(0)))
    }

    /// Spawns a dedicated background VT parser thread sharing an external bell timestamp slot.
    pub(crate) fn spawn_with_bell_slot(
        config: VtActorConfig,
        on_dirty: Option<VtNotifyCallback>,
        last_bell_at_ms: Arc<AtomicI64>,
    ) -> Self {
        let cols = config.cols.max(1);
        let rows = config.rows.max(1);
        let scrollback_lines = config.scrollback_lines.clamp(100, 100_000);
        let capacity = config.channel_capacity.max(1);

        let queue = Arc::new(VtSharedQueue::new(capacity));
        let (recycle_tx, recycle_rx) = mpsc::sync_channel::<Vec<u8>>(8);
        let initial_snapshot = Arc::new(TerminalRenderSnapshot::empty(cols, rows));
        let latest_snapshot = Arc::new(RwLock::new(Arc::clone(&initial_snapshot)));
        let notifier = Arc::new(RwLock::new(on_dirty));
        let alive = Arc::new(AtomicBool::new(true));
        let shutdown_requested = Arc::new(AtomicBool::new(false));

        let queue_for_loop = Arc::clone(&queue);
        let snapshot_slot = Arc::clone(&latest_snapshot);
        let notifier_slot = Arc::clone(&notifier);
        let bell_slot = Arc::clone(&last_bell_at_ms);
        let alive_flag = Arc::clone(&alive);
        let shutdown_flag = Arc::clone(&shutdown_requested);

        let join_handle = thread::Builder::new()
            .name("aexus-vt-actor".to_owned())
            .spawn(move || {
                run_vt_actor_loop(
                    queue_for_loop,
                    recycle_tx,
                    snapshot_slot,
                    notifier_slot,
                    bell_slot,
                    shutdown_flag,
                    cols,
                    rows,
                    scrollback_lines,
                    initial_snapshot,
                );
                alive_flag.store(false, Ordering::SeqCst);
            })
            .expect("failed to spawn aexus-vt-actor thread");

        Self {
            queue,
            recycle_rx: Mutex::new(recycle_rx),
            latest_snapshot,
            notifier,
            last_bell_at_ms,
            alive,
            shutdown_requested,
            join_handle: Mutex::new(Some(join_handle)),
        }
    }

    /// Obtains a recycled PTY read buffer from the VT actor pool (or allocates one if empty).
    pub(crate) fn take_read_buf(&self, min_cap: usize) -> Vec<u8> {
        if let Ok(rx) = self.recycle_rx.lock()
            && let Ok(mut buf) = rx.try_recv()
        {
            buf.clear();
            return buf;
        }
        Vec::with_capacity(min_cap)
    }

    /// Installs or replaces the frame dirty callback invoked when a new snapshot is published.
    pub fn set_notifier(&self, on_dirty: Option<VtNotifyCallback>) {
        if let Ok(mut guard) = self.notifier.write() {
            *guard = on_dirty;
        }
    }

    /// Invokes the registered dirty callback (used when PTY child process exits).
    pub fn notify_dirty(&self) {
        if let Ok(guard) = self.notifier.read()
            && let Some(ref cb) = *guard
        {
            cb();
        }
    }

    /// Returns the Unix epoch millisecond timestamp of the most recent terminal BEL (`0x07`),
    /// ignoring BEL bytes used as OSC string terminators.
    pub fn last_bell_at_ms(&self) -> Option<i64> {
        let ts = self.last_bell_at_ms.load(Ordering::Relaxed);
        (ts > 0).then_some(ts)
    }

    fn enqueue_urgent(&self, cmd: VtCommand) -> bool {
        if self.shutdown_requested.load(Ordering::Relaxed) || !self.is_alive() {
            return false;
        }
        self.queue.push_urgent(cmd)
    }

    /// Feeds raw PTY output bytes into the bounded actor queue.
    /// Blocks if the byte queue is full (backpressure-safe under `yes` / `cat` floods),
    /// returning `false` immediately once shutdown is requested.
    pub fn feed_bytes(&self, bytes: Vec<u8>) -> bool {
        if self.shutdown_requested.load(Ordering::Relaxed) {
            return false;
        }
        if bytes.is_empty() {
            return self.is_alive();
        }
        self.queue.push_bytes(bytes)
    }

    /// Resizes the VT grid dimensions without blocking on a full stdout byte queue.
    pub fn resize(&self, cols: u16, rows: u16) -> bool {
        self.enqueue_urgent(VtCommand::Resize {
            cols: cols.max(1),
            rows: rows.max(1),
        })
    }

    /// Scrolls the visible viewport by `delta_lines` (positive = up into scrollback history,
    /// negative = down toward live bottom) and publishes an updated render snapshot.
    pub fn scroll_display(&self, delta_lines: i32) {
        let _ = self.enqueue_urgent(VtCommand::ScrollDisplay(delta_lines));
    }

    /// Scrolls the visible viewport to the very top of scrollback history (`Shift+Home`)
    /// and publishes an updated render snapshot.
    pub fn scroll_to_top(&self) {
        let _ = self.enqueue_urgent(VtCommand::ScrollToTop);
    }

    /// Scrolls the visible viewport back to the live bottom (`display_offset == 0`)
    /// and publishes an updated render snapshot.
    pub fn scroll_to_bottom(&self) {
        let _ = self.enqueue_urgent(VtCommand::ScrollToBottom);
    }

    /// Extracts selected text between inclusive grid line coordinates `(start_line, start_col)`
    /// and `(end_line, end_col)` across scrollback history (`-history_size..0`) and screen (`0..rows`).
    pub fn extract_grid_text_range(
        &self,
        start_line: i32,
        start_col: usize,
        end_line: i32,
        end_col: usize,
    ) -> String {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        if self.enqueue_urgent(VtCommand::ExtractGridRange {
            start_line,
            start_col,
            end_line,
            end_col,
            reply: reply_tx,
        }) && let Ok(text) = reply_rx.recv_timeout(QUERY_RECV_TIMEOUT)
        {
            return text;
        }

        // Fallback if actor shut down or saturated: map grid lines to latest snapshot viewport rows.
        let snap = self.snapshot();
        let offset = snap.display_offset as i32;
        let max_row = (snap.rows as i32).saturating_sub(1).max(0);
        let r0 = (start_line + offset).clamp(0, max_row) as usize;
        let r1 = (end_line + offset).clamp(0, max_row) as usize;
        snap.extract_text_range(r0, start_col, r1, end_col)
    }

    /// Clears scrollback history and screen lines above the active prompt row (`Cmd+K`)
    /// without injecting control characters into the child PTY stdin.
    pub fn clear(&self) {
        let _ = self.enqueue_urgent(VtCommand::Clear);
    }

    /// Returns the latest immutable render snapshot without locking VT parsing.
    pub fn snapshot(&self) -> Arc<TerminalRenderSnapshot> {
        self.latest_snapshot
            .read()
            .map(|guard| Arc::clone(&guard))
            .unwrap_or_else(|poisoned| Arc::clone(&poisoned.into_inner()))
    }

    /// Returns the last non-empty trimmed line for 1-line live activity previews.
    /// Uses the lock-free snapshot fast path and falls back to scrollback if the visible screen is blank.
    pub fn last_non_empty_line(&self) -> Option<String> {
        let snap = self.snapshot();
        if let Some(line) = snap.last_non_empty_line() {
            return Some(line);
        }
        if snap.history_size == 0 {
            return None;
        }
        self.read_recent_lines(1).into_iter().find_map(|line| {
            let trimmed = line.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        })
    }

    /// Waits for all previously queued bytes/commands to be processed and returns
    /// the resulting up-to-date snapshot.
    pub fn flush_snapshot(&self) -> Arc<TerminalRenderSnapshot> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        if self.enqueue_urgent(VtCommand::SyncSnapshot { reply: reply_tx })
            && let Ok(snap) = reply_rx.recv_timeout(FLUSH_TIMEOUT)
        {
            return snap;
        }
        self.snapshot()
    }

    /// Reads the last `max_lines` lines from scrollback + visible screen.
    /// Used by `aexus-code terminal read <id> --lines N`.
    pub fn read_recent_lines(&self, max_lines: usize) -> Vec<String> {
        if max_lines == 0 {
            return Vec::new();
        }
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        if self.enqueue_urgent(VtCommand::ReadRecentLines {
            max_lines,
            reply: reply_tx,
        }) && let Ok(lines) = reply_rx.recv_timeout(QUERY_RECV_TIMEOUT)
        {
            return lines;
        }

        // Fallback if actor has already shut down or is saturated: extract from latest snapshot.
        let snap = self.snapshot();
        let mut lines: Vec<String> = snap.rows_data.iter().map(|r| r.text.clone()).collect();
        while lines.last().is_some_and(|l| l.is_empty()) {
            lines.pop();
        }
        if lines.len() > max_lines {
            lines.split_off(lines.len() - max_lines)
        } else {
            lines
        }
    }

    /// Case-insensitive substring search across scrollback history (`-history_size..0`)
    /// and visible screen lines (`0..rows`), returning match coordinates together with
    /// the evaluated snapshot generation and timeout indicator (`F1`).
    pub fn search_text_detailed(&self, query: &str) -> TerminalSearchOutcome {
        if query.is_empty() {
            return TerminalSearchOutcome {
                matches: Vec::new(),
                snapshot_generation: self.snapshot().generation,
                timed_out: false,
            };
        }
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        if self.enqueue_urgent(VtCommand::SearchText {
            query: query.to_owned(),
            reply: reply_tx,
        }) {
            match reply_rx.recv_timeout(QUERY_RECV_TIMEOUT) {
                Ok((matches, generation)) => {
                    return TerminalSearchOutcome {
                        matches,
                        snapshot_generation: generation,
                        timed_out: false,
                    };
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let snap = self.snapshot();
                    return TerminalSearchOutcome {
                        matches: snap.search_text(query),
                        snapshot_generation: snap.generation,
                        timed_out: true,
                    };
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let snap = self.snapshot();
                    return TerminalSearchOutcome {
                        matches: snap.search_text(query),
                        snapshot_generation: snap.generation,
                        timed_out: false,
                    };
                }
            }
        }

        let snap = self.snapshot();
        TerminalSearchOutcome {
            matches: snap.search_text(query),
            snapshot_generation: snap.generation,
            timed_out: false,
        }
    }

    /// Case-insensitive substring search across scrollback history (`-history_size..0`)
    /// and visible screen lines (`0..rows`), returning `None` if the VT actor timed out (`F1`).
    pub fn try_search_text(&self, query: &str) -> Option<TerminalSearchOutcome> {
        let out = self.search_text_detailed(query);
        (!out.timed_out).then_some(out)
    }

    /// Case-insensitive substring search across scrollback history (`-history_size..0`)
    /// and visible screen lines (`0..rows`), ordered top-to-bottom.
    pub fn search_text(&self, query: &str) -> Vec<TerminalSearchMatch> {
        self.search_text_detailed(query).matches
    }

    /// Returns true if the background VT actor thread is still running.
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    /// Gracefully shuts down the background VT actor thread without blocking on a full byte queue.
    pub fn shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::SeqCst);
        self.queue.close();
        if let Ok(mut guard) = self.join_handle.lock()
            && let Some(handle) = guard.take()
        {
            let _ = handle.join();
        }
    }
}

impl Drop for VtActorHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}
