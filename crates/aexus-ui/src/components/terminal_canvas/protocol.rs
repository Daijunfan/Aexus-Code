//! Pure VT100/Kitty/SGR-mouse/Focus-In-Out encoders, bracketed paste sanitizer, cell selection,
//! word selection, scrollback scrollbar math, and URL / `path:line:col` link parsers.

use aexus_terminal::TerminalCellSnapshot;
use aexus_terminal::vt_actor::TerminalSearchMatch;
use gpui::Modifiers;

/// Cell-grid text selection in scrollback-stable line coordinates (`0` = live top row, `< 0` = scrollback).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CellSelection {
    pub anchor: (isize, usize),
    pub head: (isize, usize),
}

impl CellSelection {
    #[inline]
    pub fn is_non_empty(&self) -> bool {
        self.anchor != self.head
    }

    #[inline]
    pub fn normalized(&self) -> ((isize, usize), (isize, usize)) {
        if self.anchor <= self.head {
            (self.anchor, self.head)
        } else {
            (self.head, self.anchor)
        }
    }

    pub fn contains(&self, abs_line: isize, col: usize) -> bool {
        self.is_non_empty() && self.contains_inclusive(abs_line, col)
    }

    /// Membership for a committed selection, including a single selected cell.
    pub(super) fn contains_inclusive(&self, abs_line: isize, col: usize) -> bool {
        let ((sr, sc), (er, ec)) = self.normalized();
        if abs_line < sr || abs_line > er {
            return false;
        }
        if sr == er {
            col >= sc && col <= ec
        } else if abs_line == sr {
            col >= sc
        } else if abs_line == er {
            col <= ec
        } else {
            true
        }
    }
}

/// Detected clickable file link inside a terminal row (`path/to/file.rs:42:10`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedFileLink {
    pub raw_path: String,
    pub line_1based: Option<usize>,
    pub col_1based: Option<usize>,
    pub start_col: usize,
    pub end_col_inclusive: usize,
}

/// Detected clickable HTTP/HTTPS URL inside a terminal row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectedUrlLink {
    pub url: String,
    pub start_col: usize,
    pub end_col_inclusive: usize,
}

/// Encodes `Shift+Enter` for native coding agent TUIs:
/// `\x1b[13;2u` (Kitty CSI-u) when `kitty_keyboard` is active, else `\x1b\r` (NEVER plain `\r`!).
#[inline]
pub const fn encode_shift_enter(kitty_keyboard: bool) -> &'static [u8] {
    if kitty_keyboard {
        b"\x1b[13;2u"
    } else {
        b"\x1b\r"
    }
}

/// Encodes DECSET `?1004h` Focus In (`\x1b[I`) and Focus Out (`\x1b[O`) sequences.
#[inline]
pub const fn encode_focus_event(focused: bool) -> &'static [u8] {
    if focused { b"\x1b[I" } else { b"\x1b[O" }
}

/// Returns `true` when `(key, mods)` is a reserved workbench shortcut chord that MUST NOT be
/// written to a terminal/agent PTY and MUST bubble without `cx.stop_propagation()` to
/// `AexusWorkbench` (`C-4`).
pub fn is_reserved_workbench_chord(key: &str, mods: Modifiers) -> bool {
    if mods.platform {
        return match key {
            "w" | "q" | "p" | "b" | "j" | "n" | "o" | "s" | "=" | "+" | "-" | "_" | "0" | "1"
            | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "{" | "}" | "[" | "]" => true,
            "t" | "a" | "e" | "f" | "u" => mods.shift || mods.alt,
            "m" => mods.shift,
            "h" | "left" | "right" => mods.alt,
            "d" | "c" | "enter" => mods.shift && mods.alt,
            _ => false,
        };
    }
    if mods.control {
        if matches!(key, "`" | "~" | "tab") || (key == "g" && !mods.alt) {
            return true;
        }
        if mods.shift
            && !mods.alt
            && matches!(
                key,
                "t" | "p" | "n" | "e" | "f" | "g" | "m" | "u" | "s" | "a" | "w" | "=" | "+" | "-"
                    | "_"
            )
        {
            return true;
        }
        if mods.alt
            && matches!(
                key,
                "b" | "a" | "t" | "h" | "j" | "n" | "u" | "e" | "s" | "d"
            )
        {
            return true;
        }
        #[cfg(not(target_os = "macos"))]
        if !mods.shift
            && !mods.alt
            && matches!(
                key,
                "q" | "=" | "+" | "-" | "_" | "0" | "j" | "o" | "pageup" | "pagedown"
            )
        {
            return true;
        }
    }
    #[cfg(not(target_os = "macos"))]
    if mods.alt
        && !mods.control
        && !mods.shift
        && matches!(
            key,
            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "left" | "right"
        )
    {
        return true;
    }
    key == "f1" && !mods.control && !mods.alt && !mods.shift
}

