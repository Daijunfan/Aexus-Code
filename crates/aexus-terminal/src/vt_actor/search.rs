use alacritty_terminal::Term;
use alacritty_terminal::event::EventListener;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::Flags;

use super::snapshot::{TerminalRenderSnapshot, TerminalSearchMatch};

pub(super) fn extract_recent_lines<T: EventListener>(
    term: &Term<T>,
    max_lines: usize,
) -> Vec<String> {
    if max_lines == 0 {
        return Vec::new();
    }
    let grid = term.grid();
    let history = grid.history_size() as i32;
    let screen_lines = grid.screen_lines() as i32;
    let cols = grid.columns();

    // Reverse-scan from bottom of screen up into scrollback, skipping trailing blank lines
    // and stopping as soon as `max_lines` have been collected (O(max_lines) instead of O(history)).
    let mut rev_lines =
        Vec::with_capacity(max_lines.min((history + screen_lines).max(0) as usize));
    let mut skipping_trailing_blanks = true;

    for line_idx in (-history..screen_lines).rev() {
        let row = &grid[Line(line_idx)];
        let mut line = String::with_capacity(cols);
        for col_idx in 0..cols {
            let cell = &row[Column(col_idx)];
            if !cell
                .flags
                .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
            {
                line.push(cell.c);
                if let Some(zw) = cell.zerowidth() {
                    line.extend(zw.iter().copied());
                }
            }
        }
        let trimmed_len = line.trim_end().len();
        line.truncate(trimmed_len);

        if skipping_trailing_blanks {
            if line.is_empty() {
                continue;
            }
            skipping_trailing_blanks = false;
        }
        rev_lines.push(line);
        if rev_lines.len() >= max_lines {
            break;
        }
    }

    rev_lines.reverse();
    rev_lines
}

pub(super) fn extract_term_grid_range<T: EventListener>(
    term: &Term<T>,
    start_line: i32,
    start_col: usize,
    end_line: i32,
    end_col: usize,
) -> String {
    let grid = term.grid();
    let cols = grid.columns();
    if cols == 0 {
        return String::new();
    }
    let min_line = -(grid.history_size() as i32);
    let max_line = (grid.screen_lines() as i32).saturating_sub(1);
    if max_line < min_line {
        return String::new();
    }

    let ((l0, c0), (l1, c1)) = if (start_line, start_col) <= (end_line, end_col) {
        ((start_line, start_col), (end_line, end_col))
    } else {
        ((end_line, end_col), (start_line, start_col))
    };

    if l1 < min_line || l0 > max_line {
        return String::new();
    }

    let eff_l0 = l0.max(min_line);
    let eff_c0 = if l0 < min_line { 0 } else { c0 };
    let eff_l1 = l1.min(max_line);
    let eff_c1 = if l1 > max_line {
        cols - 1
    } else {
        c1.min(cols - 1)
    };

    let mut lines = Vec::with_capacity((eff_l1 - eff_l0 + 1).max(0) as usize);
    for line_idx in eff_l0..=eff_l1 {
        let row = &grid[Line(line_idx)];
        let col_start = if line_idx == eff_l0 { eff_c0 } else { 0 };
        let col_end = if line_idx == eff_l1 { eff_c1 } else { cols - 1 };

        let mut line = String::new();
        if col_start < cols && col_start <= col_end {
            for col_idx in col_start..=col_end {
                let cell = &row[Column(col_idx)];
                if !cell
                    .flags
                    .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
                {
                    line.push(cell.c);
                    if let Some(zw) = cell.zerowidth() {
                        line.extend(zw.iter().copied());
                    }
                }
            }
        }
        let trimmed_len = line.trim_end().len();
        line.truncate(trimmed_len);
        lines.push(line);
    }

    lines.join("\n")
}

pub(super) fn search_term_grid_text<T: EventListener>(
    term: &Term<T>,
    query: &str,
) -> Vec<TerminalSearchMatch> {
    if query.is_empty() {
        return Vec::new();
    }
    let query_lower = query.to_lowercase();
    let query_chars: Vec<char> = query_lower.chars().collect();
    if query_chars.is_empty() {
        return Vec::new();
    }
    let grid = term.grid();
    let cols = grid.columns();
    if cols == 0 {
        return Vec::new();
    }
    let min_line = -(grid.history_size() as i32);
    let max_line = (grid.screen_lines() as i32).saturating_sub(1);
    if max_line < min_line {
        return Vec::new();
    }

    let mut matches = Vec::new();
    let mut row_chars: Vec<(char, usize, usize)> = Vec::with_capacity(cols);
    for line_idx in min_line..=max_line {
        let row = &grid[Line(line_idx)];
        row_chars.clear();
        for col_idx in 0..cols {
            let cell = &row[Column(col_idx)];
            if cell
                .flags
                .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
            {
                continue;
            }
            let end_col = if cell.flags.contains(Flags::WIDE_CHAR) && col_idx + 1 < cols {
                col_idx + 1
            } else {
                col_idx
            };
            for lc in cell.c.to_lowercase() {
                row_chars.push((lc, col_idx, end_col));
            }
            if let Some(zw) = cell.zerowidth() {
                for &zc in zw {
                    for lc in zc.to_lowercase() {
                        row_chars.push((lc, col_idx, end_col));
                    }
                }
            }
        }
        collect_row_matches(&row_chars, &query_chars, line_idx, &mut matches);
    }
    matches
}

