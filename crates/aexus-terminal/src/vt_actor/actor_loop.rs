use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use alacritty_terminal::Term;
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line, Point as TermPoint};
use alacritty_terminal::term::{Config as TermConfig, TermMode};
use alacritty_terminal::vte::ansi::Processor as AnsiProcessor;

use super::VtNotifyCallback;
use super::search::{extract_recent_lines, extract_term_grid_range, search_term_grid_text};
use super::snapshot::{TerminalRenderSnapshot, TerminalSearchMatch, build_snapshot};

/// 120Hz frame budget (8ms) for throttling snapshot rebuilds & UI wakeups under stdout floods.
pub const VT_FRAME_BUDGET_MS: u64 = 8;

/// Maximum bytes coalesced in one immediate drain pass before checking the frame budget.
const MAX_COALESCE_BYTES: usize = 256 * 1024;

/// Hard upper cap of bytes digested within a single 8ms frame window before publishing a frame.
const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// Maximum commands coalesced in one immediate drain pass.
const MAX_COALESCE_COMMANDS: usize = 128;

pub(super) enum VtCommand {
    Bytes(Vec<u8>),
    Resize {
        cols: u16,
        rows: u16,
    },
    ScrollDisplay(i32),
    ScrollToTop,
    ScrollToBottom,
    Clear,
    ExtractGridRange {
        start_line: i32,
        start_col: usize,
        end_line: i32,
        end_col: usize,
        reply: mpsc::SyncSender<String>,
    },
    ReadRecentLines {
        max_lines: usize,
        reply: mpsc::SyncSender<Vec<String>>,
    },
    SearchText {
        query: String,
        reply: mpsc::SyncSender<(Vec<TerminalSearchMatch>, u64)>,
    },
    SyncSnapshot {
        reply: mpsc::SyncSender<Arc<TerminalRenderSnapshot>>,
    },
    Shutdown,
}

pub(super) enum TryPopError {
    Empty,
    Closed,
}

pub(super) enum PopTimeoutError {
    Timeout,
    Closed,
}

struct VtQueueInner {
    queue: VecDeque<VtCommand>,
    byte_chunks: usize,
    urgent_pending: usize,
    closed: bool,
}

/// Ordered VT command queue that enforces bounded backpressure strictly on `Bytes` producers
/// while allowing UI control/query commands (`Resize`, `Scroll*`, `SearchText`, `SyncSnapshot`,
/// `Shutdown`) to enqueue in `< 1µs` without head-of-line starvation under stdout floods.
pub(super) struct VtSharedQueue {
    inner: Mutex<VtQueueInner>,
    data_cv: Condvar,
    space_cv: Condvar,
    capacity: usize,
}

