use std::sync::Arc;

use alacritty_terminal::Term;
use alacritty_terminal::event::EventListener;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::{TermDamage, TermMode};
use alacritty_terminal::vte::ansi::{Color, CursorShape, NamedColor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// Terminal cursor shape exported in render snapshots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalCursorShape {
    #[default]
    Block,
    Underline,
    Beam,
    HollowBlock,
}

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

/// Packed bitflags for [`TerminalCellSnapshot::flags`] (8 booleans in 1 byte -> 16B cell).
pub const CELL_FLAG_BOLD: u8 = 1 << 0;
pub const CELL_FLAG_ITALIC: u8 = 1 << 1;
pub const CELL_FLAG_UNDERLINE: u8 = 1 << 2;
pub const CELL_FLAG_STRIKETHROUGH: u8 = 1 << 3;
pub const CELL_FLAG_INVERSE: u8 = 1 << 4;
pub const CELL_FLAG_DIM: u8 = 1 << 5;
pub const CELL_FLAG_WIDE: u8 = 1 << 6;
pub const CELL_FLAG_WIDE_SPACER: u8 = 1 << 7;

/// Immutable per-cell styling and character data for UI rendering (16 bytes packed).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalCellSnapshot {
    pub ch: char,
    pub fg: TerminalColor,
    pub bg: TerminalColor,
    pub flags: u8,
}

impl TerminalCellSnapshot {
    #[inline]
    pub fn bold(&self) -> bool {
        (self.flags & CELL_FLAG_BOLD) != 0
    }
    #[inline]
    pub fn italic(&self) -> bool {
        (self.flags & CELL_FLAG_ITALIC) != 0
    }
    #[inline]
    pub fn underline(&self) -> bool {
        (self.flags & CELL_FLAG_UNDERLINE) != 0
    }
    #[inline]
    pub fn strikethrough(&self) -> bool {
        (self.flags & CELL_FLAG_STRIKETHROUGH) != 0
    }
    #[inline]
    pub fn inverse(&self) -> bool {
        (self.flags & CELL_FLAG_INVERSE) != 0
    }
    #[inline]
    pub fn dim(&self) -> bool {
        (self.flags & CELL_FLAG_DIM) != 0
    }
    #[inline]
    pub fn wide(&self) -> bool {
        (self.flags & CELL_FLAG_WIDE) != 0
    }
    #[inline]
    pub fn wide_spacer(&self) -> bool {
        (self.flags & CELL_FLAG_WIDE_SPACER) != 0
    }
}

impl Default for TerminalCellSnapshot {
    fn default() -> Self {
        Self {
            ch: ' ',
            fg: TerminalColor::DefaultFg,
            bg: TerminalColor::DefaultBg,
            flags: 0,
        }
    }
}

/// Immutable snapshot of a single visible terminal row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalRowSnapshot {
    pub row: usize,
    pub text: String,
    pub cells: Vec<TerminalCellSnapshot>,
    /// Precomputed FNV-1a content hash of `cells` (enables O(1) UI shaped-row cache lookup).
    #[serde(default)]
    pub row_hash: u64,
}

mod serde_arc_rows {
    use super::*;
    use serde::ser::SerializeSeq;

    pub fn serialize<S>(rows: &[Arc<TerminalRowSnapshot>], s: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut seq = s.serialize_seq(Some(rows.len()))?;
        for r in rows {
            seq.serialize_element(r.as_ref())?;
        }
        seq.end()
    }

