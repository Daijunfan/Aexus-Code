//! Pure editor navigation, link detection, auto-closing pairs, word selection, and language helpers.

use std::ops::Range;
use std::path::{Path, PathBuf};

use aexus_doc::TextBuffer;

use crate::ui_utils::clamp_char_boundary;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum EditorLinkTarget {
    Url(String),
    LocalFile {
        path: PathBuf,
        line: Option<usize>,
        col: Option<usize>,
    },
}

/// Detects an `http://` / `https://` URL or resolvable local file path (optionally with
/// `:line` or `:line:col` suffix) at `byte_offset` in `buf`.
pub(super) fn detect_link_at_byte(
    buf: &TextBuffer,
    byte_offset: usize,
    workspace_root: Option<&Path>,
) -> Option<(Range<usize>, EditorLinkTarget)> {
    let clamped = buf.clamp_char_boundary(byte_offset);
    let (line, _) = buf.byte_to_line_col(clamped);
    let line_text = buf.line_text(line)?;
    let line_start = buf.line_byte_range(line)?.start;
    if line_text.is_empty() {
        return None;
    }
    let rel = clamped.saturating_sub(line_start).min(line_text.len());

    let mut scan = 0usize;
    while scan < line_text.len() {
        let rest = &line_text[scan..];
        let off = match (rest.find("http://"), rest.find("https://")) {
            (Some(a), Some(b)) => a.min(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => break,
        };
        let url_start = scan + off;
        let mut url_end = url_start;
        for (i, ch) in line_text[url_start..].char_indices() {
            if ch.is_whitespace() || matches!(ch, '"' | '\'' | '`' | '<' | '>') {
                break;
            }
            url_end = url_start + i + ch.len_utf8();
        }
        while url_end > url_start {
            let last = line_text[url_start..url_end].chars().next_back().unwrap();
            if matches!(last, '.' | ',' | ';' | ':' | '!' | '?' | ')' | ']' | '}') {
                url_end -= last.len_utf8();
            } else {
                break;
            }
        }
        if rel >= url_start && rel <= url_end && url_end > url_start + 8 {
            let url = line_text[url_start..url_end].to_owned();
            return Some((
                (line_start + url_start)..(line_start + url_end),
                EditorLinkTarget::Url(url),
            ));
        }
        scan = url_end.max(url_start + 1);
    }

    let is_delim = |c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '"' | '\'' | '`' | '<' | '>' | '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';'
            )
    };
    let mut tok_start = rel;
    for (i, ch) in line_text[..rel].char_indices().rev() {
        if is_delim(ch) {
            break;
        }
        tok_start = i;
    }
    let mut tok_end = rel;
    for (i, ch) in line_text[rel..].char_indices() {
        if is_delim(ch) {
            break;
        }
        tok_end = rel + i + ch.len_utf8();
    }
    if tok_end <= tok_start {
        return None;
    }
    let raw_tok = &line_text[tok_start..tok_end];
    if !raw_tok.contains('/') && !raw_tok.contains('.') {
        return None;
    }

    let mut path_part = raw_tok;
    let mut parsed_line: Option<usize> = None;
    let mut parsed_col: Option<usize> = None;
    if let Some((before, last_num)) = path_part.rsplit_once(':')
        && let Ok(n1) = last_num.parse::<usize>()
    {
        if let Some((before2, mid_num)) = before.rsplit_once(':')
            && let Ok(n2) = mid_num.parse::<usize>()
        {
            path_part = before2;
            parsed_line = Some(n2);
            parsed_col = Some(n1);
        } else {
            path_part = before;
            parsed_line = Some(n1);
        }
    }

    let candidate = Path::new(path_part);
    let mut resolved: Option<PathBuf> = None;
    if candidate.is_absolute() && candidate.is_file() {
        resolved = Some(candidate.to_path_buf());
    } else {
        if let Some(doc_parent) = Path::new(&buf.resource().path).parent() {
            let p = doc_parent.join(candidate);
            if p.is_file() {
                resolved = Some(p);
            }
        }
        if resolved.is_none()
            && let Some(ws) = workspace_root
        {
            let p = ws.join(candidate);
            if p.is_file() {
                resolved = Some(p);
            }
        }
    }

    resolved.map(|path| {
        (
            (line_start + tok_start)..(line_start + tok_end),
            EditorLinkTarget::LocalFile {
                path,
                line: parsed_line,
                col: parsed_col,
            },
        )
    })
}

