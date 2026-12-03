//! Unified single-pass O(N) lexical syntax highlighter.
//!
//! Powers both background multi-line lexical highlighting for config/systems files
//! (TOML, YAML, Shell, CSS, HTML/XML, Swift, C/C++/Go/Java/Kotlin/C#/Zig/Dart, SQL, GitIgnore)
//! and immediate single-line highlighting (`lex_line_spans`) across editors, diff views,
//! and Markdown fenced blocks — eliminating duplicate fallback lexers in UI crates.

use std::path::Path;

use ropey::Rope;
use serde::{Deserialize, Serialize};

use super::lexical_code::{
    CSTYLE_KW, PYTHON_KW, SWIFT_KW, lex_generic_tokens, lex_rust_line, lex_shell_tokens,
    lex_sql_tokens, lex_ts_js_line, push_lex_span,
};
use super::{HighlightScope, HighlightSpan, normalize_spans};

/// Language classification for the unified single-pass O(N) lexical highlighter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LexicalLanguage {
    GitIgnore,
    Toml,
    Yaml,
    Shell,
    Rust,
    TypeScriptJs,
    Python,
    Json,
    Swift,
    CStyle,
    Css,
    Html,
    Sql,
    Markdown,
    Generic,
}

impl LexicalLanguage {
    /// Detect the lexical language from a file path, filename, extension, or language ID.
    pub fn from_path_or_lang(path_or_lang: &str) -> Self {
        let path = Path::new(path_or_lang);
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(path_or_lang)
            .to_ascii_lowercase();
        if matches!(
            file_name.as_str(),
            ".gitignore" | ".dockerignore" | ".npmignore" | ".eslintignore" | ".prettierignore"
        ) {
            return Self::GitIgnore;
        }
        if matches!(
            file_name.as_str(),
            "makefile"
                | "gnumakefile"
                | "dockerfile"
                | ".bashrc"
                | ".zshrc"
                | ".bash_profile"
                | ".zprofile"
                | ".env"
                | ".env.local"
                | ".env.example"
        ) {
            return Self::Shell;
        }
        if file_name == "cargo.lock" {
            return Self::Toml;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or(file_name.as_str())
            .to_ascii_lowercase();
        match ext.as_str() {
            "gitignore" | "ignore" => Self::GitIgnore,
            "toml" | "ini" | "cfg" => Self::Toml,
            "yaml" | "yml" => Self::Yaml,
            "sh" | "bash" | "zsh" | "fish" | "env" | "shell" | "console" | "dockerfile"
            | "makefile" => Self::Shell,
            "rs" | "rust" => Self::Rust,
            "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" | "typescript"
            | "javascript" => Self::TypeScriptJs,
            "py" | "pyi" | "python" => Self::Python,
            "json" | "jsonc" => Self::Json,
            "swift" => Self::Swift,
            "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "go" | "golang" | "java" | "kt"
            | "kotlin" | "cs" | "csharp" | "zig" | "dart" => Self::CStyle,
            "css" | "scss" | "less" => Self::Css,
            "html" | "htm" | "xml" | "svg" | "plist" => Self::Html,
            "sql" => Self::Sql,
            "md" | "mdx" | "markdown" => Self::Markdown,
            _ => Self::Generic,
        }
    }
}

/// Fast single-pass O(N) lexical syntax highlighter for a single line.
///
/// Accepts a file path, filename (e.g. `.gitignore`, `Cargo.toml`, `Dockerfile`),
/// extension (`rs`, `ts`, `py`), or language ID (`rust`, `sql`), returning byte spans
/// shifted by `line_byte_start`. Zero regex, zero backtracking.
pub fn lex_line_spans(
    line_text: &str,
    line_byte_start: usize,
    path_or_lang: &str,
) -> Vec<HighlightSpan> {
    let line_text = line_text.strip_suffix('\n').unwrap_or(line_text);
    let line_text = line_text.strip_suffix('\r').unwrap_or(line_text);
    if line_text.is_empty() {
        return Vec::new();
    }
    let lang = LexicalLanguage::from_path_or_lang(path_or_lang);
    let mut out = Vec::new();
    let mut in_block_comment = false;
    lex_single_line(lang, line_text, line_byte_start, &mut in_block_comment, &mut out);
    out
}

/// Multi-line state-aware lexical highlighting directly over a contiguous `&str` slice
/// (zero `Rope` allocation — used by Markdown fenced code blocks and sync callers).
pub fn highlight_lexical_str(lang: LexicalLanguage, source: &str) -> Vec<HighlightSpan> {
    let mut spans = Vec::new();
    let mut in_block_comment = false;
    let mut line_start = 0usize;

    for raw_line in source.split_inclusive('\n') {
        let line = raw_line.strip_suffix('\n').unwrap_or(raw_line);
        let line = line.strip_suffix('\r').unwrap_or(line);
        if !line.is_empty() {
            lex_single_line(lang, line, line_start, &mut in_block_comment, &mut spans);
        }
        line_start += raw_line.len();
    }

    normalize_spans(&mut spans);
    spans
}

/// Multi-line state-aware lexical highlighting directly over a `ropey::Rope` without
/// allocating a full-file contiguous `String`.
pub(crate) fn highlight_lexical_rope(lang: LexicalLanguage, rope: &Rope) -> Vec<HighlightSpan> {
    let mut spans = Vec::new();
    let mut in_block_comment = false;
    let mut line_start = 0usize;
    let mut line_buf = String::new();

    for slice in rope.lines() {
        let raw_len = slice.len_bytes();
        let mut line_len = raw_len;
        if line_len > 0 && slice.byte(line_len - 1) == b'\n' {
            line_len -= 1;
        }
        if line_len > 0 && slice.byte(line_len - 1) == b'\r' {
            line_len -= 1;
        }
        if line_len > 0 {
            let trimmed_slice = slice.byte_slice(0..line_len);
            if let Some(line) = trimmed_slice.as_str() {
                lex_single_line(lang, line, line_start, &mut in_block_comment, &mut spans);
            } else {
                line_buf.clear();
                for chunk in trimmed_slice.chunks() {
                    line_buf.push_str(chunk);
                }
                lex_single_line(
                    lang,
                    &line_buf,
                    line_start,
                    &mut in_block_comment,
                    &mut spans,
                );
            }
        }
        line_start += raw_len;
    }

    normalize_spans(&mut spans);
    spans
}

fn find_unquoted(s: &str, needle: u8) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn lex_single_line(
    lang: LexicalLanguage,
    line: &str,
    base: usize,
    in_block_comment: &mut bool,
    out: &mut Vec<HighlightSpan>,
) {
    let bytes = line.as_bytes();
    let trimmed_start = line.len() - line.trim_start().len();
    let trimmed = &line[trimmed_start..];
    if trimmed.is_empty() {
        return;
    }

    if *in_block_comment {
        let close_pat = if lang == LexicalLanguage::Html {
            "-->"
        } else {
            "*/"
        };
        if let Some(pos) = line.find(close_pat) {
            let end = pos + close_pat.len();
            push_lex_span(out, base, 0, end, HighlightScope::Comment);
            *in_block_comment = false;
            if end < bytes.len() {
                lex_single_line(lang, &line[end..], base + end, in_block_comment, out);
            }
        } else {
            push_lex_span(out, base, 0, bytes.len(), HighlightScope::Comment);
        }
        return;
    }

    match lang {
        LexicalLanguage::GitIgnore => lex_gitignore_line(line, trimmed_start, trimmed, base, out),
        LexicalLanguage::Toml => {
            lex_toml_line(line, trimmed_start, trimmed, base, in_block_comment, out)
        }
        LexicalLanguage::Yaml => {
            lex_yaml_line(line, trimmed_start, trimmed, base, in_block_comment, out)
        }
        LexicalLanguage::Shell => lex_shell_tokens(line, base, out),
        LexicalLanguage::Rust => {
            if trimmed.starts_with("#[") || trimmed.starts_with("#![") {
                push_lex_span(out, base, trimmed_start, bytes.len(), HighlightScope::Attribute);
            } else {
                lex_rust_line(line, base, in_block_comment, out);
            }
        }
        LexicalLanguage::TypeScriptJs => lex_ts_js_line(line, base, in_block_comment, out),
        LexicalLanguage::Python => {
            if trimmed.starts_with('#') {
                push_lex_span(out, base, trimmed_start, bytes.len(), HighlightScope::Comment);
            } else {
                lex_generic_tokens(
                    line,
                    base,
                    Some(b'#'),
                    PYTHON_KW,
                    &["True", "False", "None"],
                    true,
                    false,
                    in_block_comment,
                    out,
                );
            }
        }
        LexicalLanguage::Json => {
            if trimmed.starts_with("//") {
                push_lex_span(out, base, trimmed_start, bytes.len(), HighlightScope::Comment);
            } else if let Some(colon) = find_unquoted(line, b':') {
                push_lex_span(out, base, trimmed_start, colon, HighlightScope::Property);
                lex_generic_tokens(
                    &line[(colon + 1)..],
                    base + colon + 1,
                    None,
                    &[],
                    &["true", "false", "null"],
                    false,
                    true,
                    in_block_comment,
                    out,
                );
            } else {
                lex_generic_tokens(
                    line,
                    base,
                    None,
                    &[],
                    &["true", "false", "null"],
                    false,
                    true,
                    in_block_comment,
                    out,
                );
            }
        }
        LexicalLanguage::Swift => lex_generic_tokens(
            line,
            base,
            None,
            SWIFT_KW,
            &["nil", "true", "false"],
            true,
            true,
            in_block_comment,
            out,
        ),
        LexicalLanguage::CStyle => {
            if trimmed.starts_with('#') {
                push_lex_span(out, base, trimmed_start, bytes.len(), HighlightScope::Attribute);
            } else {
                lex_generic_tokens(
                    line,
                    base,
                    None,
                    CSTYLE_KW,
                    &["nullptr", "NULL", "nil", "true", "false", "iota"],
                    false,
                    true,
                    in_block_comment,
                    out,
                );
            }
        }
        LexicalLanguage::Css => {
            lex_css_line(line, trimmed_start, trimmed, base, in_block_comment, out)
        }
        LexicalLanguage::Html => lex_html_tokens(line, base, in_block_comment, out),
        LexicalLanguage::Sql => lex_sql_tokens(line, base, in_block_comment, out),
        LexicalLanguage::Markdown => lex_markdown_line(line, trimmed_start, trimmed, base, out),
        LexicalLanguage::Generic => {
            if trimmed.starts_with('#') || trimmed.starts_with("//") {
                push_lex_span(out, base, trimmed_start, bytes.len(), HighlightScope::Comment);
            } else {
                lex_generic_tokens(
                    line,
                    base,
                    Some(b'#'),
                    &[],
                    &["true", "false", "null"],
                    false,
                    false,
                    in_block_comment,
                    out,
                );
            }
        }
    }
}

fn lex_gitignore_line(
    line: &str,
    trimmed_start: usize,
    trimmed: &str,
    base: usize,
    out: &mut Vec<HighlightSpan>,
) {
    if trimmed.starts_with('#') {
        push_lex_span(out, base, trimmed_start, line.len(), HighlightScope::Comment);
        return;
    }
    let bytes = line.as_bytes();
    let mut i = trimmed_start;
    if i < bytes.len() && bytes[i] == b'!' {
        push_lex_span(out, base, i, i + 1, HighlightScope::Keyword);
        i += 1;
    }
    let scope = if line.trim_end().ends_with('/') {
        HighlightScope::Property
    } else {
        HighlightScope::String
    };
    let mut seg_start = i;
    while i < bytes.len() {
        if matches!(bytes[i], b'*' | b'?' | b'[' | b']') {
            push_lex_span(out, base, seg_start, i, scope);
            push_lex_span(out, base, i, i + 1, HighlightScope::Operator);
            i += 1;
            seg_start = i;
        } else {
            i += 1;
        }
    }
    push_lex_span(out, base, seg_start, line.len(), scope);
}

fn lex_toml_line(
    line: &str,
    trimmed_start: usize,
    trimmed: &str,
    base: usize,
    in_block_comment: &mut bool,
    out: &mut Vec<HighlightSpan>,
) {
    let len = line.len();
    if trimmed.starts_with('#') {
        push_lex_span(out, base, trimmed_start, len, HighlightScope::Comment);
        return;
    }
    if trimmed.starts_with('[') {
        let cpos = find_unquoted(line, b'#').unwrap_or(len);
        push_lex_span(out, base, trimmed_start, cpos, HighlightScope::Type);
        if cpos < len {
            push_lex_span(out, base, cpos, len, HighlightScope::Comment);
        }
        return;
    }
    if let Some(eq) = find_unquoted(line, b'=') {
        push_lex_span(out, base, trimmed_start, eq, HighlightScope::Property);
        push_lex_span(out, base, eq, eq + 1, HighlightScope::Operator);
        lex_generic_tokens(
            &line[(eq + 1)..],
            base + eq + 1,
            Some(b'#'),
            &[],
            &["true", "false"],
            false,
            false,
            in_block_comment,
            out,
        );
        return;
    }
    lex_generic_tokens(
        line,
        base,
        Some(b'#'),
        &[],
        &["true", "false"],
        false,
        false,
        in_block_comment,
        out,
    );
}

fn lex_yaml_line(
    line: &str,
    trimmed_start: usize,
    trimmed: &str,
    base: usize,
    in_block_comment: &mut bool,
    out: &mut Vec<HighlightSpan>,
) {
    let bytes = line.as_bytes();
    if trimmed.starts_with('#') {
        push_lex_span(out, base, trimmed_start, bytes.len(), HighlightScope::Comment);
        return;
    }
    let mut key_start = trimmed_start;
    if trimmed.starts_with("- ") {
        push_lex_span(
            out,
            base,
            trimmed_start,
            trimmed_start + 1,
            HighlightScope::Punctuation,
        );
        key_start = trimmed_start + 2;
    }
    if let Some(rel_colon) = find_unquoted(&line[key_start..], b':') {
        let colon = key_start + rel_colon;
        let next_b = bytes.get(colon + 1).copied();
        if next_b.is_none() || next_b == Some(b' ') || next_b == Some(b'\t') {
            push_lex_span(out, base, key_start, colon, HighlightScope::Property);
            push_lex_span(out, base, colon, colon + 1, HighlightScope::Punctuation);
            lex_generic_tokens(
                &line[(colon + 1)..],
                base + colon + 1,
                Some(b'#'),
                &[],
                &["true", "false", "null", "yes", "no", "True", "False"],
                false,
                false,
                in_block_comment,
                out,
            );
            return;
        }
    }
    lex_generic_tokens(
        &line[key_start..],
        base + key_start,
        Some(b'#'),
        &[],
        &["true", "false", "null"],
        false,
        false,
        in_block_comment,
        out,
    );
}

fn lex_css_line(
    line: &str,
    trimmed_start: usize,
    trimmed: &str,
    base: usize,
    in_block_comment: &mut bool,
    out: &mut Vec<HighlightSpan>,
) {
    let len = line.len();
    if trimmed.starts_with('*') && !trimmed.starts_with("*/") {
        push_lex_span(out, base, trimmed_start, len, HighlightScope::Comment);
        return;
    }
    if trimmed.starts_with('@') {
        let end = trimmed
            .find(|c: char| c.is_whitespace() || c == '{' || c == ';')
            .map(|p| trimmed_start + p)
            .unwrap_or(len);
        push_lex_span(out, base, trimmed_start, end, HighlightScope::Keyword);
        if end < len {
            lex_generic_tokens(
                &line[end..],
                base + end,
                None,
                &[],
                &[],
                false,
                true,
                in_block_comment,
                out,
            );
        }
        return;
    }
    if let Some(colon) = find_unquoted(line, b':')
        && !trimmed.starts_with('.')
        && !trimmed.starts_with('#')
        && !line.contains('{')
    {
        push_lex_span(out, base, trimmed_start, colon, HighlightScope::Property);
        push_lex_span(out, base, colon, colon + 1, HighlightScope::Punctuation);
        lex_generic_tokens(
            &line[(colon + 1)..],
            base + colon + 1,
            None,
            &["!important"],
            &["none", "auto", "inherit", "initial", "unset", "solid", "flex", "grid"],
            false,
            true,
            in_block_comment,
            out,
        );
        return;
    }
    lex_generic_tokens(line, base, None, &[], &[], false, true, in_block_comment, out);
}

fn lex_html_tokens(
    line: &str,
    base: usize,
    in_block_comment: &mut bool,
    out: &mut Vec<HighlightSpan>,
) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if line[i..].starts_with("<!--") {
            if let Some(rel_end) = line[(i + 4)..].find("-->") {
                let end = i + 4 + rel_end + 3;
                push_lex_span(out, base, i, end, HighlightScope::Comment);
                i = end;
                continue;
            }
            push_lex_span(out, base, i, bytes.len(), HighlightScope::Comment);
            *in_block_comment = true;
            return;
        }
        if bytes[i] == b'<' {
            let mut j = i + 1;
            if j < bytes.len() && matches!(bytes[j], b'/' | b'!' | b'?') {
                j += 1;
            }
            push_lex_span(out, base, i, j, HighlightScope::Punctuation);
            let tag_start = j;
            while j < bytes.len()
                && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'-' | b'_' | b':'))
            {
                j += 1;
            }
            push_lex_span(out, base, tag_start, j, HighlightScope::Keyword);
            i = j;
            continue;
        }
        if bytes[i] == b'>' {
            push_lex_span(out, base, i, i + 1, HighlightScope::Punctuation);
            i += 1;
            continue;
        }
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != q {
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::String);
            continue;
        }
        if bytes[i].is_ascii_alphabetic() {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'-' | b'_' | b':'))
            {
                i += 1;
            }
            if bytes.get(i) == Some(&b'=') {
                push_lex_span(out, base, start, i, HighlightScope::Property);
            }
            continue;
        }
        i += 1;
    }
}

