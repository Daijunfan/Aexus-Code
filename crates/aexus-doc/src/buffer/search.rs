//! Streaming, zero-full-copy `ropey::Rope` text search (fixes PERF-02).
//!
//! Supports literal, case-insensitive (ASCII + Unicode/CJK), whole-word (CJK-aware),
//! and linear-time `grep-regex` searches directly over `Rope` lines/chunks without
//! ever copying an entire document into a contiguous `String`.

use std::ops::Range;

use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use ropey::Rope;

use crate::error::DocError;

use super::nav::{WordCharClass, classify_word_char};

/// Chunk window size (64 KiB) for multi-line regex streaming over large `Rope`s.
const MULTILINE_REGEX_WINDOW_BYTES: usize = 64 * 1024;
/// Minimum overlap (16 KiB) preserved across adjacent multi-line regex windows.
const MULTILINE_REGEX_OVERLAP_BYTES: usize = 16 * 1024;

/// Configuration options for streaming Rope search (`find_all_matches`, `find_next`, `find_prev`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FindOptions {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub regex: bool,
    /// Optional upper bound on returned matches (`None` = unlimited).
    pub max_matches: Option<usize>,
}

impl Default for FindOptions {
    fn default() -> Self {
        Self {
            case_sensitive: true,
            whole_word: false,
            regex: false,
            max_matches: None,
        }
    }
}

impl FindOptions {
    pub fn literal() -> Self {
        Self::default()
    }

    pub fn regex() -> Self {
        Self {
            regex: true,
            ..Self::default()
        }
    }

    pub fn case_sensitive(mut self, case_sensitive: bool) -> Self {
        self.case_sensitive = case_sensitive;
        self
    }

    pub fn whole_word(mut self, whole_word: bool) -> Self {
        self.whole_word = whole_word;
        self
    }

    pub fn with_regex(mut self, regex: bool) -> Self {
        self.regex = regex;
        self
    }

    pub fn max_matches(mut self, max_matches: usize) -> Self {
        self.max_matches = Some(max_matches);
        self
    }
}

fn build_regex_matcher(query: &str, case_sensitive: bool) -> Result<RegexMatcher, DocError> {
    let mut builder = RegexMatcherBuilder::new();
    builder.case_insensitive(!case_sensitive);
    builder.multi_line(true);
    builder
        .build(query)
        .map_err(|err| DocError::InvalidSearchPattern(err.to_string()))
}

#[inline]
fn is_multiline_regex(query: &str) -> bool {
    query.contains('\n') || query.contains("\\n") || query.contains("\\r")
}

/// CJK-aware VS Code whole-word boundary check directly on a line slice.
///
/// Only ASCII/Latin identifier runs (`WordCharClass::Ident`) require non-Ident neighbors,
/// so `"Aexus"` matches as a whole word inside `"你好Aexus世界"`, while `"foo"` does not
/// match inside `"foobar"` or `"bar_foo"`.
#[inline]
fn is_word_boundary_in_line(line: &str, range: &Range<usize>) -> bool {
    if range.start >= range.end || range.end > line.len() {
        return false;
    }
    let slice = &line[range.clone()];
    let first_cls = slice.chars().next().map(classify_word_char);
    let last_cls = slice.chars().next_back().map(classify_word_char);

    let before_same = matches!(first_cls, Some(WordCharClass::Ident))
        && line[..range.start]
            .chars()
            .next_back()
            .is_some_and(|c| classify_word_char(c) == WordCharClass::Ident);
    let after_same = matches!(last_cls, Some(WordCharClass::Ident))
        && line[range.end..]
            .chars()
            .next()
            .is_some_and(|c| classify_word_char(c) == WordCharClass::Ident);
    !before_same && !after_same
}