pub(super) fn smart_home_target(buf: &TextBuffer, caret_byte: usize) -> usize {
    let (line, _) = buf.byte_to_line_col(caret_byte);
    let line_start = buf.line_col_to_byte(line, 0);
    let line_text = buf.line_text(line).unwrap_or_default();
    let ws_bytes = line_text.len() - line_text.trim_start_matches([' ', '\t']).len();
    let first_non_ws = line_start + ws_bytes;
    if caret_byte == first_non_ws && caret_byte != line_start {
        line_start
    } else {
        first_non_ws
    }
}

#[inline]
pub(super) fn matching_closing_pair(open: char) -> Option<char> {
    match open {
        '(' => Some(')'),
        '[' => Some(']'),
        '{' => Some('}'),
        '"' => Some('"'),
        '\'' => Some('\''),
        '`' => Some('`'),
        _ => None,
    }
}

#[inline]
pub(super) fn is_closing_pair_char(ch: char) -> bool {
    matches!(ch, ')' | ']' | '}' | '"' | '\'' | '`')
}

#[inline]
pub(super) fn is_symmetric_quote(ch: char) -> bool {
    matches!(ch, '"' | '\'' | '`')
}

pub(super) fn char_at_byte(buf: &TextBuffer, byte_offset: usize) -> Option<char> {
    if byte_offset >= buf.len_bytes() {
        return None;
    }
    let ch_idx = buf.rope().byte_to_char(byte_offset);
    (ch_idx < buf.len_chars()).then(|| buf.rope().char(ch_idx))
}

pub(super) fn char_before_byte(buf: &TextBuffer, byte_offset: usize) -> Option<char> {
    if byte_offset == 0 || byte_offset > buf.len_bytes() {
        return None;
    }
    let ch_idx = buf.rope().byte_to_char(byte_offset);
    (ch_idx > 0).then(|| buf.rope().char(ch_idx - 1))
}

pub(super) fn should_auto_close_at(buf: &TextBuffer, caret_byte: usize, open_ch: char) -> bool {
    if char_at_byte(buf, caret_byte).is_some_and(|c| c.is_alphanumeric() || c == '_') {
        return false;
    }
    if is_symmetric_quote(open_ch)
        && char_before_byte(buf, caret_byte)
            .is_some_and(|p| p.is_alphanumeric() || p == '_' || p == '\\')
    {
        return false;
    }
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CharClass {
    AsciiIdent,
    Cjk,
    Whitespace,
    Punct,
}

#[inline]
fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0xFF66..=0xFF9F
            | 0x20000..=0x2EBFF
            | 0x30000..=0x323AF
    )
}

#[inline]
fn classify_char(c: char) -> CharClass {
    if c.is_whitespace() {
        CharClass::Whitespace
    } else if is_cjk_char(c) {
        CharClass::Cjk
    } else if c.is_alphanumeric() || c == '_' || c == '$' {
        CharClass::AsciiIdent
    } else {
        CharClass::Punct
    }
}

pub(super) fn word_range_at(buf: &TextBuffer, byte_offset: usize) -> Range<usize> {
    let clamped = buf.clamp_char_boundary(byte_offset);
    let (line, _) = buf.byte_to_line_col(clamped);
    let line_text = buf.line_text(line).unwrap_or_default();
    let line_start = buf.line_byte_range(line).map(|r| r.start).unwrap_or(0);
    if line_text.is_empty() {
        return clamped..clamped;
    }
    let rel = clamp_char_boundary(&line_text, clamped.saturating_sub(line_start));
    let is_word_like = |c: char| matches!(classify_char(c), CharClass::AsciiIdent | CharClass::Cjk);

    let pivot =
        if rel < line_text.len() && line_text[rel..].chars().next().is_some_and(is_word_like) {
            rel
        } else if rel > 0
            && line_text[..rel]
                .chars()
                .next_back()
                .is_some_and(is_word_like)
        {
            line_text[..rel]
                .char_indices()
                .next_back()
                .map(|(i, _)| i)
                .unwrap_or(0)
        } else if rel < line_text.len() {
            rel
        } else {
            line_text
                .char_indices()
                .next_back()
                .map(|(i, _)| i)
                .unwrap_or(0)
        };
    let Some(pivot_ch) = line_text[pivot..].chars().next() else {
        return clamped..clamped;
    };
    let target_class = classify_char(pivot_ch);

    let mut start = pivot;
    for (idx, ch) in line_text[..pivot].char_indices().rev() {
        if classify_char(ch) == target_class {
            start = idx;
        } else {
            break;
        }
    }
    let mut end = pivot + pivot_ch.len_utf8();
    for (rel_idx, ch) in line_text[end..].char_indices() {
        if classify_char(ch) == target_class {
            end = pivot + pivot_ch.len_utf8() + rel_idx + ch.len_utf8();
        } else {
            break;
        }
    }
    (line_start + start)..(line_start + end)
}

