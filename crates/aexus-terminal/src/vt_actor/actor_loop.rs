use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, RwLock, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use alacritty_terminal::Term;
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line, Point as TermPoint};
use alacritty_terminal::term::Config as TermConfig;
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
        reply: mpsc::SyncSender<Vec<TerminalSearchMatch>>,
    },
    SyncSnapshot {
        reply: mpsc::SyncSender<Arc<TerminalRenderSnapshot>>,
    },
    Shutdown,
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

fn clear_preserving_prompt_line<T: EventListener>(
    term: &mut Term<T>,
    processor: &mut AnsiProcessor,
) {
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
    processor.advance(term, b"\x1b[2J\x1b[3J\x1b[H");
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
    pending_searches: Vec<(String, mpsc::SyncSender<Vec<TerminalSearchMatch>>)>,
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
                clear_preserving_prompt_line(term, processor);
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
    rx: mpsc::Receiver<VtCommand>,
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

    while let Ok(first_cmd) = rx.recv() {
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
            match rx.try_recv() {
                Ok(cmd) => {
                    batch.handle_cmd(cmd, &mut term, &mut processor, &recycle_tx);
                    commands_processed += 1;
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    batch.should_shutdown = true;
                    break;
                }
            }
        }

        // Pass 2: 8ms (120Hz) frame-budget batching ONLY under genuine stdout floods.
        // Small interactive bursts (keystrokes, cursor moves, 2-packet zsh syntax-highlight
        // escapes) publish with 0ms artificial sleep; continuous floods (>= 4KB chunk or
        // >= 3 consecutive sub-frame publishes) coalesce smoothly at 120Hz.
        let arrived_fast = last_publish_at.is_some_and(|prev| prev.elapsed() < frame_budget);
        if !arrived_fast {
            consecutive_fast_publishes = 0;
        }
        let is_flood = batch.bytes_processed >= 4096 || consecutive_fast_publishes >= 3;
        if batch.dirty
            && !batch.urgent_flush
            && !batch.should_shutdown
            && !shutdown_requested.load(Ordering::Relaxed)
            && arrived_fast
            && is_flood
            && let Some(prev_pub) = last_publish_at
        {
            while batch.bytes_processed < MAX_FRAME_BYTES
                && !batch.urgent_flush
                && !batch.should_shutdown
                && !shutdown_requested.load(Ordering::Relaxed)
            {
                let elapsed = prev_pub.elapsed();
                if elapsed >= frame_budget {
                    break;
                }
                let remaining = frame_budget - elapsed;
                match rx.recv_timeout(remaining) {
                    Ok(cmd) => batch.handle_cmd(cmd, &mut term, &mut processor, &recycle_tx),
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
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
            let _ = reply.send(matches);
        }

        for reply in batch.pending_syncs {
            let _ = reply.send(Arc::clone(&prev_snapshot));
        }

        if batch.should_shutdown || shutdown_requested.load(Ordering::Relaxed) {
            break;
        }
    }
}
