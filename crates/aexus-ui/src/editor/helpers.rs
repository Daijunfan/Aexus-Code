//! Pure text, comment, indentation, word-boundary, auto-closing pair, link-detection,
//! and scroll-math helpers for the refactored GPUI code editor.
//!
//! Zero GPUI painting state, zero `buf.text()` allocations, zero duplicate bracket/regex
//! engines (delegates bracket matching and streaming search to `aexus-doc`).

use std::ops::Range;
use std::path::Path;

use aexus_doc::TextBuffer;

use crate::ime::SecondarySelection;
use crate::ui_utils::clamp_char_boundary;

pub(super) use super::helpers_nav::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CommentStyle {
    Line(&'static str),
    Block(&'static str, &'static str),
}

#[derive(Clone, Debug)]
pub(super) struct LineByteTransform {
    pub(super) old_start: usize,
    pub(super) old_end: usize,
    pub(super) new_start: usize,
    pub(super) new_text: String,
    pub(super) head_delta: isize,
}

pub(super) fn comment_style_for_path(lang_id: Option<&str>, file_path: &str) -> CommentStyle {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let fname = Path::new(file_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if matches!(
        lang_id,
        Some(
            "python"
                | "toml"
                | "yaml"
                | "bash"
                | "shell"
                | "sh"
                | "ignore"
                | "dockerfile"
                | "makefile"
        )
    ) || matches!(
        ext.as_str(),
        "py" | "pyi"
            | "toml"
            | "yaml"
            | "yml"
            | "sh"
            | "bash"
            | "zsh"
            | "fish"
            | "env"
            | "ini"
            | "cfg"
            | "gitignore"
            | "ignore"
    ) || matches!(
        fname.as_str(),
        ".gitignore" | ".dockerignore" | "makefile" | "dockerfile" | ".zshrc" | ".bashrc" | ".env"
    ) {
        return CommentStyle::Line("#");
    }
    if lang_id == Some("sql") || ext == "sql" {
        return CommentStyle::Line("--");
    }
    if matches!(lang_id, Some("html" | "xml"))
        || matches!(ext.as_str(), "html" | "htm" | "xml" | "svg" | "plist")
    {
        return CommentStyle::Block("<!--", "-->");
    }
    if lang_id == Some("css") || ext == "css" {
        return CommentStyle::Block("/*", "*/");
    }
    CommentStyle::Line("//")
}

pub(super) fn selected_line_span(buf: &TextBuffer, sel: &Range<usize>) -> (usize, usize) {
    let (start_line, _) = buf.byte_to_line_col(sel.start);
    if sel.is_empty() {
        return (start_line, start_line);
    }
    let (end_line, end_col) = buf.byte_to_line_col(sel.end);
    let inclusive_end = if end_col == 0 && end_line > start_line {
        end_line - 1
    } else {
        end_line
    };
    (start_line, inclusive_end)
}

pub(super) fn collect_merged_line_blocks(
    buf: &TextBuffer,
    primary: &Range<usize>,
    extras: &[SecondarySelection],
) -> Vec<(usize, usize)> {
    let total_lines = buf.len_lines();
    if total_lines == 0 {
        return Vec::new();
    }
    let max_ln = total_lines - 1;
    let mut spans = Vec::with_capacity(1 + extras.len());
    let (ps, pe) = selected_line_span(buf, primary);
    spans.push((ps.min(max_ln), pe.min(max_ln)));
    for sec in extras {
        let (ss, se) = selected_line_span(buf, &sec.range);
        spans.push((ss.min(max_ln), se.min(max_ln)));
    }
    spans.sort_unstable_by_key(|&(s, e)| (s, e));

    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(spans.len());
    for (s, e) in spans {
        if let Some(last) = merged.last_mut()
            && s <= last.1 + 1
        {
            last.1 = last.1.max(e);
        } else {
            merged.push((s, e));
        }
    }
    merged
}

pub(super) fn remap_byte_via_line_transforms(
    pos: usize,
    transforms: &[LineByteTransform],
) -> usize {
    for t in transforms {
        if pos >= t.old_start && pos <= t.old_end {
            let old_col = pos - t.old_start;
            let new_col =
                (old_col as isize + t.head_delta).clamp(0, t.new_text.len() as isize) as usize;
            return t.new_start + clamp_char_boundary(&t.new_text, new_col);
        }
    }
    let mut delta: isize = 0;
    for t in transforms {
        if t.old_end < pos {
            delta += t.new_text.len() as isize - (t.old_end - t.old_start) as isize;
        }
    }
    (pos as isize + delta).max(0) as usize
}

pub(super) fn remap_selection_via_line_transforms(
    sel: &Range<usize>,
    transforms: &[LineByteTransform],
) -> Range<usize> {
    let ns = remap_byte_via_line_transforms(sel.start, transforms);
    let ne = if sel.is_empty() {
        ns
    } else {
        remap_byte_via_line_transforms(sel.end, transforms).max(ns)
    };
    ns..ne
}

pub(super) fn toggle_comment_lines_detailed(
    lines: &[String],
    style: CommentStyle,
) -> Vec<(String, isize)> {
    if lines.is_empty() {
        return Vec::new();
    }
    match style {
        CommentStyle::Line(prefix) => {
            let non_empty: Vec<&String> = lines.iter().filter(|l| !l.trim().is_empty()).collect();
            let all_commented = !non_empty.is_empty()
                && non_empty.iter().all(|l| l.trim_start().starts_with(prefix));

            let mut out = Vec::with_capacity(lines.len());
            if all_commented {
                for line in lines {
                    let ws_bytes = line.len() - line.trim_start().len();
                    let rest = &line[ws_bytes..];
                    if let Some(after_prefix) = rest.strip_prefix(prefix) {
                        let stripped = after_prefix.strip_prefix(' ').unwrap_or(after_prefix);
                        let removed = (rest.len() - stripped.len()) as isize;
                        let mut rebuilt = String::with_capacity(ws_bytes + stripped.len());
                        rebuilt.push_str(&line[..ws_bytes]);
                        rebuilt.push_str(stripped);
                        out.push((rebuilt, -removed));
                    } else {
                        out.push((line.clone(), 0));
                    }
                }
            } else {
                let min_ws = non_empty
                    .iter()
                    .map(|l| l.len() - l.trim_start().len())
                    .min()
                    .unwrap_or(0);
                let token = format!("{prefix} ");
                let added = token.len() as isize;
                for line in lines {
                    if line.trim().is_empty() && non_empty.len() > 1 {
                        out.push((line.clone(), 0));
                    } else {
                        let insert_at = min_ws.min(line.len());
                        let mut rebuilt = String::with_capacity(line.len() + token.len());
                        rebuilt.push_str(&line[..insert_at]);
                        rebuilt.push_str(&token);
                        rebuilt.push_str(&line[insert_at..]);
                        out.push((rebuilt, added));
                    }
                }
            }
            out
        }
        CommentStyle::Block(open, close) => {
            let mut out = Vec::with_capacity(lines.len());
            for line in lines {
                let ws = line.len() - line.trim_start().len();
                let trimmed = line.trim();
                if let Some(inner) = trimmed
                    .strip_prefix(open)
                    .and_then(|s| s.strip_suffix(close))
                {
                    let clean = inner.strip_prefix(' ').unwrap_or(inner);
                    let clean = clean.strip_suffix(' ').unwrap_or(clean);
                    let mut rebuilt = String::with_capacity(ws + clean.len());
                    rebuilt.push_str(&line[..ws]);
                    rebuilt.push_str(clean);
                    let d = -((open.len() + usize::from(inner.starts_with(' '))) as isize);
                    out.push((rebuilt, d));
                } else {
                    let mut rebuilt =
                        String::with_capacity(line.len() + open.len() + close.len() + 2);
                    rebuilt.push_str(&line[..ws]);
                    rebuilt.push_str(open);
                    rebuilt.push(' ');
                    rebuilt.push_str(line[ws..].trim_end());
                    rebuilt.push(' ');
                    rebuilt.push_str(close);
                    out.push((rebuilt, (open.len() + 1) as isize));
                }
            }
            out
        }
    }
}

pub(super) fn indent_or_outdent_lines_detailed(
    lines: &[String],
    outdent: bool,
    indent_spaces: usize,
    use_tabs: bool,
) -> Vec<(String, isize)> {
    let tab_w = indent_spaces.clamp(1, 8);
    let indent_unit: String = if use_tabs {
        "\t".to_owned()
    } else {
        " ".repeat(tab_w)
    };
    let mut out = Vec::with_capacity(lines.len());
    for line in lines {
        if outdent {
            if let Some(stripped) = line.strip_prefix('\t') {
                out.push((stripped.to_owned(), -1));
            } else {
                let leading_spaces = line.bytes().take(tab_w).take_while(|b| *b == b' ').count();
                out.push((
                    line[leading_spaces..].to_owned(),
                    -(leading_spaces as isize),
                ));
            }
        } else if line.is_empty() && lines.len() > 1 {
            out.push((String::new(), 0));
        } else {
            let mut s = String::with_capacity(line.len() + indent_unit.len());
            s.push_str(&indent_unit);
            s.push_str(line);
            out.push((s, indent_unit.len() as isize));
        }
    }
    out
}

/// Converts a continuous vertical pixel scroll offset into `(top_line, sub_y_px)` where
/// `sub_y_px` is strictly in `[0.0, line_h)`.
pub(super) fn smooth_scroll_y_to_line_and_sub(
    y_px: f32,
    total_lines: usize,
    line_h: f32,
) -> (usize, f32) {
    let lh = line_h.max(1.0);
    let max_top = total_lines.saturating_sub(1);
    let max_scroll_y = (max_top as f32) * lh;
    let clamped = y_px.clamp(0.0, max_scroll_y);
    let top_line = (clamped / lh).floor() as usize;
    if top_line >= max_top {
        (max_top, 0.0)
    } else {
        let sub_y = (clamped - (top_line as f32) * lh).clamp(0.0, (lh - 0.001).max(0.0));
        (top_line, sub_y)
    }
}

/// Pixel-exact vertical hit-testing accounting for sub-line smooth scroll offset `sub_y_px`.
pub(super) fn hit_test_line_with_sub_y(
    rel_y: f32,
    top_line: usize,
    sub_y_px: f32,
    line_h: f32,
    total_lines: usize,
) -> usize {
    let lh = line_h.max(1.0);
    let line_offset = ((rel_y + sub_y_px).max(0.0) / lh).floor() as usize;
    (top_line + line_offset).min(total_lines.saturating_sub(1))
}

/// Computes the minimal vertical pixel scroll adjustment so `caret_line` is fully visible.
pub(super) fn ensure_line_visible_scroll_y(
    cur_scroll_y: f32,
    caret_line: usize,
    total_lines: usize,
    viewport_h: f32,
    line_h: f32,
) -> f32 {
    let lh = line_h.max(1.0);
    let max_scroll_y = (total_lines.saturating_sub(1) as f32) * lh;
    let caret_top = (caret_line as f32) * lh;
    let caret_bot = caret_top + lh;
    if caret_top < cur_scroll_y {
        caret_top.clamp(0.0, max_scroll_y)
    } else if caret_bot > cur_scroll_y + viewport_h {
        (caret_bot - viewport_h).clamp(0.0, max_scroll_y)
    } else {
        cur_scroll_y.clamp(0.0, max_scroll_y)
    }
}

/// Merges a double-click (word) or triple-click (line) anchor span with the span under the
/// current drag cursor, returning `(merged_range, is_reversed)`.
pub(super) fn merge_drag_span(anchor: Range<usize>, current: Range<usize>) -> (Range<usize>, bool) {
    if current.start < anchor.start {
        (current.start..anchor.end, true)
    } else if current.end > anchor.end {
        (anchor.start..current.end, false)
    } else {
        (anchor, false)
    }
}

/// Inspects the first ~120 lines of `buf` to auto-detect `(indent_spaces, indent_use_tabs)`.
pub(super) fn detect_doc_indentation(buf: &TextBuffer) -> (u8, bool) {
    let sample_lines = buf.len_lines().min(120);
    let mut tab_lines = 0usize;
    let mut space_lines = 0usize;
    let mut two_votes = 0usize;
    let mut four_votes = 0usize;
    let mut prev_spaces: Option<usize> = None;

    for ln in 0..sample_lines {
        let Some(text) = buf.line_text(ln) else {
            continue;
        };
        if text.trim().is_empty() {
            continue;
        }
        if text.trim_start().starts_with('*') {
            continue;
        }
        if text.starts_with('\t') {
            tab_lines += 1;
            prev_spaces = None;
        } else if text.starts_with(' ') {
            let n = text.bytes().take_while(|&b| b == b' ').count();
            space_lines += 1;
            if n % 4 == 2 {
                two_votes += 2;
            } else if n >= 4 && n % 4 == 0 {
                four_votes += 1;
            }
            if let Some(prev) = prev_spaces {
                let diff = n.abs_diff(prev);
                if diff == 2 {
                    two_votes += 2;
                } else if diff == 4 {
                    four_votes += 2;
                }
            }
            prev_spaces = Some(n);
        } else {
            prev_spaces = Some(0);
        }
    }

    if tab_lines > space_lines && tab_lines >= 2 {
        (4, true)
    } else if two_votes > 0 && two_votes >= four_votes {
        (2, false)
    } else {
        (4, false)
    }
}