    pub fn deserialize<'de, D>(d: D) -> Result<Vec<Arc<TerminalRowSnapshot>>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let rows = Vec::<TerminalRowSnapshot>::deserialize(d)?;
        Ok(rows.into_iter().map(Arc::new).collect())
    }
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
    #[serde(with = "serde_arc_rows")]
    pub rows_data: Vec<Arc<TerminalRowSnapshot>>,
    pub title: Option<String>,
    pub scrollback_len: usize,
    #[serde(default)]
    pub display_offset: usize,
    #[serde(default)]
    pub history_size: usize,
    #[serde(default)]
    pub cursor_shape: TerminalCursorShape,
    #[serde(default)]
    pub bracketed_paste: bool,
    #[serde(default)]
    pub app_cursor: bool,
    #[serde(default)]
    pub alt_screen: bool,
    #[serde(default)]
    pub mouse_report_click: bool,
    #[serde(default)]
    pub mouse_drag: bool,
    #[serde(default)]
    pub mouse_motion: bool,
    #[serde(default)]
    pub sgr_mouse: bool,
    /// True when the application enabled Focus In/Out reporting (`CSI ? 1004 h`).
    #[serde(default)]
    pub focus_in_out: bool,
    /// True when any Kitty keyboard protocol enhancement flag is active (`TermMode::KITTY_KEYBOARD_PROTOCOL`).
    #[serde(default)]
    pub kitty_keyboard: bool,
}

/// Case-insensitive substring match location inside the terminal's grid
/// (covering both scrollback `grid_line < 0` and visible screen `grid_line >= 0`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminalSearchMatch {
    pub grid_line: i32,
    pub start_col: usize,
    pub end_col_inclusive: usize,
}

/// Detailed outcome of a terminal substring search, pairing match coordinates with the
/// evaluated snapshot generation and whether the query fell back due to actor timeout (`F1`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalSearchOutcome {
    pub matches: Vec<TerminalSearchMatch>,
    pub snapshot_generation: u64,
    pub timed_out: bool,
}

impl TerminalRenderSnapshot {
    /// Returns true if the active terminal application has enabled any mouse reporting mode
    /// (`?1000h` click, `?1002h` drag, or `?1003h` all-motion).
    #[inline]
    pub fn mouse_tracking_active(&self) -> bool {
        self.mouse_report_click || self.mouse_drag || self.mouse_motion
    }