fn lex_markdown_line(
    line: &str,
    trimmed_start: usize,
    trimmed: &str,
    base: usize,
    out: &mut Vec<HighlightSpan>,
) {
    if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
        push_lex_span(out, base, trimmed_start, line.len(), HighlightScope::Code);
        return;
    }
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if (1..=6).contains(&hashes) && trimmed.as_bytes().get(hashes) == Some(&b' ') {
        push_lex_span(out, base, trimmed_start, line.len(), HighlightScope::Heading);
        return;
    }
    let bytes = line.as_bytes();
    let mut i = trimmed_start;
    if trimmed.starts_with("- ") || trimmed.starts_with("* ") || trimmed.starts_with("> ") {
        push_lex_span(
            out,
            base,
            trimmed_start,
            trimmed_start + 1,
            HighlightScope::Punctuation,
        );
        i = trimmed_start + 2;
    }
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != b'`' {
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::Code);
            continue;
        }
        if bytes[i] == b'*'
            && bytes.get(i + 1) == Some(&b'*')
            && let Some(rel_end) = line[(i + 2)..].find("**")
        {
            let end = i + 2 + rel_end + 2;
            push_lex_span(out, base, i, end, HighlightScope::Strong);
            i = end;
            continue;
        }
        i += 1;
    }
}