/// CJK-aware whole-word boundary check directly on a `ropey::Rope` in O(log N) with zero allocations.
fn is_word_boundary_in_rope(rope: &Rope, range: &Range<usize>) -> bool {
    let len_bytes = rope.len_bytes();
    if range.start >= range.end || range.end > len_bytes {
        return false;
    }
    let start_ch = rope.byte_to_char(range.start);
    let end_ch = rope.byte_to_char(range.end);
    if start_ch >= end_ch || end_ch > rope.len_chars() {
        return false;
    }

    let first_cls = classify_word_char(rope.char(start_ch));
    let last_cls = classify_word_char(rope.char(end_ch - 1));

    let before_same = first_cls == WordCharClass::Ident
        && start_ch > 0
        && classify_word_char(rope.char(start_ch - 1)) == WordCharClass::Ident;
    let after_same = last_cls == WordCharClass::Ident
        && end_ch < rope.len_chars()
        && classify_word_char(rope.char(end_ch)) == WordCharClass::Ident;
    !before_same && !after_same
}

fn find_literal_in_str(
    haystack: &str,
    needle: &str,
    case_sensitive: bool,
    needle_lower: Option<&str>,
    mut on_match: impl FnMut(Range<usize>) -> bool,
) {
    if needle.is_empty() || haystack.is_empty() {
        return;
    }
    if case_sensitive {
        let mut from = 0usize;
        while let Some(rel) = haystack[from..].find(needle) {
            let s = from + rel;
            let e = s + needle.len();
            if !on_match(s..e) {
                return;
            }
            from = e.max(s + 1);
        }
        return;
    }

    if needle.is_ascii() {
        let hay = haystack.as_bytes();
        let ndl = needle.as_bytes();
        let n_len = ndl.len();
        if n_len > hay.len() {
            return;
        }
        let first = ndl[0];
        let mut i = 0usize;
        while i + n_len <= hay.len() {
            if hay[i].eq_ignore_ascii_case(&first)
                && hay[i..i + n_len].eq_ignore_ascii_case(ndl)
                && haystack.is_char_boundary(i)
                && haystack.is_char_boundary(i + n_len)
            {
                if !on_match(i..(i + n_len)) {
                    return;
                }
                i += n_len;
            } else {
                i += 1;
            }
        }
        return;
    }

    let owned_lower;
    let ndl_lower = match needle_lower {
        Some(s) => s,
        None => {
            owned_lower = needle.to_lowercase();
            &owned_lower
        }
    };
    let mut byte_idx = 0usize;
    while byte_idx < haystack.len() {
        let rest = &haystack[byte_idx..];
        let mut hay_chars = rest.char_indices();
        let mut ndl_iter = ndl_lower.chars().peekable();
        let mut ok = true;
        let mut end_rel = 0usize;
        while ndl_iter.peek().is_some() {
            let Some((ci, hc)) = hay_chars.next() else {
                ok = false;
                break;
            };
            for lc in hc.to_lowercase() {
                if ndl_iter.next() != Some(lc) {
                    ok = false;
                    break;
                }
            }
            if !ok {
                break;
            }
            end_rel = ci + hc.len_utf8();
        }
        if ok && end_rel > 0 {
            if !on_match(byte_idx..(byte_idx + end_rel)) {
                return;
            }
            byte_idx += end_rel;
        } else if let Some(ch) = rest.chars().next() {
            byte_idx += ch.len_utf8();
        } else {
            break;
        }
    }
}

fn with_line_str_trimmed<R>(
    rope: &Rope,
    line_idx: usize,
    scratch: &mut String,
    f: impl FnOnce(&str, usize) -> R,
) -> R {
    let line_start = rope.line_to_byte(line_idx);
    let slice = rope.line(line_idx);
    let mut len = slice.len_bytes();
    if len > 0 && slice.byte(len - 1) == b'\n' {
        len -= 1;
    }
    let trimmed = slice.byte_slice(0..len);
    if let Some(s) = trimmed.as_str() {
        f(s, line_start)
    } else {
        scratch.clear();
        for chunk in trimmed.chunks() {
            scratch.push_str(chunk);
        }
        f(scratch, line_start)
    }
}