/// Maps macOS / VS Code standard terminal line-editing shortcuts (`⌘←/→/⌫`, `⌥←/→/⌫/d`) to PTY bytes.
pub fn macos_line_edit_bytes(key: &str, mods: Modifiers) -> Option<&'static [u8]> {
    if mods.platform && !mods.shift && !mods.alt && !mods.control {
        return match key {
            "left" => Some(b"\x01"),
            "right" => Some(b"\x05"),
            "backspace" => Some(b"\x15"),
            _ => None,
        };
    }
    if mods.alt && !mods.control && !mods.platform {
        return match key {
            "left" => Some(b"\x1bb"),
            "right" => Some(b"\x1bf"),
            "backspace" => Some(b"\x1b\x7f"),
            "d" => Some(b"\x1bd"),
            _ => None,
        };
    }
    None
}

/// Encodes non-printable navigation, editing, and function keys into VT/ANSI escape sequences.
pub fn encode_terminal_key(
    key: &str,
    mods: Modifiers,
    app_cursor: bool,
    kitty_keyboard: bool,
) -> Option<&'static [u8]> {
    match key {
        "enter" if mods.shift => Some(encode_shift_enter(kitty_keyboard)),
        "enter" => Some(b"\r"),
        "backspace" => Some(&[0x7f]),
        "tab" => Some(if mods.shift { b"\x1b[Z" } else { b"\t" }),
        "escape" => Some(&[0x1b]),
        "up" => Some(if app_cursor && !mods.shift { b"\x1bOA" } else { b"\x1b[A" }),
        "down" => Some(if app_cursor && !mods.shift { b"\x1bOB" } else { b"\x1b[B" }),
        "right" => Some(if app_cursor && !mods.shift { b"\x1bOC" } else { b"\x1b[C" }),
        "left" => Some(if app_cursor && !mods.shift { b"\x1bOD" } else { b"\x1b[D" }),
        "home" => Some(if app_cursor && !mods.shift { b"\x1bOH" } else { b"\x1b[H" }),
        "end" => Some(if app_cursor && !mods.shift { b"\x1bOF" } else { b"\x1b[F" }),
        "pageup" => Some(b"\x1b[5~"),
        "pagedown" => Some(b"\x1b[6~"),
        "delete" => Some(b"\x1b[3~"),
        "f1" => Some(b"\x1bOP"),
        "f2" => Some(b"\x1bOQ"),
        "f3" => Some(b"\x1bOR"),
        "f4" => Some(b"\x1bOS"),
        "f5" => Some(b"\x1b[15~"),
        "f6" => Some(b"\x1b[17~"),
        "f7" => Some(b"\x1b[18~"),
        "f8" => Some(b"\x1b[19~"),
        "f9" => Some(b"\x1b[20~"),
        "f10" => Some(b"\x1b[21~"),
        "f11" => Some(b"\x1b[23~"),
        "f12" => Some(b"\x1b[24~"),
        _ => None,
    }
}

/// Returns xterm mouse protocol modifier bits (Alt=+8, Ctrl=+16).
#[inline]
pub fn mouse_modifier_bits(mods: Modifiers) -> u8 {
    (if mods.alt { 8 } else { 0 }) | (if mods.control { 16 } else { 0 })
}

/// Encodes SGR-1006 (`\x1b[<{btn};{col};{row}M|m`) or X10 (`\x1b[M...`) terminal mouse events.
pub fn encode_terminal_mouse_event(
    button_code: u8,
    col_1based: usize,
    row_1based: usize,
    pressed: bool,
    sgr_mouse: bool,
) -> Option<Vec<u8>> {
    let (col, row) = (col_1based.max(1), row_1based.max(1));
    if sgr_mouse {
        let suffix = if pressed { 'M' } else { 'm' };
        Some(format!("\x1b[<{button_code};{col};{row}{suffix}").into_bytes())
    } else if col <= 223 && row <= 223 {
        let cb = if pressed {
            button_code
        } else {
            (button_code & !0b11) | 3
        };
        Some(vec![
            0x1b,
            b'[',
            b'M',
            32u8.saturating_add(cb),
            32u8.saturating_add(col as u8),
            32u8.saturating_add(row as u8),
        ])
    } else {
        None
    }
}

