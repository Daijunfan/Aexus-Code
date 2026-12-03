//! Syntax/comment/string-aware bracket matcher shared by `TextBuffer` and editor views.
//!
//! Skips line/block comments (including nested Rust `/* ... */`, `#`, SQL `--`, HTML `<!-- -->`),
//! string literals, raw strings (`r#"..."#`), Python triple-quoted strings, template strings,
//! and char literals while preserving Rust lifetimes (`'a`, `'static`).

use std::path::Path;

use super::TextBuffer;

/// Bounded scan radius (±64 KiB line-aligned window around caret) so bracket matching stays
/// sub-millisecond even inside multi-megabyte files.
const MAX_BRACKET_SCAN_BYTES: usize = 65_536;

#[inline]
fn char_at_byte(buf: &TextBuffer, byte_offset: usize) -> Option<char> {
    let rope = buf.rope();
    if byte_offset >= rope.len_bytes() {
        return None;
    }
    let ch_idx = rope.byte_to_char(byte_offset);
    (ch_idx < rope.len_chars()).then(|| rope.char(ch_idx))
}

#[inline]
fn char_before_byte(buf: &TextBuffer, byte_offset: usize) -> Option<char> {
    let rope = buf.rope();
    if byte_offset == 0 {
        return None;
    }
    let ch_idx = rope.byte_to_char(byte_offset.min(rope.len_bytes()));
    ch_idx.checked_sub(1).map(|prev| rope.char(prev))
}

#[inline]
fn is_bracket(ch: char) -> bool {
    matches!(ch, '(' | ')' | '[' | ']' | '{' | '}')
}