fn visit_line_matches(
    line: &str,
    line_start: usize,
    query: &str,
    options: &FindOptions,
    matcher: Option<&RegexMatcher>,
    needle_lower: Option<&str>,
    mut emit: impl FnMut(Range<usize>) -> bool,
) -> bool {
    if line.is_empty() {
        return true;
    }
    if let Some(re) = matcher {
        let mut keep_going = true;
        let _ = re.find_iter(line.as_bytes(), |m| {
            let rel = m.start()..m.end();
            if rel.start < rel.end
                && line.is_char_boundary(rel.start)
                && line.is_char_boundary(rel.end)
                && (!options.whole_word || is_word_boundary_in_line(line, &rel))
            {
                let abs = (line_start + rel.start)..(line_start + rel.end);
                if !emit(abs) {
                    keep_going = false;
                    return false;
                }
            }
            true
        });
        keep_going
    } else {
        let mut keep_going = true;
        find_literal_in_str(line, query, options.case_sensitive, needle_lower, |rel| {
            if !options.whole_word || is_word_boundary_in_line(line, &rel) {
                let abs = (line_start + rel.start)..(line_start + rel.end);
                if !emit(abs) {
                    keep_going = false;
                    return false;
                }
            }
            true
        });
        keep_going
    }
}

fn find_multiline_literal_in_rope(
    rope: &Rope,
    query: &str,
    options: &FindOptions,
    needle_lower: Option<&str>,
    mut emit: impl FnMut(Range<usize>) -> bool,
) {
    let keep_tail = if options.case_sensitive || query.is_ascii() {
        query.len().saturating_sub(1)
    } else {
        query.chars().count().saturating_mul(4)
    };
    let mut win = String::with_capacity(keep_tail + 4096);
    let mut win_base = 0usize;
    let mut last_emitted_end = 0usize;

    for chunk in rope.chunks() {
        win.push_str(chunk);
        if win.len() <= keep_tail {
            continue;
        }
        let mut stop = false;
        let mut flush_to = win.len().saturating_sub(keep_tail);
        while flush_to > 0 && !win.is_char_boundary(flush_to) {
            flush_to -= 1;
        }
        find_literal_in_str(&win, query, options.case_sensitive, needle_lower, |rel| {
            let abs_s = win_base + rel.start;
            let abs_e = win_base + rel.end;
            if abs_s < last_emitted_end {
                return true;
            }
            // Wait for more bytes if a match could still be affected right at flush boundary
            if rel.end > flush_to && !options.whole_word {
                // Still safe to emit since rel.end <= win.len() and literal match is complete
            }
            if !options.whole_word || is_word_boundary_in_rope(rope, &(abs_s..abs_e)) {
                last_emitted_end = abs_e;
                if !emit(abs_s..abs_e) {
                    stop = true;
                    return false;
                }
            }
            true
        });
        if stop {
            return;
        }
        // Never discard bytes before `last_emitted_end` if a match spanned past `flush_to`
        let consumed = last_emitted_end.saturating_sub(win_base).max(flush_to);
        let mut drop_len = consumed.min(win.len());
        while drop_len > 0 && !win.is_char_boundary(drop_len) {
            drop_len -= 1;
        }
        if drop_len > 0 {
            win.drain(..drop_len);
            win_base += drop_len;
        }
    }

    if !win.is_empty() {
        find_literal_in_str(&win, query, options.case_sensitive, needle_lower, |rel| {
            let abs_s = win_base + rel.start;
            let abs_e = win_base + rel.end;
            if abs_s < last_emitted_end {
                return true;
            }
            if !options.whole_word || is_word_boundary_in_rope(rope, &(abs_s..abs_e)) {
                last_emitted_end = abs_e;
                if !emit(abs_s..abs_e) {
                    return false;
                }
            }
            true
        });
    }
}