/// Formats clipboard text for PTY paste, wrapping & sanitizing under DECSET `?2004h` bracketed paste.
pub fn format_paste_payload(raw_text: &str, bracketed_paste: bool) -> Vec<u8> {
    let normalized = raw_text.replace("\r\n", "\n");
    if bracketed_paste {
        let sanitized = normalized.replace("\x1b[200~", "").replace("\x1b[201~", "");
        let mut out = Vec::with_capacity(sanitized.len() + 12);
        out.extend_from_slice(b"\x1b[200~");
        out.extend_from_slice(sanitized.as_bytes());
        out.extend_from_slice(b"\x1b[201~");
        out
    } else {
        normalized.replace('\n', "\r").into_bytes()
    }
}

/// Parses an `http://` or `https://` URL around `col` in a terminal row.
pub fn parse_url_link_at_col(cells: &[TerminalCellSnapshot], col: usize) -> Option<DetectedUrlLink> {
    let is_url_ch =
        |ch: char| !ch.is_whitespace() && !matches!(ch, '\0' | '<' | '>' | '"' | '`' | '{' | '}' | '|');
    if cells.is_empty() || col >= cells.len() || !is_url_ch(cells[col].ch) {
        return None;
    }
    let (mut start, mut end) = (col, col);
    while start > 0 && is_url_ch(cells[start - 1].ch) {
        start -= 1;
    }
    while end + 1 < cells.len() && is_url_ch(cells[end + 1].ch) {
        end += 1;
    }
    let pairs: Vec<(char, usize)> = cells[start..=end]
        .iter()
        .enumerate()
        .filter(|(_, c)| !c.wide_spacer() && c.ch != '\0')
        .map(|(i, c)| (c.ch, start + i))
        .collect();
    let token: String = pairs.iter().map(|(c, _)| *c).collect();
    let off = token.find("https://").or_else(|| token.find("http://"))?;
    let mut slice = &pairs[token[..off].chars().count()..];
    while let Some(&(last, _)) = slice.last() {
        let trim = match last {
            '.' | ',' | ':' | ';' | '\'' | '"' | '!' | '?' | ']' => true,
            ')' => {
                slice.iter().filter(|(c, _)| *c == ')').count()
                    > slice.iter().filter(|(c, _)| *c == '(').count()
            }
            _ => false,
        };
        if trim {
            slice = &slice[..slice.len() - 1];
        } else {
            break;
        }
    }
    let url: String = slice.iter().map(|(c, _)| *c).collect();
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    if rest.is_empty() || rest.starts_with('/') {
        return None;
    }
    let (sc, ec) = (slice.first()?.1, slice.last()?.1);
    (col >= sc && col <= ec).then_some(DetectedUrlLink {
        url,
        start_col: sc,
        end_col_inclusive: ec,
    })
}

/// Parses a `path/to/file.rs(:line(:col)?)?` token around `col` in a terminal row.
pub fn parse_file_link_at_col(cells: &[TerminalCellSnapshot], col: usize) -> Option<DetectedFileLink> {
    let is_path_ch =
        |ch: char| ch.is_alphanumeric() || matches!(ch, '/' | '.' | '_' | '-' | '~' | ':' | '+' | '@' | '$');
    if cells.is_empty() || col >= cells.len() || !is_path_ch(cells[col].ch) {
        return None;
    }
    let (mut start, mut end) = (col, col);
    while start > 0 && is_path_ch(cells[start - 1].ch) {
        start -= 1;
    }
    while end + 1 < cells.len() && is_path_ch(cells[end + 1].ch) {
        end += 1;
    }
    let mut raw: String = cells[start..=end]
        .iter()
        .filter(|c| !c.wide_spacer() && c.ch != '\0')
        .map(|c| c.ch)
        .collect();
    while raw.ends_with(['.', ':']) {
        raw.pop();
        if end > start {
            end -= 1;
        }
    }
    if raw.len() < 2 || raw.contains("://") {
        return None;
    }
    let (path_part, line_1based, col_1based) = parse_trailing_line_col(&raw);
    if path_part.is_empty() || (!path_part.contains('/') && !path_part.contains('.')) {
        return None;
    }
    Some(DetectedFileLink {
        raw_path: path_part.to_owned(),
        line_1based,
        col_1based,
        start_col: start,
        end_col_inclusive: end,
    })
}