/// Extracts real code bracket positions `(abs_byte, bracket_ascii)` inside `window_text`,
/// skipping line/block comments, string literals, raw strings, template strings, and char literals
/// (while preserving Rust lifetimes like `'a` and `'static`).
fn scan_code_brackets_in_window(
    window_text: &str,
    win_start_byte: usize,
    lang_id: Option<&str>,
    file_path: &str,
) -> Vec<(usize, u8)> {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_rust = lang_id == Some("rust") || ext == "rs";
    let is_python = matches!(lang_id, Some("python")) || matches!(ext.as_str(), "py" | "pyi");
    let hash_comments = is_python
        || matches!(
            lang_id,
            Some("toml" | "yaml" | "bash" | "shell" | "sh" | "ignore")
        )
        || matches!(
            ext.as_str(),
            "toml" | "yaml" | "yml" | "sh" | "bash" | "zsh" | "fish" | "env" | "ini" | "cfg"
        );
    let sql_comments = lang_id == Some("sql") || ext == "sql";
    let html_comments = matches!(lang_id, Some("html" | "xml"))
        || matches!(ext.as_str(), "html" | "htm" | "xml" | "svg" | "plist");

    let bytes = window_text.as_bytes();
    let len = bytes.len();
    let mut out = Vec::new();
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];

        // HTML `<!-- ... -->`
        if html_comments && b == b'<' && bytes.get(i..i + 4) == Some(b"<!--") {
            i += 4;
            while i + 2 < len && &bytes[i..i + 3] != b"-->" {
                i += 1;
            }
            i = (i + 3).min(len);
            continue;
        }

        // Line comments: `//`, `#`, `--`
        if (!hash_comments && !html_comments && b == b'/' && bytes.get(i + 1) == Some(&b'/'))
            || (hash_comments && b == b'#')
            || (sql_comments && b == b'-' && bytes.get(i + 1) == Some(&b'-'))
        {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        // Block comments: `/* ... */` (nested in Rust)
        if !hash_comments && b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            let mut cdepth = 1usize;
            while i + 1 < len && cdepth > 0 {
                if is_rust && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    cdepth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    cdepth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if cdepth > 0 {
                break;
            }
            continue;
        }

        // Rust raw string literals: `r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`
        if is_rust
            && (b == b'r' || ((b == b'b' || b == b'c') && bytes.get(i + 1) == Some(&b'r')))
        {
            let r_pos = if b == b'r' { i } else { i + 1 };
            let prev_is_ident =
                i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            if !prev_is_ident {
                let mut hashes = 0usize;
                let mut j = r_pos + 1;
                while j < len && bytes[j] == b'#' {
                    hashes += 1;
                    j += 1;
                }
                if j < len && bytes[j] == b'"' {
                    j += 1;
                    while j < len {
                        if bytes[j] == b'"' {
                            let mut close_hashes = 0usize;
                            while close_hashes < hashes
                                && bytes.get(j + 1 + close_hashes) == Some(&b'#')
                            {
                                close_hashes += 1;
                            }
                            if close_hashes == hashes {
                                j += 1 + hashes;
                                break;
                            }
                        }
                        j += 1;
                    }
                    i = j;
                    continue;
                }
            }
        }

        // Python triple-quoted strings: `"""..."""` or `'''...'''`
        if is_python
            && (b == b'"' || b == b'\'')
            && bytes.get(i + 1) == Some(&b)
            && bytes.get(i + 2) == Some(&b)
        {
            let q = b;
            i += 3;
            let mut closed = false;
            while i + 2 < len {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == q && bytes[i + 1] == q && bytes[i + 2] == q {
                    i += 3;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                break;
            }
            continue;
        }

        // Rust char literal vs lifetime `'a` / `'static`
        if is_rust && b == b'\'' {
            if bytes.get(i + 1) == Some(&b'\\') {
                if bytes.get(i + 2).is_some_and(|&c| c != b'\n') {
                    let mut j = i + 3;
                    let limit = (i + 14).min(len);
                    let mut closed = None;
                    while j < limit && bytes[j] != b'\n' {
                        if bytes[j] == b'\'' {
                            closed = Some(j + 1);
                            break;
                        }
                        j += 1;
                    }
                    if let Some(next_i) = closed {
                        i = next_i;
                        continue;
                    }
                }
                i += 2;
                continue;
            } else if i + 1 < len
                && window_text.is_char_boundary(i + 1)
                && let Some(ch) = window_text[i + 1..].chars().next()
                && ch != '\n'
                && ch != '\''
            {
                let after_ch = i + 1 + ch.len_utf8();
                if bytes.get(after_ch) == Some(&b'\'') {
                    i = after_ch + 1;
                    continue;
                }
            }
            // Rust lifetime (`'a`, `'static`, `'_`) — not a string
            i += 1;
            continue;
        }

        // Standard quoted strings (`"..."`, `'...'`, `` `...` ``)
        if b == b'"' || b == b'\'' || (!is_rust && b == b'`') {
            let q = b;
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if q != b'`' && bytes[i] == b'\n' {
                    i += 1;
                    break;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }

        if matches!(b, b'(' | b')' | b'[' | b']' | b'{' | b'}') {
            out.push((win_start_byte + i, b));
        }
        i += 1;
    }

    out
}

fn line_aligned_window(buf: &TextBuffer, pivot_byte: usize) -> (usize, usize) {
    let raw_start = pivot_byte.saturating_sub(MAX_BRACKET_SCAN_BYTES);
    let start_line = buf.byte_to_line_col(raw_start).0;
    let win_start = buf.line_col_to_byte(start_line, 0);

    let raw_end = (pivot_byte + MAX_BRACKET_SCAN_BYTES).min(buf.len_bytes());
    let end_line = buf.byte_to_line_col(raw_end).0;
    let win_end = buf
        .line_byte_range(end_line)
        .map(|r| r.end)
        .unwrap_or(raw_end)
        .max(win_start);
    (win_start, win_end)
}

/// Internal lookup returning `(origin_byte, matched_byte, open_byte, close_byte)`.
fn find_bracket_match_detail(
    buf: &TextBuffer,
    caret_byte: usize,
) -> Option<(usize, usize, usize, usize)> {
    if buf.is_empty() {
        return None;
    }
    let clamped = buf.clamp_char_boundary(caret_byte);
    let mut candidates = Vec::with_capacity(2);
    if let Some(c) = char_at_byte(buf, clamped)
        && is_bracket(c)
    {
        candidates.push(clamped);
    }
    if let Some(p) = char_before_byte(buf, clamped)
        && is_bracket(p)
    {
        candidates.push(clamped - p.len_utf8());
    }
    if candidates.is_empty() {
        return None;
    }

    let (win_start, win_end) = line_aligned_window(buf, clamped);
    let window_text = buf.slice_bytes(win_start..win_end);
    let brackets = scan_code_brackets_in_window(
        &window_text,
        win_start,
        buf.language_id(),
        &buf.resource().path,
    );
    if brackets.is_empty() {
        return None;
    }

    for cand in candidates {
        let Ok(idx) = brackets.binary_search_by_key(&cand, |&(pos, _)| pos) else {
            continue;
        };
        let (origin_byte, bracket) = brackets[idx];
        match bracket {
            b'(' | b'[' | b'{' => {
                let target_close = match bracket {
                    b'(' => b')',
                    b'[' => b']',
                    _ => b'}',
                };
                let mut depth = 0usize;
                for &(pos, b) in &brackets[idx..] {
                    if b == bracket {
                        depth += 1;
                    } else if b == target_close {
                        depth = depth.saturating_sub(1);
                        if depth == 0 {
                            return Some((origin_byte, pos, origin_byte, pos));
                        }
                    }
                }
            }
            b')' | b']' | b'}' => {
                let target_open = match bracket {
                    b')' => b'(',
                    b']' => b'[',
                    _ => b'{',
                };
                let mut depth = 0usize;
                for &(pos, b) in brackets[..=idx].iter().rev() {
                    if b == bracket {
                        depth += 1;
                    } else if b == target_open {
                        depth = depth.saturating_sub(1);
                        if depth == 0 {
                            return Some((origin_byte, pos, pos, origin_byte));
                        }
                    }
                }
            }
            _ => {}
        }
    }
    None
}

/// Finds the opposing matching bracket byte offset adjacent to `caret_byte`, skipping comments
/// and string/char/raw/template literals.
pub(super) fn matching_bracket_syntax_aware(buf: &TextBuffer, caret_byte: usize) -> Option<usize> {
    find_bracket_match_detail(buf, caret_byte).map(|(_, matched, _, _)| matched)
}

/// Finds the matching `(open_byte, close_byte)` bracket pair adjacent to `caret_byte`,
/// skipping comments and string/char/raw/template literals.
pub(super) fn matching_bracket_pair(buf: &TextBuffer, caret_byte: usize) -> Option<(usize, usize)> {
    find_bracket_match_detail(buf, caret_byte).map(|(_, _, open, close)| (open, close))
}

/// Computes the target byte offset for VS Code's Jump to Matching Bracket (`⇧⌘\`):
/// - When adjacent to a bracket pair `(open, close)`: toggles cleanly between `open` and `close`
///   (including empty pairs `{}` / `()` / `[]` where `close == open + 1`).
/// - When inside a block/expression (not adjacent to a bracket): jumps to the closing bracket of
///   the innermost enclosing bracket pair.
pub(super) fn jump_matching_bracket_target(buf: &TextBuffer, caret_byte: usize) -> Option<usize> {
    let cb = buf.clamp_char_boundary(caret_byte);
    if let Some((open, close)) = matching_bracket_pair(buf, cb) {
        return if cb == open {
            Some(close)
        } else if cb == close || cb == close + 1 {
            Some(open)
        } else {
            Some(close)
        };
    }

    let (win_start, win_end) = line_aligned_window(buf, cb);
    let window_text = buf.slice_bytes(win_start..win_end);
    let brackets = scan_code_brackets_in_window(
        &window_text,
        win_start,
        buf.language_id(),
        &buf.resource().path,
    );
    let mut stack: Vec<(usize, u8)> = Vec::new();
    for &(pos, b) in &brackets {
        match b {
            b'(' | b'[' | b'{' => stack.push((pos, b)),
            b')' | b']' | b'}' => {
                let expected_open = match b {
                    b')' => b'(',
                    b']' => b'[',
                    _ => b'{',
                };
                if let Some(match_idx) = stack.iter().rposition(|&(_, ob)| ob == expected_open) {
                    let (open_pos, _) = stack[match_idx];
                    stack.truncate(match_idx);
                    if open_pos < cb && cb <= pos {
                        return Some(pos);
                    }
                }
            }
            _ => {}
        }
    }
    None
}