impl VtSharedQueue {
    pub(super) fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self {
            inner: Mutex::new(VtQueueInner {
                queue: VecDeque::with_capacity(cap.min(512)),
                byte_chunks: 0,
                urgent_pending: 0,
                closed: false,
            }),
            data_cv: Condvar::new(),
            space_cv: Condvar::new(),
            capacity: cap,
        }
    }

    pub(super) fn push_bytes(&self, bytes: Vec<u8>) -> bool {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        while !guard.closed && (guard.byte_chunks >= self.capacity || guard.urgent_pending > 0) {
            guard = match self.space_cv.wait(guard) {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
        }
        if guard.closed {
            return false;
        }
        guard.byte_chunks += 1;
        guard.queue.push_back(VtCommand::Bytes(bytes));
        self.data_cv.notify_one();
        true
    }

    pub(super) fn push_urgent(&self, cmd: VtCommand) -> bool {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if guard.closed {
            return false;
        }
        guard.urgent_pending += 1;
        guard.queue.push_back(cmd);
        self.data_cv.notify_one();
        true
    }

    pub(super) fn close(&self) {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if !guard.closed {
            guard.closed = true;
            guard.queue.push_back(VtCommand::Shutdown);
        }
        self.data_cv.notify_all();
        self.space_cv.notify_all();
    }

    pub(super) fn has_urgent_pending(&self) -> bool {
        let guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.urgent_pending > 0
    }

    pub(super) fn pop_blocking(&self) -> Option<VtCommand> {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        while guard.queue.is_empty() && !guard.closed {
            guard = match self.data_cv.wait(guard) {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
        }
        let cmd = guard.queue.pop_front()?;
        self.account_pop(&mut guard, &cmd);
        Some(cmd)
    }

    pub(super) fn try_pop(&self) -> Result<VtCommand, TryPopError> {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(cmd) = guard.queue.pop_front() {
            self.account_pop(&mut guard, &cmd);
            Ok(cmd)
        } else if guard.closed {
            Err(TryPopError::Closed)
        } else {
            Err(TryPopError::Empty)
        }
    }

    pub(super) fn pop_timeout(&self, timeout: Duration) -> Result<VtCommand, PopTimeoutError> {
        let deadline = Instant::now() + timeout;
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        loop {
            if let Some(cmd) = guard.queue.pop_front() {
                self.account_pop(&mut guard, &cmd);
                return Ok(cmd);
            }
            if guard.closed {
                return Err(PopTimeoutError::Closed);
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(PopTimeoutError::Timeout);
            }
            let (next_guard, wait_res) = match self.data_cv.wait_timeout(guard, deadline - now) {
                Ok(pair) => pair,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard = next_guard;
            if wait_res.timed_out() && guard.queue.is_empty() {
                return Err(PopTimeoutError::Timeout);
            }
        }
    }

    fn account_pop(&self, guard: &mut VtQueueInner, cmd: &VtCommand) {
        match cmd {
            VtCommand::Bytes(_) => {
                guard.byte_chunks = guard.byte_chunks.saturating_sub(1);
                if guard.urgent_pending == 0 {
                    self.space_cv.notify_one();
                }
            }
            VtCommand::Shutdown => {}
            _ => {
                guard.urgent_pending = guard.urgent_pending.saturating_sub(1);
                if guard.urgent_pending == 0 && guard.byte_chunks < self.capacity {
                    self.space_cv.notify_all();
                }
            }
        }
    }
}

#[derive(Clone)]
struct VtEventListener {
    title: Arc<Mutex<Option<String>>>,
    last_bell_at_ms: Arc<AtomicI64>,
}

impl VtEventListener {
    fn new(last_bell_at_ms: Arc<AtomicI64>) -> Self {
        Self {
            title: Arc::new(Mutex::new(None)),
            last_bell_at_ms,
        }
    }
}

impl EventListener for VtEventListener {
    fn send_event(&self, event: Event) {
        match event {
            Event::Title(new_title) => {
                if let Ok(mut guard) = self.title.lock() {
                    *guard = Some(new_title);
                }
            }
            Event::ResetTitle => {
                if let Ok(mut guard) = self.title.lock() {
                    *guard = None;
                }
            }
            Event::Bell => {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                self.last_bell_at_ms.store(now, Ordering::Relaxed);
            }
            _ => {}
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct TermDims {
    cols: usize,
    lines: usize,
}

impl Dimensions for TermDims {
    fn total_lines(&self) -> usize {
        self.lines
    }

    fn screen_lines(&self) -> usize {
        self.lines
    }

    fn columns(&self) -> usize {
        self.cols
    }
}

fn clear_preserving_prompt_line<T: EventListener>(term: &mut Term<T>) {
    // Use an isolated ANSI processor so an in-flight UTF-8 multi-byte character or unterminated
    // OSC sequence on the live PTY byte stream never swallows the clear sequence.
    let mut clear_proc: AnsiProcessor = AnsiProcessor::new();

    if term.mode().contains(TermMode::ALT_SCREEN) {
        clear_proc.advance(term, b"\x1b[3J");
        return;
    }

    let cols = term.grid().columns();
    let cur_point = term.grid().cursor.point;
    let saved_cells: Vec<_> = if cur_point.line.0 >= 0
        && (cur_point.line.0 as usize) < term.grid().screen_lines()
    {
        let row = &term.grid()[cur_point.line];
        (0..cols).map(|c| row[Column(c)].clone()).collect()
    } else {
        Vec::new()
    };
    let saved_col = cur_point.column.0.min(cols.saturating_sub(1));

    // Erase visible display (2J), erase scrollback history (3J), home cursor (H).
    clear_proc.advance(term, b"\x1b[2J\x1b[3J\x1b[H");
    term.scroll_display(Scroll::Bottom);

    if !saved_cells.is_empty() && term.grid().screen_lines() > 0 {
        let grid = term.grid_mut();
        let copy_cols = saved_cells.len().min(grid.columns());
        for (c, cell) in saved_cells.into_iter().take(copy_cols).enumerate() {
            grid[Line(0)][Column(c)] = cell;
        }
        grid.cursor.point = TermPoint::new(
            Line(0),
            Column(saved_col.min(grid.columns().saturating_sub(1))),
        );
    }
}

#[derive(Default)]
struct BatchState {
    dirty: bool,
    urgent_flush: bool,
    should_shutdown: bool,
    bytes_processed: usize,
    pending_extracts: Vec<(i32, usize, i32, usize, mpsc::SyncSender<String>)>,
    pending_reads: Vec<(usize, mpsc::SyncSender<Vec<String>>)>,
    pending_searches: Vec<(String, mpsc::SyncSender<(Vec<TerminalSearchMatch>, u64)>)>,
    pending_syncs: Vec<mpsc::SyncSender<Arc<TerminalRenderSnapshot>>>,
}

impl BatchState {
    fn handle_cmd(
        &mut self,
        cmd: VtCommand,
        term: &mut Term<VtEventListener>,
        processor: &mut AnsiProcessor,
        recycle_tx: &mpsc::SyncSender<Vec<u8>>,
    ) {
        match cmd {
            VtCommand::Bytes(mut bytes) => {
                self.bytes_processed += bytes.len();
                processor.advance(term, &bytes);
                self.dirty = true;
                if (1024..=65536).contains(&bytes.capacity()) {
                    bytes.clear();
                    let _ = recycle_tx.try_send(bytes);
                }
            }
            VtCommand::Resize { cols, rows } => {
                let new_dims = TermDims {
                    cols: cols.max(1) as usize,
                    lines: rows.max(1) as usize,
                };
                term.resize(new_dims);
                self.dirty = true;
                self.urgent_flush = true;
            }
            VtCommand::ScrollDisplay(delta) => {
                term.scroll_display(Scroll::Delta(delta));
                self.dirty = true;
                self.urgent_flush = true;
            }
            VtCommand::ScrollToTop => {
                term.scroll_display(Scroll::Top);
                self.dirty = true;
                self.urgent_flush = true;
            }
            VtCommand::ScrollToBottom => {
                term.scroll_display(Scroll::Bottom);
                self.dirty = true;
                self.urgent_flush = true;
            }
            VtCommand::Clear => {
                clear_preserving_prompt_line(term);
                self.dirty = true;
                self.urgent_flush = true;
            }
            VtCommand::ExtractGridRange {
                start_line,
                start_col,
                end_line,
                end_col,
                reply,
            } => {
                self.pending_extracts
                    .push((start_line, start_col, end_line, end_col, reply));
                self.urgent_flush = true;
            }
            VtCommand::ReadRecentLines { max_lines, reply } => {
                self.pending_reads.push((max_lines, reply));
                self.urgent_flush = true;
            }
            VtCommand::SearchText { query, reply } => {
                self.pending_searches.push((query, reply));
                self.urgent_flush = true;
            }
            VtCommand::SyncSnapshot { reply } => {
                self.pending_syncs.push(reply);
                self.urgent_flush = true;
            }
            VtCommand::Shutdown => {
                self.should_shutdown = true;
                self.urgent_flush = true;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn run_vt_actor_loop(
    queue: Arc<VtSharedQueue>,
    recycle_tx: mpsc::SyncSender<Vec<u8>>,
    snapshot_slot: Arc<RwLock<Arc<TerminalRenderSnapshot>>>,
    notifier_slot: Arc<RwLock<Option<VtNotifyCallback>>>,
    last_bell_at_ms: Arc<AtomicI64>,
    shutdown_requested: Arc<AtomicBool>,
    initial_cols: u16,
    initial_rows: u16,
    scrollback_lines: usize,
    mut prev_snapshot: Arc<TerminalRenderSnapshot>,
) {
    let listener = VtEventListener::new(last_bell_at_ms);
    let term_config = TermConfig {
        scrolling_history: scrollback_lines,
        kitty_keyboard: true,
        ..Default::default()
    };
    let dims = TermDims {
        cols: initial_cols as usize,
        lines: initial_rows as usize,
    };
    let mut term: Term<VtEventListener> = Term::new(term_config, &dims, listener.clone());
    let mut processor: AnsiProcessor = AnsiProcessor::new();
    let mut generation: u64 = 0;
    let frame_budget = Duration::from_millis(VT_FRAME_BUDGET_MS);
    let mut last_publish_at: Option<Instant> = None;
    let mut consecutive_fast_publishes: u32 = 0;

    while let Some(first_cmd) = queue.pop_blocking() {
        if shutdown_requested.load(Ordering::Relaxed) {
            break;
        }
        let mut batch = BatchState::default();
        batch.handle_cmd(first_cmd, &mut term, &mut processor, &recycle_tx);
        let mut commands_processed: usize = 1;

        // Pass 1: Non-blocking drain of already queued commands.
        while !batch.should_shutdown
            && !shutdown_requested.load(Ordering::Relaxed)
            && batch.bytes_processed < MAX_COALESCE_BYTES
            && commands_processed < MAX_COALESCE_COMMANDS
        {
            match queue.try_pop() {
                Ok(cmd) => {
                    batch.handle_cmd(cmd, &mut term, &mut processor, &recycle_tx);
                    commands_processed += 1;
                }
                Err(TryPopError::Empty) => break,
                Err(TryPopError::Closed) => {
                    batch.should_shutdown = true;
                    break;
                }
            }
        }

        // Pass 2: 8ms (120Hz) frame-budget batching ONLY under genuine stdout floods
        // when no urgent UI control/query command is waiting in the queue.
        let arrived_fast = last_publish_at.is_some_and(|prev| prev.elapsed() < frame_budget);
        if !arrived_fast {
            consecutive_fast_publishes = 0;
        }
        let is_flood = batch.bytes_processed >= 4096 || consecutive_fast_publishes >= 3;
        if batch.dirty
            && !batch.urgent_flush
            && !batch.should_shutdown
            && !shutdown_requested.load(Ordering::Relaxed)
            && !queue.has_urgent_pending()
            && arrived_fast
            && is_flood
            && let Some(prev_pub) = last_publish_at
        {
            while batch.bytes_processed < MAX_FRAME_BYTES
                && !batch.urgent_flush
                && !batch.should_shutdown
                && !shutdown_requested.load(Ordering::Relaxed)
                && !queue.has_urgent_pending()
            {
                let elapsed = prev_pub.elapsed();
                if elapsed >= frame_budget {
                    break;
                }
                let remaining = frame_budget - elapsed;
                match queue.pop_timeout(remaining) {
                    Ok(cmd) => batch.handle_cmd(cmd, &mut term, &mut processor, &recycle_tx),
                    Err(PopTimeoutError::Timeout) => break,
                    Err(PopTimeoutError::Closed) => {
                        batch.should_shutdown = true;
                        break;
                    }
                }
            }
        }

        if batch.dirty {
            generation = generation.saturating_add(1);
            let title = listener.title.lock().ok().and_then(|g| g.clone());
            let next_snapshot = Arc::new(build_snapshot(
                &mut term,
                generation,
                title,
                Some(prev_snapshot.as_ref()),
            ));
            if let Ok(mut guard) = snapshot_slot.write() {
                *guard = Arc::clone(&next_snapshot);
            }
            prev_snapshot = next_snapshot;
            if arrived_fast {
                consecutive_fast_publishes = consecutive_fast_publishes.saturating_add(1);
            } else {
                consecutive_fast_publishes = 0;
            }
            last_publish_at = Some(Instant::now());

            if let Ok(guard) = notifier_slot.read()
                && let Some(ref cb) = *guard
            {
                cb();
            }
        }

        for (start_line, start_col, end_line, end_col, reply) in batch.pending_extracts {
            let text = extract_term_grid_range(&term, start_line, start_col, end_line, end_col);
            let _ = reply.send(text);
        }

        for (max_lines, reply) in batch.pending_reads {
            let lines = extract_recent_lines(&term, max_lines);
            let _ = reply.send(lines);
        }

        for (query, reply) in batch.pending_searches {
            let matches = search_term_grid_text(&term, &query);
            let _ = reply.send((matches, generation));
        }

        for reply in batch.pending_syncs {
            let _ = reply.send(Arc::clone(&prev_snapshot));
        }

        if batch.should_shutdown || shutdown_requested.load(Ordering::Relaxed) {
            break;
        }
    }
}