fn parse_trailing_line_col(token: &str) -> (&str, Option<usize>, Option<usize>) {
    if let Some((before_last, last)) = token.rsplit_once(':')
        && !last.is_empty()
        && last.bytes().all(|b| b.is_ascii_digit())
        && let Ok(n_last) = last.parse::<usize>()
    {
        if let Some((path, mid)) = before_last.rsplit_once(':')
            && !mid.is_empty()
            && mid.bytes().all(|b| b.is_ascii_digit())
            && let Ok(n_mid) = mid.parse::<usize>()
        {
            return (path, Some(n_mid.max(1)), Some(n_last.max(1)));
        }
        return (before_last, Some(n_last.max(1)), None);
    }
    (token, None, None)
}

/// Map a trailing wide-cell spacer to its glyph's leading cell. Keep a wrap
/// spacer unchanged when it has no adjacent wide glyph on this row.
pub(super) fn selection_col_in_cells(cells: &[TerminalCellSnapshot], col: usize) -> usize {
    if col > 0
        && cells.get(col).is_some_and(|cell| cell.wide_spacer())
        && cells.get(col - 1).is_some_and(|cell| cell.wide())
    {
        col - 1
    } else {
        col
    }
}

/// Returns inclusive `(start_col, end_col)` of the ASCII identifier or CJK word at `col`.
pub fn word_span_in_cells(cells: &[TerminalCellSnapshot], col: usize) -> Option<(usize, usize)> {
    fn class(ch: char) -> u8 {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-') {
            1
        } else if matches!(
            ch,
            '\u{4E00}'..='\u{9FFF}'
                | '\u{3400}'..='\u{4DBF}'
                | '\u{F900}'..='\u{FAFF}'
                | '\u{20000}'..='\u{2CEAF}'
        ) {
            2
        } else {
            0
        }
    }
    if cells.is_empty() || col >= cells.len() {
        return None;
    }
    let probe = selection_col_in_cells(cells, col);
    let target = class(cells[probe].ch);
    if target == 0 {
        return None;
    }
    let mut start = probe;
    while start > 0 {
        if cells[start - 1].wide_spacer() {
            if start >= 2 && class(cells[start - 2].ch) == target {
                start -= 2;
                continue;
            }
            break;
        }
        if class(cells[start - 1].ch) == target {
            start -= 1;
        } else {
            break;
        }
    }
    let mut end = probe;
    if cells[end].wide() && end + 1 < cells.len() && cells[end + 1].wide_spacer() {
        end += 1;
    }
    while end + 1 < cells.len() {
        let next = end + 1;
        if cells[next].wide_spacer() {
            end = next;
            continue;
        }
        if class(cells[next].ch) == target {
            end = next;
            if cells[end].wide() && end + 1 < cells.len() && cells[end + 1].wide_spacer() {
                end += 1;
            }
        } else {
            break;
        }
    }
    Some((start, end))
}

/// Computes `(thumb_top_px, thumb_height_px)` for the sharp `10px` scrollback scrollbar.
pub fn compute_scrollback_thumb(
    history_size: usize,
    screen_rows: usize,
    display_offset: usize,
    viewport_h_px: f32,
) -> Option<(f32, f32)> {
    if history_size == 0 || screen_rows == 0 || viewport_h_px < 24.0 {
        return None;
    }
    let total = (history_size + screen_rows) as f32;
    let thumb_h =
        (viewport_h_px * ((screen_rows as f32) / total).clamp(0.04, 1.0)).clamp(20.0, viewport_h_px);
    let top_line = history_size.saturating_sub(display_offset.min(history_size)) as f32;
    let progress = (top_line / (history_size as f32).max(1.0)).clamp(0.0, 1.0);
    Some(((viewport_h_px - thumb_h).max(0.0) * progress, thumb_h))
}

/// Case-insensitive substring search across terminal lines starting at `min_grid_line`.
pub fn find_matches_in_lines(
    min_grid_line: i32,
    lines: &[&str],
    query: &str,
) -> Vec<TerminalSearchMatch> {
    let q_chars: Vec<char> = query.to_lowercase().chars().collect();
    if q_chars.is_empty() {
        return Vec::new();
    }
    let qlen = q_chars.len();
    let mut matches = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        if line.is_empty() {
            continue;
        }
        let row_chars: Vec<(char, usize)> = line
            .chars()
            .enumerate()
            .flat_map(|(c, ch)| ch.to_lowercase().map(move |lc| (lc, c)))
            .collect();
        let grid_line = min_grid_line + idx as i32;
        let mut i = 0;
        while i + qlen <= row_chars.len() {
            if (0..qlen).all(|j| row_chars[i + j].0 == q_chars[j]) {
                matches.push(TerminalSearchMatch {
                    grid_line,
                    start_col: row_chars[i].1,
                    end_col_inclusive: row_chars[i + qlen - 1].1,
                });
                i += qlen;
            } else {
                i += 1;
            }
        }
    }
    matches
}