pub(super) fn search_snapshot_text(
    snap: &TerminalRenderSnapshot,
    query: &str,
) -> Vec<TerminalSearchMatch> {
    if query.is_empty() || snap.rows_data.is_empty() {
        return Vec::new();
    }
    let query_lower = query.to_lowercase();
    let query_chars: Vec<char> = query_lower.chars().collect();
    if query_chars.is_empty() {
        return Vec::new();
    }

    let display_offset = snap.display_offset as i32;
    let mut matches = Vec::new();
    let mut row_chars: Vec<(char, usize, usize)> = Vec::with_capacity(snap.cols as usize);

    for (row_idx, row) in snap.rows_data.iter().enumerate() {
        let cols = row.cells.len();
        if cols == 0 {
            continue;
        }
        row_chars.clear();
        let mut text_chars = row.text.chars().peekable();
        for (col_idx, cell) in row.cells.iter().enumerate() {
            if cell.wide_spacer() {
                continue;
            }
            if cell.ch == '\0' {
                if text_chars.peek() == Some(&'\0') {
                    text_chars.next();
                    while text_chars.peek().is_some_and(|&zw| is_zero_width_mark(zw)) {
                        text_chars.next();
                    }
                }
                continue;
            }
            let end_col = if cell.wide() && col_idx + 1 < cols {
                col_idx + 1
            } else {
                col_idx
            };
            for lc in cell.ch.to_lowercase() {
                row_chars.push((lc, col_idx, end_col));
            }
            if text_chars.peek() == Some(&cell.ch) {
                text_chars.next();
                while let Some(&zw) = text_chars.peek() {
                    if !is_zero_width_mark(zw) {
                        break;
                    }
                    text_chars.next();
                    for lc in zw.to_lowercase() {
                        row_chars.push((lc, col_idx, end_col));
                    }
                }
            }
        }
        let grid_line = (row_idx as i32) - display_offset;
        collect_row_matches(&row_chars, &query_chars, grid_line, &mut matches);
    }

    matches
}

#[inline]
fn is_zero_width_mark(zw: char) -> bool {
    matches!(
        zw,
        '\u{0300}'..='\u{036F}'
            | '\u{0483}'..='\u{0489}'
            | '\u{0591}'..='\u{05BD}'
            | '\u{05BF}'
            | '\u{05C1}'..='\u{05C2}'
            | '\u{05C4}'..='\u{05C5}'
            | '\u{05C7}'
            | '\u{0610}'..='\u{061A}'
            | '\u{064B}'..='\u{065F}'
            | '\u{0670}'
            | '\u{06D6}'..='\u{06DC}'
            | '\u{06DF}'..='\u{06E4}'
            | '\u{06E7}'..='\u{06E8}'
            | '\u{06EA}'..='\u{06ED}'
            | '\u{0E31}'
            | '\u{0E34}'..='\u{0E3A}'
            | '\u{0E47}'..='\u{0E4E}'
            | '\u{1AB0}'..='\u{1AFF}'
            | '\u{1DC0}'..='\u{1DFF}'
            | '\u{200B}'..='\u{200F}'
            | '\u{2060}'
            | '\u{20D0}'..='\u{20FF}'
            | '\u{302A}'..='\u{302D}'
            | '\u{3099}'..='\u{309A}'
            | '\u{FE00}'..='\u{FE0F}'
            | '\u{FE20}'..='\u{FE2F}'
            | '\u{FEFF}'
            | '\u{E0100}'..='\u{E01EF}'
    )
}

fn collect_row_matches(
    row_chars: &[(char, usize, usize)],
    query_chars: &[char],
    grid_line: i32,
    matches: &mut Vec<TerminalSearchMatch>,
) {
    let qlen = query_chars.len();
    if row_chars.len() < qlen {
        return;
    }
    let mut i = 0;
    while i + qlen <= row_chars.len() {
        let mut matched = true;
        for j in 0..qlen {
            if row_chars[i + j].0 != query_chars[j] {
                matched = false;
                break;
            }
        }
        if matched {
            matches.push(TerminalSearchMatch {
                grid_line,
                start_col: row_chars[i].1,
                end_col_inclusive: row_chars[i + qlen - 1].2,
            });
            i += qlen;
        } else {
            i += 1;
        }
    }
}