fn find_multiline_regex_in_rope(
    rope: &Rope,
    matcher: &RegexMatcher,
    options: &FindOptions,
    mut emit: impl FnMut(Range<usize>) -> bool,
) {
    let total_bytes = rope.len_bytes();
    let total_lines = rope.len_lines();
    let mut win_start = 0usize;
    let mut last_emitted_end = 0usize;
    let mut win_buf = String::new();

    while win_start < total_bytes {
        let raw_end = (win_start + MULTILINE_REGEX_WINDOW_BYTES).min(total_bytes);
        let win_end = if raw_end >= total_bytes {
            total_bytes
        } else {
            let end_line = rope.byte_to_line(raw_end);
            if end_line + 1 < total_lines {
                rope.line_to_byte(end_line + 1)
            } else {
                total_bytes
            }
        };

        win_buf.clear();
        for chunk in rope.byte_slice(win_start..win_end).chunks() {
            win_buf.push_str(chunk);
        }

        let mut stopped = false;
        let _ = matcher.find_iter(win_buf.as_bytes(), |m| {
            if m.start() < m.end()
                && win_buf.is_char_boundary(m.start())
                && win_buf.is_char_boundary(m.end())
            {
                let abs_s = win_start + m.start();
                let abs_e = win_start + m.end();
                if abs_s >= last_emitted_end
                    && (!options.whole_word || is_word_boundary_in_rope(rope, &(abs_s..abs_e)))
                {
                    last_emitted_end = abs_e;
                    if !emit(abs_s..abs_e) {
                        stopped = true;
                        return false;
                    }
                }
            }
            true
        });
        if stopped || win_end >= total_bytes {
            break;
        }

        // Advance window preserving a line-aligned overlap tail
        let raw_next = win_end.saturating_sub(MULTILINE_REGEX_OVERLAP_BYTES);
        let next_line = rope.byte_to_line(raw_next);
        let next_start = rope.line_to_byte(next_line);
        win_start = if next_start > win_start {
            next_start
        } else {
            win_end
        };
    }
}

/// Streaming, zero-full-copy search returning all matching UTF-8 byte ranges in `rope`.
pub fn find_all_matches_in_rope(
    rope: &Rope,
    query: &str,
    options: &FindOptions,
) -> Result<Vec<Range<usize>>, DocError> {
    if query.is_empty() || rope.len_bytes() == 0 || options.max_matches == Some(0) {
        return Ok(Vec::new());
    }

    let limit = options.max_matches.unwrap_or(usize::MAX);
    let mut out = Vec::new();

    if options.regex {
        let matcher = build_regex_matcher(query, options.case_sensitive)?;
        if is_multiline_regex(query) {
            find_multiline_regex_in_rope(rope, &matcher, options, |r| {
                out.push(r);
                out.len() < limit
            });
            return Ok(out);
        }
        let mut scratch = String::new();
        for line_idx in 0..rope.len_lines() {
            let keep_going = with_line_str_trimmed(rope, line_idx, &mut scratch, |line, start| {
                visit_line_matches(line, start, query, options, Some(&matcher), None, |r| {
                    out.push(r);
                    out.len() < limit
                })
            });
            if !keep_going {
                break;
            }
        }
        return Ok(out);
    }

    let needle_lower = (!options.case_sensitive && !query.is_ascii()).then(|| query.to_lowercase());
    if query.contains('\n') {
        find_multiline_literal_in_rope(rope, query, options, needle_lower.as_deref(), |r| {
            out.push(r);
            out.len() < limit
        });
        return Ok(out);
    }

    let mut scratch = String::new();
    for line_idx in 0..rope.len_lines() {
        let keep_going = with_line_str_trimmed(rope, line_idx, &mut scratch, |line, start| {
            visit_line_matches(
                line,
                start,
                query,
                options,
                None,
                needle_lower.as_deref(),
                |r| {
                    out.push(r);
                    out.len() < limit
                },
            )
        });
        if !keep_going {
            break;
        }
    }
    Ok(out)
}