/// Cyclic next/previous match index stepper for terminal find bars.
pub fn step_find_match(current: Option<usize>, total: usize, forward: bool) -> Option<usize> {
    if total == 0 {
        return None;
    }
    Some(if forward {
        current.map_or(0, |i| (i + 1) % total)
    } else {
        current.map_or(total - 1, |i| (i + total - 1) % total)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_cells(line: &str) -> Vec<TerminalCellSnapshot> {
        line.chars()
            .map(|ch| TerminalCellSnapshot {
                ch,
                ..Default::default()
            })
            .collect()
    }

    #[test]
    fn shift_enter_and_focus_in_out_sequences_match_spec() {
        assert_eq!(encode_shift_enter(true), b"\x1b[13;2u");
        assert_eq!(encode_shift_enter(false), b"\x1b\r");
        assert_eq!(encode_focus_event(true), b"\x1b[I");
        assert_eq!(encode_focus_event(false), b"\x1b[O");
        let shift = Modifiers {
            shift: true,
            ..Modifiers::none()
        };
        assert_eq!(
            encode_terminal_key("enter", shift, false, true),
            Some(&b"\x1b[13;2u"[..])
        );
        assert_eq!(
            encode_terminal_key("enter", shift, false, false),
            Some(&b"\x1b\r"[..])
        );
        assert_eq!(
            encode_terminal_key("enter", Modifiers::none(), false, false),
            Some(&b"\r"[..])
        );
    }

    #[test]
    fn bracketed_paste_sgr_mouse_and_links_work() {
        assert_eq!(
            format_paste_payload("a\r\nb\x1b[201~c", true),
            b"\x1b[200~a\nbc\x1b[201~"
        );
        assert_eq!(
            encode_terminal_mouse_event(0, 12, 5, true, true),
            Some(b"\x1b[<0;12;5M".to_vec())
        );
        assert_eq!(
            encode_terminal_mouse_event(0, 12, 5, false, true),
            Some(b"\x1b[<0;12;5m".to_vec())
        );
        let diag = make_cells("  --> crates/aexus-ui/src/theme.rs:42:5");
        let link = parse_file_link_at_col(&diag, 15).expect("file link");
        assert_eq!(link.raw_path, "crates/aexus-ui/src/theme.rs");
        assert_eq!(link.line_1based, Some(42));
        assert_eq!(link.col_1based, Some(5));
        let url_cells = make_cells("open https://example.com/docs).");
        let url = parse_url_link_at_col(&url_cells, 10).expect("url link");
        assert_eq!(url.url, "https://example.com/docs");
    }

    #[test]
    fn reserved_workbench_chords_bubble_and_normal_pty_keys_pass_through() {
        let cmd = Modifiers { platform: true, ..Modifiers::none() };
        let shift_cmd = Modifiers { platform: true, shift: true, ..Modifiers::none() };
        let alt_cmd = Modifiers { platform: true, alt: true, ..Modifiers::none() };
        let ctrl = Modifiers { control: true, ..Modifiers::none() };
        let ctrl_shift = Modifiers { control: true, shift: true, ..Modifiers::none() };

        for (k, m) in [
            ("w", cmd), ("t", shift_cmd), ("p", cmd), ("p", shift_cmd), ("b", cmd),
            ("j", cmd), ("b", alt_cmd), ("a", alt_cmd), ("=", cmd), ("+", cmd),
            ("-", cmd), ("0", cmd), ("1", cmd), ("9", cmd), ("{", cmd), ("}", cmd),
            ("j", alt_cmd), ("g", ctrl), ("g", ctrl_shift), ("n", cmd), ("o", cmd),
            ("s", cmd), ("n", shift_cmd), ("`", ctrl),
        ] {
            assert!(is_reserved_workbench_chord(k, m), "expected reserved chord for ({k}, {m:?})");
        }
        for (k, m) in [
            ("c", ctrl), ("d", ctrl), ("r", ctrl), ("a", cmd), ("c", cmd), ("v", cmd),
            ("f", cmd), ("k", cmd), ("enter", Modifiers::none()),
            ("enter", Modifiers { shift: true, ..Modifiers::none() }),
            ("escape", Modifiers::none()), ("c", ctrl_shift), ("v", ctrl_shift),
        ] {
            assert!(!is_reserved_workbench_chord(k, m), "PTY key ({k}, {m:?}) must not be reserved");
        }
    }
}
