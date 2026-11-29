use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock, mpsc};
use std::thread::{self, JoinHandle};

use alacritty_terminal::Term;
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::{Config as TermConfig, TermMode};
use alacritty_terminal::vte::ansi::{Color, CursorShape, NamedColor, Processor as AnsiProcessor};
use serde::{Deserialize, Serialize};

/// Default bounded channel capacity (number of byte chunks in flight) for backpressure.
pub const DEFAULT_VT_CHANNEL_CAPACITY: usize = 256;

/// Default bounded scrollback history length in lines.
pub const DEFAULT_SCROLLBACK_LINES: usize = 10_000;

/// Maximum bytes coalesced in one actor batch before publishing a new render snapshot.
const MAX_COALESCE_BYTES: usize = 64 * 1024;

/// Maximum commands coalesced in one actor batch before publishing a new render snapshot.
const MAX_COALESCE_COMMANDS: usize = 64;

/// ANSI / truecolor representation decoupled from any UI toolkit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TerminalColor {
    DefaultFg,
    DefaultBg,
    Indexed(u8),
    Rgb { r: u8, g: u8, b: u8 },
}

impl TerminalColor {
    /// Resolves this terminal color into an `[r, g, b]` triple using standard xterm-256 colors.
    pub fn to_rgb(self, default_fg: [u8; 3], default_bg: [u8; 3]) -> [u8; 3] {
        match self {
            Self::DefaultFg => default_fg,
            Self::DefaultBg => default_bg,
            Self::Rgb { r, g, b } => [r, g, b],
            Self::Indexed(idx) => xterm_256_rgb(idx),
        }
    }
}

/// Immutable per-cell styling and character data for UI rendering.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalCellSnapshot {
    pub ch: char,
    pub fg: TerminalColor,
    pub bg: TerminalColor,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strikethrough: bool,
    pub inverse: bool,
    pub dim: bool,
    pub wide: bool,
    pub wide_spacer: bool,
}

impl Default for TerminalCellSnapshot {
    fn default() -> Self {
        Self {
            ch: ' ',
            fg: TerminalColor::DefaultFg,
            bg: TerminalColor::DefaultBg,
            bold: false,
            italic: false,
            underline: false,
            strikethrough: false,
            inverse: false,
            dim: false,
            wide: false,
            wide_spacer: false,
        }
    }
}

/// Immutable snapshot of a single visible terminal row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalRowSnapshot {
    pub row: usize,
    pub text: String,
    pub cells: Vec<TerminalCellSnapshot>,
}

/// Generation-stamped immutable terminal render snapshot published by the VT actor.
/// UI consumers clone the `Arc<TerminalRenderSnapshot>` without ever locking VT parsing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalRenderSnapshot {
    pub generation: u64,
    pub cols: u16,
    pub rows: u16,
    pub cursor_col: usize,
    pub cursor_row: usize,
    pub cursor_visible: bool,
    pub dirty_rows: Vec<bool>,
    pub rows_data: Vec<TerminalRowSnapshot>,
    pub title: Option<String>,
    pub scrollback_len: usize,
    #[serde(default)]
    pub display_offset: usize,
    #[serde(default)]
    pub history_size: usize,
}

impl TerminalRenderSnapshot {
    /// Creates an initial blank snapshot for the given grid size.
    pub fn empty(cols: u16, rows: u16) -> Self {
        let cols_usize = cols.max(1) as usize;
        let rows_usize = rows.max(1) as usize;
        let rows_data = (0..rows_usize)
            .map(|row| TerminalRowSnapshot {
                row,
                text: String::new(),
                cells: vec![TerminalCellSnapshot::default(); cols_usize],
            })
            .collect();
        Self {
            generation: 0,
            cols: cols.max(1),
            rows: rows.max(1),
            cursor_col: 0,
            cursor_row: 0,
            cursor_visible: true,
            dirty_rows: vec![true; rows_usize],
            rows_data,
            title: None,
            scrollback_len: 0,
            display_offset: 0,
            history_size: 0,
        }
    }