pub(super) fn leading_indent_before(buf: &TextBuffer, byte_offset: usize) -> String {
    let clamped = buf.clamp_char_boundary(byte_offset);
    let (line, _) = buf.byte_to_line_col(clamped);
    let line_text = buf.line_text(line).unwrap_or_default();
    let line_start = buf.line_byte_range(line).map(|r| r.start).unwrap_or(0);
    let rel = clamp_char_boundary(&line_text, clamped.saturating_sub(line_start));
    line_text[..rel]
        .chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .collect()
}

pub(super) fn parse_line_col_query(raw: &str) -> Option<(usize, usize)> {
    let trimmed = raw.trim().trim_start_matches(':');
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed.split(':');
    let line = parts.next()?.trim().parse::<usize>().ok()?.max(1);
    let col = parts
        .next()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(1)
        .max(1);
    Some((line, col))
}

pub(super) fn display_language_name(lang_id: Option<&str>, file_path: &str) -> String {
    if let Some(id) = lang_id
        && !id.is_empty()
        && id != "plain"
    {
        return match id {
            "rust" => "Rust",
            "typescript" => "TypeScript",
            "tsx" => "TypeScript JSX",
            "javascript" => "JavaScript",
            "jsx" => "JavaScript JSX",
            "python" => "Python",
            "json" => "JSON",
            "toml" => "TOML",
            "markdown" => "Markdown",
            "yaml" => "YAML",
            "html" => "HTML",
            "xml" => "XML",
            "css" => "CSS",
            "bash" | "shell" | "sh" => "Shell Script",
            "dockerfile" => "Dockerfile",
            "makefile" => "Makefile",
            "ignore" => "Ignore",
            "swift" => "Swift",
            "c" => "C",
            "cpp" => "C++",
            "go" => "Go",
            "java" => "Java",
            "kotlin" => "Kotlin",
            "csharp" => "C#",
            "zig" => "Zig",
            "dart" => "Dart",
            "sql" => "SQL",
            other => other,
        }
        .to_owned();
    }

    let path = Path::new(file_path);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match file_name.as_str() {
        ".gitignore" | ".dockerignore" | ".npmignore" | ".eslintignore" => {
            return "Ignore".to_owned();
        }
        "dockerfile" => return "Dockerfile".to_owned(),
        "makefile" => return "Makefile".to_owned(),
        _ => {}
    }
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "rs" => "Rust",
        "ts" | "mts" | "cts" => "TypeScript",
        "tsx" => "TypeScript JSX",
        "js" | "mjs" | "cjs" => "JavaScript",
        "jsx" => "JavaScript JSX",
        "py" | "pyi" => "Python",
        "json" | "jsonc" => "JSON",
        "toml" => "TOML",
        "md" | "markdown" => "Markdown",
        "yaml" | "yml" => "YAML",
        "html" | "htm" => "HTML",
        "xml" | "svg" | "plist" => "XML",
        "css" | "scss" | "less" => "CSS",
        "sh" | "bash" | "zsh" => "Shell Script",
        "swift" => "Swift",
        "c" | "h" => "C",
        "cpp" | "cc" | "hpp" => "C++",
        "go" => "Go",
        "java" => "Java",
        "kt" => "Kotlin",
        "sql" => "SQL",
        _ => "Plain Text",
    }
    .to_owned()
}