/// Streaming forward search starting at `from_byte` (optionally wrapping to byte `0`).
/// Stops immediately at the first match without scanning the rest of the document.
pub fn find_next_in_rope(
    rope: &Rope,
    query: &str,
    from_byte: usize,
    options: &FindOptions,
    wrap: bool,
) -> Result<Option<Range<usize>>, DocError> {
    if query.is_empty() || rope.len_bytes() == 0 {
        return Ok(None);
    }
    let from = from_byte.min(rope.len_bytes());
    let multiline = if options.regex {
        is_multiline_regex(query)
    } else {
        query.contains('\n')
    };

    if multiline {
        let mut first_before: Option<Range<usize>> = None;
        let mut found: Option<Range<usize>> = None;
        if options.regex {
            let matcher = build_regex_matcher(query, options.case_sensitive)?;
            find_multiline_regex_in_rope(rope, &matcher, options, |r| {
                if r.start >= from {
                    found = Some(r);
                    false
                } else {
                    if wrap && first_before.is_none() {
                        first_before = Some(r);
                    }
                    true
                }
            });
        } else {
            let needle_lower =
                (!options.case_sensitive && !query.is_ascii()).then(|| query.to_lowercase());
            find_multiline_literal_in_rope(rope, query, options, needle_lower.as_deref(), |r| {
                if r.start >= from {
                    found = Some(r);
                    false
                } else {
                    if wrap && first_before.is_none() {
                        first_before = Some(r);
                    }
                    true
                }
            });
        }
        return Ok(found.or(if wrap { first_before } else { None }));
    }

    let matcher = if options.regex {
        Some(build_regex_matcher(query, options.case_sensitive)?)
    } else {
        None
    };
    let needle_lower = (!options.regex && !options.case_sensitive && !query.is_ascii())
        .then(|| query.to_lowercase());

    let total_lines = rope.len_lines();
    let start_line = rope.byte_to_line(from);
    let mut scratch = String::new();

    for line_idx in start_line..total_lines {
        let mut hit = None;
        with_line_str_trimmed(rope, line_idx, &mut scratch, |line, start| {
            visit_line_matches(
                line,
                start,
                query,
                options,
                matcher.as_ref(),
                needle_lower.as_deref(),
                |r| {
                    if r.start >= from {
                        hit = Some(r);
                        false
                    } else {
                        true
                    }
                },
            );
        });
        if hit.is_some() {
            return Ok(hit);
        }
    }

    if wrap {
        for line_idx in 0..=start_line.min(total_lines.saturating_sub(1)) {
            let mut hit = None;
            with_line_str_trimmed(rope, line_idx, &mut scratch, |line, start| {
                visit_line_matches(
                    line,
                    start,
                    query,
                    options,
                    matcher.as_ref(),
                    needle_lower.as_deref(),
                    |r| {
                        if r.start < from {
                            hit = Some(r);
                            false
                        } else {
                            false
                        }
                    },
                );
            });
            if hit.is_some() {
                return Ok(hit);
            }
        }
    }

    Ok(None)
}

/// Streaming backward search finding the closest match starting strictly before `before_byte`
/// (optionally wrapping to the end of the document).
pub fn find_prev_in_rope(
    rope: &Rope,
    query: &str,
    before_byte: usize,
    options: &FindOptions,
    wrap: bool,
) -> Result<Option<Range<usize>>, DocError> {
    if query.is_empty() || rope.len_bytes() == 0 {
        return Ok(None);
    }
    let before = before_byte.min(rope.len_bytes());
    let multiline = if options.regex {
        is_multiline_regex(query)
    } else {
        query.contains('\n')
    };

    if multiline {
        let all = find_all_matches_in_rope(rope, query, options)?;
        if let Some(prev) = all.iter().rev().find(|r| r.start < before) {
            return Ok(Some(prev.clone()));
        }
        return Ok(if wrap { all.into_iter().last() } else { None });
    }

    let matcher = if options.regex {
        Some(build_regex_matcher(query, options.case_sensitive)?)
    } else {
        None
    };
    let needle_lower = (!options.regex && !options.case_sensitive && !query.is_ascii())
        .then(|| query.to_lowercase());

    let total_lines = rope.len_lines();
    let start_line = rope.byte_to_line(before).min(total_lines.saturating_sub(1));
    let mut scratch = String::new();

    for line_idx in (0..=start_line).rev() {
        let mut best: Option<Range<usize>> = None;
        with_line_str_trimmed(rope, line_idx, &mut scratch, |line, start| {
            visit_line_matches(
                line,
                start,
                query,
                options,
                matcher.as_ref(),
                needle_lower.as_deref(),
                |r| {
                    if r.start < before {
                        best = Some(r);
                        true
                    } else {
                        false
                    }
                },
            );
        });
        if best.is_some() {
            return Ok(best);
        }
    }

    if wrap {
        for line_idx in (start_line..total_lines).rev() {
            let mut best: Option<Range<usize>> = None;
            with_line_str_trimmed(rope, line_idx, &mut scratch, |line, start| {
                visit_line_matches(
                    line,
                    start,
                    query,
                    options,
                    matcher.as_ref(),
                    needle_lower.as_deref(),
                    |r| {
                        best = Some(r);
                        true
                    },
                );
            });
            if best.is_some() {
                return Ok(best);
            }
        }
    }

    Ok(None)
}