    /// Concatenates all visible rows into a single newline-delimited string (trimmed per row).
    pub fn visible_text(&self) -> String {
        self.rows_data
            .iter()
            .map(|r| r.text.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Extracts selected text between inclusive cell coordinates `(start_row, start_col)`
    /// and `(end_row, end_col)`, normalizing reversed selections and trimming trailing spaces per row.
    pub fn extract_text_range(
        &self,
        start_row: usize,
        start_col: usize,
        end_row: usize,
        end_col: usize,
    ) -> String {
        if self.rows_data.is_empty() {
            return String::new();
        }

        let ((r0, c0), (r1, c1)) = if (start_row, start_col) <= (end_row, end_col) {
            ((start_row, start_col), (end_row, end_col))
        } else {
            ((end_row, end_col), (start_row, start_col))
        };

        if r0 >= self.rows_data.len() {
            return String::new();
        }
        let r1 = r1.min(self.rows_data.len() - 1);

        let mut lines = Vec::with_capacity(r1 - r0 + 1);
        for row_idx in r0..=r1 {
            let cells = &self.rows_data[row_idx].cells;
            if cells.is_empty() {
                lines.push(String::new());
                continue;
            }
            let col_start = if row_idx == r0 { c0 } else { 0 };
            let col_end = if row_idx == r1 {
                c1.min(cells.len() - 1)
            } else {
                cells.len() - 1
            };

            let mut line = String::new();
            if col_start < cells.len() && col_start <= col_end {
                for cell in &cells[col_start..=col_end] {
                    if !cell.wide_spacer {
                        line.push(cell.ch);
                    }
                }
            }
            let trimmed_len = line.trim_end().len();
            line.truncate(trimmed_len);
            lines.push(line);
        }

        lines.join("\n")
    }
}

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

enum VtCommand {
    Bytes(Vec<u8>),
    Resize {
        cols: u16,
        rows: u16,
    },
    ScrollDisplay(i32),
    ScrollToBottom,
    ReadRecentLines {
        max_lines: usize,
        reply: mpsc::SyncSender<Vec<String>>,
    },
    SyncSnapshot {
        reply: mpsc::SyncSender<Arc<TerminalRenderSnapshot>>,
    },
    Shutdown,
}

#[derive(Clone, Default)]
struct TitleEventListener {
    title: Arc<Mutex<Option<String>>>,
}

impl EventListener for TitleEventListener {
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

/// Handle to a single-actor `alacritty_terminal` background parser thread.
///
/// Raw PTY bytes are pushed into a bounded channel (`sync_channel`) to provide
/// natural backpressure under high-volume stdout floods. UI readers call
/// [`VtActorHandle::snapshot`] to clone the latest immutable `Arc<TerminalRenderSnapshot>`
/// without contending with VT parsing.
pub struct VtActorHandle {
    tx: mpsc::SyncSender<VtCommand>,
    latest_snapshot: Arc<RwLock<Arc<TerminalRenderSnapshot>>>,
    alive: Arc<AtomicBool>,
    join_handle: Mutex<Option<JoinHandle<()>>>,
}

impl VtActorHandle {
    /// Spawns a dedicated background VT parser thread.
    pub fn spawn(config: VtActorConfig) -> Self {
        let cols = config.cols.max(1);
        let rows = config.rows.max(1);
        let scrollback_lines = config.scrollback_lines.clamp(100, 100_000);
        let capacity = config.channel_capacity.max(1);

        let (tx, rx) = mpsc::sync_channel::<VtCommand>(capacity);
        let initial_snapshot = Arc::new(TerminalRenderSnapshot::empty(cols, rows));
        let latest_snapshot = Arc::new(RwLock::new(Arc::clone(&initial_snapshot)));
        let alive = Arc::new(AtomicBool::new(true));

        let snapshot_slot = Arc::clone(&latest_snapshot);
        let alive_flag = Arc::clone(&alive);

        let join_handle = thread::Builder::new()
            .name("aexus-vt-actor".to_owned())
            .spawn(move || {
                run_vt_actor_loop(
                    rx,
                    snapshot_slot,
                    cols,
                    rows,
                    scrollback_lines,
                    initial_snapshot,
                );
                alive_flag.store(false, Ordering::SeqCst);
            })
            .expect("failed to spawn aexus-vt-actor thread");

        Self {
            tx,
            latest_snapshot,
            alive,
            join_handle: Mutex::new(Some(join_handle)),
        }
    }

    /// Feeds raw PTY output bytes into the bounded actor channel.
    /// Blocks if the channel is full (backpressure-safe under `yes` / `cat` floods).
    pub fn feed_bytes(&self, bytes: Vec<u8>) -> bool {
        if bytes.is_empty() {
            return self.is_alive();
        }
        self.tx.send(VtCommand::Bytes(bytes)).is_ok()
    }

    /// Resizes the VT grid dimensions.
    pub fn resize(&self, cols: u16, rows: u16) -> bool {
        self.tx
            .send(VtCommand::Resize {
                cols: cols.max(1),
                rows: rows.max(1),
            })
            .is_ok()
    }

    /// Scrolls the visible viewport by `delta_lines` (positive = up into scrollback history,
    /// negative = down toward live bottom) and publishes an updated render snapshot.
    pub fn scroll_display(&self, delta_lines: i32) {
        let _ = self.tx.send(VtCommand::ScrollDisplay(delta_lines));
    }

    /// Scrolls the visible viewport back to the live bottom (`display_offset == 0`)
    /// and publishes an updated render snapshot.
    pub fn scroll_to_bottom(&self) {
        let _ = self.tx.send(VtCommand::ScrollToBottom);
    }

    /// Returns the latest immutable render snapshot without locking VT parsing.
    pub fn snapshot(&self) -> Arc<TerminalRenderSnapshot> {
        self.latest_snapshot
            .read()
            .map(|guard| Arc::clone(&guard))
            .unwrap_or_else(|poisoned| Arc::clone(&poisoned.into_inner()))
    }

    /// Waits for all previously queued bytes/commands to be processed and returns
    /// the resulting up-to-date snapshot.
    pub fn flush_snapshot(&self) -> Arc<TerminalRenderSnapshot> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        if self
            .tx
            .send(VtCommand::SyncSnapshot { reply: reply_tx })
            .is_ok()
            && let Ok(snap) = reply_rx.recv()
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
        if self
            .tx
            .send(VtCommand::ReadRecentLines {
                max_lines,
                reply: reply_tx,
            })
            .is_ok()
            && let Ok(lines) = reply_rx.recv()
        {
            return lines;
        }

        // Fallback if actor has already shut down: extract from latest snapshot.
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

    /// Returns true if the background VT actor thread is still running.
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    /// Gracefully shuts down the background VT actor thread.
    pub fn shutdown(&self) {
        let _ = self.tx.send(VtCommand::Shutdown);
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

fn run_vt_actor_loop(
    rx: mpsc::Receiver<VtCommand>,
    snapshot_slot: Arc<RwLock<Arc<TerminalRenderSnapshot>>>,
    initial_cols: u16,
    initial_rows: u16,
    scrollback_lines: usize,
    mut prev_snapshot: Arc<TerminalRenderSnapshot>,
) {
    let listener = TitleEventListener::default();
    let term_config = TermConfig {
        scrolling_history: scrollback_lines,
        ..Default::default()
    };
    let dims = TermDims {
        cols: initial_cols as usize,
        lines: initial_rows as usize,
    };
    let mut term: Term<TitleEventListener> = Term::new(term_config, &dims, listener.clone());
    let mut processor: AnsiProcessor = AnsiProcessor::new();
    let mut generation: u64 = 0;

    while let Ok(first_cmd) = rx.recv() {
        let mut dirty = false;
        let mut should_shutdown = false;
        let mut bytes_processed: usize = 0;
        let mut commands_processed: usize = 0;
        let mut pending_reads: Vec<(usize, mpsc::SyncSender<Vec<String>>)> = Vec::new();
        let mut pending_syncs: Vec<mpsc::SyncSender<Arc<TerminalRenderSnapshot>>> = Vec::new();

        let handle_cmd = |cmd: VtCommand,
                              term: &mut Term<TitleEventListener>,
                              processor: &mut AnsiProcessor,
                              dirty: &mut bool,
                              should_shutdown: &mut bool,
                              bytes_processed: &mut usize,
                              pending_reads: &mut Vec<(usize, mpsc::SyncSender<Vec<String>>)>,
                              pending_syncs: &mut Vec<
            mpsc::SyncSender<Arc<TerminalRenderSnapshot>>,
        >| {
            match cmd {
                VtCommand::Bytes(bytes) => {
                    *bytes_processed += bytes.len();
                    processor.advance(term, &bytes);
                    *dirty = true;
                }
                VtCommand::Resize { cols, rows } => {
                    let new_dims = TermDims {
                        cols: cols.max(1) as usize,
                        lines: rows.max(1) as usize,
                    };
                    term.resize(new_dims);
                    *dirty = true;
                }
                VtCommand::ScrollDisplay(delta) => {
                    term.scroll_display(Scroll::Delta(delta));
                    *dirty = true;
                }
                VtCommand::ScrollToBottom => {
                    term.scroll_display(Scroll::Bottom);
                    *dirty = true;
                }
                VtCommand::ReadRecentLines { max_lines, reply } => {
                    pending_reads.push((max_lines, reply));
                }
                VtCommand::SyncSnapshot { reply } => {
                    pending_syncs.push(reply);
                }
                VtCommand::Shutdown => {
                    *should_shutdown = true;
                }
            }
        };

        handle_cmd(
            first_cmd,
            &mut term,
            &mut processor,
            &mut dirty,
            &mut should_shutdown,
            &mut bytes_processed,
            &mut pending_reads,
            &mut pending_syncs,
        );
        commands_processed += 1;

        // Coalesce burst traffic before rebuilding snapshot to keep CPU & allocations flat under floods.
        while !should_shutdown
            && bytes_processed < MAX_COALESCE_BYTES
            && commands_processed < MAX_COALESCE_COMMANDS
        {
            match rx.try_recv() {
                Ok(cmd) => {
                    handle_cmd(
                        cmd,
                        &mut term,
                        &mut processor,
                        &mut dirty,
                        &mut should_shutdown,
                        &mut bytes_processed,
                        &mut pending_reads,
                        &mut pending_syncs,
                    );
                    commands_processed += 1;
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    should_shutdown = true;
                    break;
                }
            }
        }

        if dirty {
            generation = generation.saturating_add(1);
            let title = listener.title.lock().ok().and_then(|g| g.clone());
            let next_snapshot = Arc::new(build_snapshot(
                &term,
                generation,
                title,
                Some(prev_snapshot.as_ref()),
            ));
            if let Ok(mut guard) = snapshot_slot.write() {
                *guard = Arc::clone(&next_snapshot);
            }
            prev_snapshot = next_snapshot;
        }

        for (max_lines, reply) in pending_reads {
            let lines = extract_recent_lines(&term, max_lines);
            let _ = reply.send(lines);
        }

        for reply in pending_syncs {
            let _ = reply.send(Arc::clone(&prev_snapshot));
        }

        if should_shutdown {
            break;
        }
    }
}

fn build_snapshot<T: EventListener>(
    term: &Term<T>,
    generation: u64,
    title: Option<String>,
    prev: Option<&TerminalRenderSnapshot>,
) -> TerminalRenderSnapshot {
    let grid = term.grid();
    let cols = grid.columns().max(1);
    let rows = grid.screen_lines().max(1);
    let history_size = grid.history_size();
    let scrollback_len = history_size;
    let display_offset_usize = grid.display_offset();
    let display_offset = display_offset_usize as i32;

    let content = term.renderable_content();
    let cursor_col = content.cursor.point.column.0.min(cols.saturating_sub(1));
    let cursor_row_raw = content.cursor.point.line.0 + display_offset;
    let cursor_in_viewport = cursor_row_raw >= 0 && (cursor_row_raw as usize) < rows;
    let cursor_row = cursor_row_raw.clamp(0, rows.saturating_sub(1) as i32) as usize;
    let cursor_visible = display_offset_usize == 0
        && cursor_in_viewport
        && content.cursor.shape != CursorShape::Hidden
        && term.mode().contains(TermMode::SHOW_CURSOR);

    let mut rows_cells: Vec<Vec<TerminalCellSnapshot>> =
        vec![vec![TerminalCellSnapshot::default(); cols]; rows];

    for indexed in content.display_iter {
        let row_idx = indexed.point.line.0 + display_offset;
        if row_idx < 0 || (row_idx as usize) >= rows {
            continue;
        }
        let col_idx = indexed.point.column.0;
        if col_idx >= cols {
            continue;
        }

        let cell = indexed.cell;
        let flags = cell.flags;
        rows_cells[row_idx as usize][col_idx] = TerminalCellSnapshot {
            ch: cell.c,
            fg: map_color(cell.fg, true),
            bg: map_color(cell.bg, false),
            bold: flags.contains(Flags::BOLD),
            italic: flags.contains(Flags::ITALIC),
            underline: flags.intersects(
                Flags::UNDERLINE
                    | Flags::DOUBLE_UNDERLINE
                    | Flags::UNDERCURL
                    | Flags::DOTTED_UNDERLINE
                    | Flags::DASHED_UNDERLINE,
            ),
            strikethrough: flags.contains(Flags::STRIKEOUT),
            inverse: flags.contains(Flags::INVERSE),
            dim: flags.contains(Flags::DIM),
            wide: flags.contains(Flags::WIDE_CHAR),
            wide_spacer: flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER),
        };
    }

    let mut rows_data = Vec::with_capacity(rows);
    let mut dirty_rows = Vec::with_capacity(rows);

    for (row_idx, cells) in rows_cells.into_iter().enumerate() {
        let mut text = String::with_capacity(cols);
        for cell in &cells {
            if !cell.wide_spacer {
                text.push(cell.ch);
            }
        }
        let trimmed_len = text.trim_end().len();
        text.truncate(trimmed_len);

        let is_dirty = match prev {
            Some(prev_snap) if prev_snap.cols as usize == cols && prev_snap.rows as usize == rows => {
                prev_snap
                    .rows_data
                    .get(row_idx)
                    .map(|old_row| old_row.cells != cells)
                    .unwrap_or(true)
            }
            _ => true,
        };

        dirty_rows.push(is_dirty);
        rows_data.push(TerminalRowSnapshot {
            row: row_idx,
            text,
            cells,
        });
    }

    TerminalRenderSnapshot {
        generation,
        cols: cols.min(u16::MAX as usize) as u16,
        rows: rows.min(u16::MAX as usize) as u16,
        cursor_col,
        cursor_row,
        cursor_visible,
        dirty_rows,
        rows_data,
        title,
        scrollback_len,
        display_offset: display_offset_usize,
        history_size,
    }
}

fn extract_recent_lines<T: EventListener>(term: &Term<T>, max_lines: usize) -> Vec<String> {
    if max_lines == 0 {
        return Vec::new();
    }
    let grid = term.grid();
    let history = grid.history_size() as i32;
    let screen_lines = grid.screen_lines() as i32;
    let cols = grid.columns();

    let mut all_lines = Vec::with_capacity((history + screen_lines).max(0) as usize);
    for line_idx in -history..screen_lines {
        let row = &grid[Line(line_idx)];
        let mut line = String::with_capacity(cols);
        for col_idx in 0..cols {
            let cell = &row[Column(col_idx)];
            if !cell
                .flags
                .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
            {
                line.push(cell.c);
            }
        }
        let trimmed_len = line.trim_end().len();
        line.truncate(trimmed_len);
        all_lines.push(line);
    }

    while all_lines.last().is_some_and(|l| l.is_empty()) {
        all_lines.pop();
    }

    if all_lines.len() > max_lines {
        all_lines.split_off(all_lines.len() - max_lines)
    } else {
        all_lines
    }
}

fn map_color(color: Color, is_fg: bool) -> TerminalColor {
    match color {
        Color::Spec(rgb) => TerminalColor::Rgb {
            r: rgb.r,
            g: rgb.g,
            b: rgb.b,
        },
        Color::Indexed(idx) => TerminalColor::Indexed(idx),
        Color::Named(named) => match named {
            NamedColor::Black | NamedColor::DimBlack => TerminalColor::Indexed(0),
            NamedColor::Red | NamedColor::DimRed => TerminalColor::Indexed(1),
            NamedColor::Green | NamedColor::DimGreen => TerminalColor::Indexed(2),
            NamedColor::Yellow | NamedColor::DimYellow => TerminalColor::Indexed(3),
            NamedColor::Blue | NamedColor::DimBlue => TerminalColor::Indexed(4),
            NamedColor::Magenta | NamedColor::DimMagenta => TerminalColor::Indexed(5),
            NamedColor::Cyan | NamedColor::DimCyan => TerminalColor::Indexed(6),
            NamedColor::White | NamedColor::DimWhite => TerminalColor::Indexed(7),
            NamedColor::BrightBlack => TerminalColor::Indexed(8),
            NamedColor::BrightRed => TerminalColor::Indexed(9),
            NamedColor::BrightGreen => TerminalColor::Indexed(10),
            NamedColor::BrightYellow => TerminalColor::Indexed(11),
            NamedColor::BrightBlue => TerminalColor::Indexed(12),
            NamedColor::BrightMagenta => TerminalColor::Indexed(13),
            NamedColor::BrightCyan => TerminalColor::Indexed(14),
            NamedColor::BrightWhite => TerminalColor::Indexed(15),
            NamedColor::Foreground | NamedColor::BrightForeground | NamedColor::DimForeground => {
                TerminalColor::DefaultFg
            }
            NamedColor::Background => TerminalColor::DefaultBg,
            _ => {
                if is_fg {
                    TerminalColor::DefaultFg
                } else {
                    TerminalColor::DefaultBg
                }
            }
        },
    }
}

fn xterm_256_rgb(idx: u8) -> [u8; 3] {
    const ANSI_16: [[u8; 3]; 16] = [
        [0x00, 0x00, 0x00],
        [0xcd, 0x31, 0x31],
        [0x0d, 0xbc, 0x79],
        [0xe5, 0xe5, 0x10],
        [0x24, 0x72, 0xc8],
        [0xbc, 0x3f, 0xbc],
        [0x11, 0xa8, 0xcd],
        [0xe5, 0xe5, 0xe5],
        [0x66, 0x66, 0x66],
        [0xf1, 0x4c, 0x4c],
        [0x23, 0xd1, 0x8b],
        [0xf5, 0xf5, 0x43],
        [0x3b, 0x8e, 0xea],
        [0xd6, 0x70, 0xd6],
        [0x29, 0xb8, 0xdb],
        [0xff, 0xff, 0xff],
    ];

    if idx < 16 {
        return ANSI_16[idx as usize];
    }
    if idx < 232 {
        let v = idx - 16;
        let r = v / 36;
        let g = (v % 36) / 6;
        let b = v % 6;
        let to_level = |c: u8| if c == 0 { 0 } else { 55 + c * 40 };
        return [to_level(r), to_level(g), to_level(b)];
    }
    let gray = 8 + (idx - 232) * 10;
    [gray, gray, gray]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vt_actor_scrollback_display_offset_and_scroll_to_bottom() {
        let vt = VtActorHandle::spawn(VtActorConfig {
            cols: 80,
            rows: 24,
            scrollback_lines: 1000,
            channel_capacity: 64,
        });

        let mut payload = String::new();
        for i in 1..=300 {
            if i > 1 {
                payload.push_str("\r\n");
            }
            payload.push_str(&format!("line-{i:03}"));
        }
        assert!(vt.feed_bytes(payload.into_bytes()));

        let snap_bottom = vt.flush_snapshot();
        assert!(
            snap_bottom.history_size > 0,
            "expected scrollback history_size > 0 after 300 lines, got {}",
            snap_bottom.history_size
        );
        assert_eq!(snap_bottom.scrollback_len, snap_bottom.history_size);
        assert_eq!(snap_bottom.display_offset, 0);
        assert!(snap_bottom.cursor_visible);
        let bottom_text = snap_bottom.visible_text();
        assert!(
            bottom_text.contains("line-300"),
            "expected bottom viewport to contain line-300, got:\n{bottom_text}"
        );
        assert!(
            !bottom_text.contains("line-260"),
            "expected bottom viewport not to contain earlier history line-260"
        );

        // Scroll up 20 lines into scrollback history.
        vt.scroll_display(20);
        let snap_scrolled = vt.flush_snapshot();
        assert!(snap_scrolled.generation > snap_bottom.generation);
        assert_eq!(snap_scrolled.display_offset, 20);
        assert_eq!(snap_scrolled.history_size, snap_bottom.history_size);
        assert!(
            !snap_scrolled.cursor_visible,
            "cursor must be hidden when display_offset > 0"
        );
        let scrolled_text = snap_scrolled.visible_text();
        assert!(
            scrolled_text.contains("line-260"),
            "expected scrolled viewport to show earlier history line-260, got:\n{scrolled_text}"
        );
        assert!(
            !scrolled_text.contains("line-300"),
            "expected scrolled viewport not to show live bottom line-300"
        );

        // Scroll down 5 lines toward live bottom.
        vt.scroll_display(-5);
        let snap_mid = vt.flush_snapshot();
        assert!(snap_mid.generation > snap_scrolled.generation);
        assert_eq!(snap_mid.display_offset, 15);
        assert!(!snap_mid.cursor_visible);

        // Scroll back to live bottom.
        vt.scroll_to_bottom();
        let snap_reset = vt.flush_snapshot();
        assert!(snap_reset.generation > snap_mid.generation);
        assert_eq!(snap_reset.display_offset, 0);
        assert!(snap_reset.cursor_visible);
        let reset_text = snap_reset.visible_text();
        assert!(
            reset_text.contains("line-300"),
            "expected reset viewport to show latest line-300, got:\n{reset_text}"
        );
    }

    #[test]
    fn snapshot_extract_text_range_single_and_multi_line() {
        let vt = VtActorHandle::spawn(VtActorConfig {
            cols: 40,
            rows: 6,
            scrollback_lines: 100,
            channel_capacity: 16,
        });

        vt.feed_bytes(b"Hello world\r\nSecond line here\r\nThird line".to_vec());
        let snap = vt.flush_snapshot();

        // Single-line selections.
        assert_eq!(snap.extract_text_range(0, 0, 0, 4), "Hello");
        assert_eq!(snap.extract_text_range(0, 6, 0, 10), "world");
        assert_eq!(snap.extract_text_range(0, 0, 0, 0), "H");

        // Multi-line selection.
        assert_eq!(
            snap.extract_text_range(0, 6, 2, 4),
            "world\nSecond line here\nThird"
        );

        // Reversed drag direction (bottom-right to top-left).
        assert_eq!(
            snap.extract_text_range(2, 4, 0, 6),
            "world\nSecond line here\nThird"
        );

        // Clamping beyond row/col bounds.
        assert_eq!(snap.extract_text_range(0, 0, 0, 999), "Hello world");
        assert_eq!(snap.extract_text_range(99, 0, 100, 5), "");
    }
}