    /// Creates an initial blank snapshot for the given grid size.
    pub fn empty(cols: u16, rows: u16) -> Self {
        let cols_usize = cols.max(1) as usize;
        let rows_usize = rows.max(1) as usize;
        let blank_cells = vec![TerminalCellSnapshot::default(); cols_usize];
        let blank_hash = hash_row_cells(&blank_cells);
        let rows_data = (0..rows_usize)
            .map(|row| {
                Arc::new(TerminalRowSnapshot {
                    row,
                    text: String::new(),
                    cells: blank_cells.clone(),
                    row_hash: blank_hash,
                })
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
            cursor_shape: TerminalCursorShape::Block,
            bracketed_paste: false,
            app_cursor: false,
            alt_screen: false,
            mouse_report_click: false,
            mouse_drag: false,
            mouse_motion: false,
            sgr_mouse: false,
            focus_in_out: false,
            kitty_keyboard: false,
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

    /// Returns the last non-empty visible line (trimmed), useful for 1-line live activity
    /// previews in the ADE Right Sidebar without locking the VT actor thread.
    pub fn last_non_empty_line(&self) -> Option<String> {
        self.rows_data.iter().rev().find_map(|row| {
            let trimmed = row.text.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        })
    }

    /// Searches this visible render snapshot case-insensitively with exact wide-character
    /// (`CJK` / emoji) grid column coordinates (`grid_line = row as i32 - display_offset as i32`).
    pub fn search_text(&self, query: &str) -> Vec<TerminalSearchMatch> {
        super::search::search_snapshot_text(self, query)
    }

    /// Alias of [`Self::search_text`] searching visible rows with exact wide-character column spans.
    pub fn search_visible_text(&self, query: &str) -> Vec<TerminalSearchMatch> {
        self.search_text(query)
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
                    if !cell.wide_spacer() {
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

pub(super) fn hash_row_cells(cells: &[TerminalCellSnapshot]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    #[inline]
    fn mix(h: &mut u64, v: u64) {
        *h ^= v;
        *h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    mix(&mut h, cells.len() as u64);
    for c in cells {
        mix(&mut h, c.ch as u64);
        let fg_tag = match c.fg {
            TerminalColor::DefaultFg => 0u64,
            TerminalColor::DefaultBg => 1u64,
            TerminalColor::Indexed(i) => 2u64 | ((i as u64) << 8),
            TerminalColor::Rgb { r, g, b } => {
                3u64 | ((r as u64) << 8) | ((g as u64) << 16) | ((b as u64) << 24)
            }
        };
        let bg_tag = match c.bg {
            TerminalColor::DefaultFg => 0u64,
            TerminalColor::DefaultBg => 1u64,
            TerminalColor::Indexed(i) => 2u64 | ((i as u64) << 8),
            TerminalColor::Rgb { r, g, b } => {
                3u64 | ((r as u64) << 8) | ((g as u64) << 16) | ((b as u64) << 24)
            }
        };
        let style_bits = c.flags as u64;
        mix(&mut h, fg_tag ^ (bg_tag << 32) ^ (style_bits << 56));
    }
    h
}

fn build_row_snapshot(
    row_idx: usize,
    grid_row: &alacritty_terminal::grid::Row<alacritty_terminal::term::cell::Cell>,
    cols: usize,
) -> TerminalRowSnapshot {
    let mut cells = Vec::with_capacity(cols);
    let mut text = String::with_capacity(cols);
    for col_idx in 0..cols {
        let cell = &grid_row[Column(col_idx)];
        let flags = cell.flags;
        let wide_spacer =
            flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER);
        if !wide_spacer {
            text.push(cell.c);
            if let Some(zw) = cell.zerowidth() {
                for &zc in zw {
                    text.push(zc);
                }
            }
        }
        let mut packed_flags = 0u8;
        if flags.contains(Flags::BOLD) {
            packed_flags |= CELL_FLAG_BOLD;
        }
        if flags.contains(Flags::ITALIC) {
            packed_flags |= CELL_FLAG_ITALIC;
        }
        if flags.intersects(
            Flags::UNDERLINE
                | Flags::DOUBLE_UNDERLINE
                | Flags::UNDERCURL
                | Flags::DOTTED_UNDERLINE
                | Flags::DASHED_UNDERLINE,
        ) {
            packed_flags |= CELL_FLAG_UNDERLINE;
        }
        if flags.contains(Flags::STRIKEOUT) {
            packed_flags |= CELL_FLAG_STRIKETHROUGH;
        }
        if flags.contains(Flags::INVERSE) {
            packed_flags |= CELL_FLAG_INVERSE;
        }
        if flags.contains(Flags::DIM) || is_dim_named_color(cell.fg) {
            packed_flags |= CELL_FLAG_DIM;
        }
        if flags.contains(Flags::WIDE_CHAR) {
            packed_flags |= CELL_FLAG_WIDE;
        }
        if wide_spacer {
            packed_flags |= CELL_FLAG_WIDE_SPACER;
        }
        cells.push(TerminalCellSnapshot {
            ch: cell.c,
            fg: map_color(cell.fg, true),
            bg: map_color(cell.bg, false),
            flags: packed_flags,
        });
    }
    let trimmed_len = text.trim_end().len();
    text.truncate(trimmed_len);
    let mut row_hash = hash_row_cells(&cells);
    for b in text.as_bytes() {
        row_hash ^= *b as u64;
        row_hash = row_hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    TerminalRowSnapshot {
        row: row_idx,
        text,
        cells,
        row_hash,
    }
}

pub(super) fn build_snapshot<T: EventListener>(
    term: &mut Term<T>,
    generation: u64,
    title: Option<String>,
    prev: Option<&TerminalRenderSnapshot>,
) -> TerminalRenderSnapshot {
    let cols = term.grid().columns().max(1);
    let rows = term.grid().screen_lines().max(1);
    let history_size = term.grid().history_size();
    let scrollback_len = history_size;
    let display_offset_usize = term.grid().display_offset();
    let display_offset = display_offset_usize as i32;

    let mode = *term.mode();
    let bracketed_paste = mode.contains(TermMode::BRACKETED_PASTE);
    let app_cursor = mode.contains(TermMode::APP_CURSOR);
    let alt_screen = mode.contains(TermMode::ALT_SCREEN);
    let mouse_report_click = mode.contains(TermMode::MOUSE_REPORT_CLICK);
    let mouse_drag = mode.contains(TermMode::MOUSE_DRAG);
    let mouse_motion = mode.contains(TermMode::MOUSE_MOTION);
    let sgr_mouse = mode.contains(TermMode::SGR_MOUSE);
    let focus_in_out = mode.contains(TermMode::FOCUS_IN_OUT);
    let kitty_keyboard = mode.intersects(TermMode::KITTY_KEYBOARD_PROTOCOL);

    // Inspect VT damage BEFORE calling reset_damage so undamaged rows can be O(1) Arc-cloned.
    let prev_same_dims = prev
        .filter(|p| p.cols as usize == cols && p.rows as usize == rows && p.rows_data.len() == rows);
    let prev_same_viewport = prev_same_dims
        .filter(|p| p.display_offset == display_offset_usize && display_offset_usize == 0);

    let partial_damage_mask: Option<Vec<bool>> = if prev_same_viewport.is_some() {
        match term.damage() {
            TermDamage::Partial(iter) => {
                let mut mask = vec![false; rows];
                for line_dmg in iter {
                    if line_dmg.line < rows {
                        mask[line_dmg.line] = true;
                    }
                }
                Some(mask)
            }
            TermDamage::Full => None,
        }
    } else {
        None
    };
    term.reset_damage();

    let content = term.renderable_content();
    let cursor_col = content.cursor.point.column.0.min(cols.saturating_sub(1));
    let cursor_row_raw = content.cursor.point.line.0 + display_offset;
    let cursor_in_viewport = cursor_row_raw >= 0 && (cursor_row_raw as usize) < rows;
    let cursor_row = cursor_row_raw.clamp(0, rows.saturating_sub(1) as i32) as usize;
    let cursor_visible = cursor_in_viewport
        && content.cursor.shape != CursorShape::Hidden
        && mode.contains(TermMode::SHOW_CURSOR);
    let cursor_shape = match content.cursor.shape {
        CursorShape::Underline => TerminalCursorShape::Underline,
        CursorShape::Beam => TerminalCursorShape::Beam,
        CursorShape::HollowBlock => TerminalCursorShape::HollowBlock,
        CursorShape::Block | CursorShape::Hidden => TerminalCursorShape::Block,
    };

    let grid = term.grid();
    let mut rows_data = Vec::with_capacity(rows);
    let mut dirty_rows = Vec::with_capacity(rows);

    for row_idx in 0..rows {
        if let (Some(mask), Some(prev_snap)) = (&partial_damage_mask, prev_same_viewport)
            && !mask[row_idx]
        {
            dirty_rows.push(false);
            rows_data.push(Arc::clone(&prev_snap.rows_data[row_idx]));
            continue;
        }

        let grid_line = Line(row_idx as i32 - display_offset);
        let built = build_row_snapshot(row_idx, &grid[grid_line], cols);

        if let Some(prev_snap) = prev_same_dims
            && let Some(old_row) = prev_snap.rows_data.get(row_idx)
            && old_row.row_hash == built.row_hash
            && old_row.text == built.text
            && old_row.cells == built.cells
        {
            dirty_rows.push(false);
            rows_data.push(Arc::clone(old_row));
        } else {
            dirty_rows.push(true);
            rows_data.push(Arc::new(built));
        }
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
        cursor_shape,
        bracketed_paste,
        app_cursor,
        alt_screen,
        mouse_report_click,
        mouse_drag,
        mouse_motion,
        sgr_mouse,
        focus_in_out,
        kitty_keyboard,
    }
}

fn is_dim_named_color(color: Color) -> bool {
    matches!(
        color,
        Color::Named(
            NamedColor::DimBlack
                | NamedColor::DimRed
                | NamedColor::DimGreen
                | NamedColor::DimYellow
                | NamedColor::DimBlue
                | NamedColor::DimMagenta
                | NamedColor::DimCyan
                | NamedColor::DimWhite
                | NamedColor::DimForeground
        )
    )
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
