use std::path::Path;

use ropey::Rope;

use super::{DocumentSymbol, SymbolKind};

const MAX_EXTRACTED_SYMBOLS: usize = 400;

#[derive(Clone, Copy, PartialEq, Eq)]
enum SymbolLang {
    Rust,
    TsJs,
    Python,
    Go,
    Markdown,
    Toml,
    Json,
    CLike,
    Shell,
    Generic,
}

fn detect_symbol_lang(file_path_or_lang: &str) -> SymbolLang {
    let p = Path::new(file_path_or_lang);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .or_else(|| p.file_name().and_then(|n| n.to_str()))
        .unwrap_or(file_path_or_lang)
        .to_ascii_lowercase();
    match ext.as_str() {
        "rs" | "rust" => SymbolLang::Rust,
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "mts" | "cts" | "typescript"
        | "javascript" => SymbolLang::TsJs,
        "py" | "pyi" | "python" => SymbolLang::Python,
        "go" | "golang" => SymbolLang::Go,
        "md" | "mdx" | "markdown" => SymbolLang::Markdown,
        "toml" | "ini" | "cfg" => SymbolLang::Toml,
        "json" | "jsonc" => SymbolLang::Json,
        "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "hh" | "java" | "kt" | "kotlin" | "swift"
        | "cs" | "csharp" => SymbolLang::CLike,
        "sh" | "bash" | "zsh" | "fish" | "shell" => SymbolLang::Shell,
        _ => SymbolLang::Generic,
    }
}

/// Extracts structural document symbols from a `&str` based on file extension or language ID.
pub fn extract_document_symbols(file_path_or_lang: &str, text: &str) -> Vec<DocumentSymbol> {
    let lang = detect_symbol_lang(file_path_or_lang);
    let mut out = Vec::new();
    let mut md_fallback = Vec::new();
    let mut in_fence = false;
    let mut fallback_in_fence = false;

    for (idx, raw) in text.lines().enumerate() {
        if !process_line(
            lang,
            idx,
            raw,
            &mut in_fence,
            &mut fallback_in_fence,
            &mut out,
            &mut md_fallback,
        ) {
            break;
        }
    }

    if lang == SymbolLang::Generic && out.is_empty() {
        md_fallback
    } else {
        out
    }
}

/// Extracts structural document symbols directly from a `ropey::Rope` without allocating
/// a full-document contiguous `String` (zero-copy for single-chunk lines; single reused
/// line scratch buffer for chunk-spanning lines).
pub fn extract_document_symbols_rope(file_path_or_lang: &str, rope: &Rope) -> Vec<DocumentSymbol> {
    let lang = detect_symbol_lang(file_path_or_lang);
    let mut out = Vec::new();
    let mut md_fallback = Vec::new();
    let mut in_fence = false;
    let mut fallback_in_fence = false;
    let mut scratch = String::new();

    for (idx, slice) in rope.lines().enumerate() {
        let mut len = slice.len_bytes();
        if len > 0 && slice.byte(len - 1) == b'\n' {
            len -= 1;
        }
        if len > 0 && slice.byte(len - 1) == b'\r' {
            len -= 1;
        }
        let trimmed = slice.byte_slice(0..len);
        let keep_going = if let Some(s) = trimmed.as_str() {
            process_line(
                lang,
                idx,
                s,
                &mut in_fence,
                &mut fallback_in_fence,
                &mut out,
                &mut md_fallback,
            )
        } else {
            scratch.clear();
            for chunk in trimmed.chunks() {
                scratch.push_str(chunk);
            }
            process_line(
                lang,
                idx,
                &scratch,
                &mut in_fence,
                &mut fallback_in_fence,
                &mut out,
                &mut md_fallback,
            )
        };
        if !keep_going {
            break;
        }
    }

    if lang == SymbolLang::Generic && out.is_empty() {
        md_fallback
    } else {
        out
    }
}

fn process_line(
    lang: SymbolLang,
    idx: usize,
    raw: &str,
    in_fence: &mut bool,
    fallback_in_fence: &mut bool,
    out: &mut Vec<DocumentSymbol>,
    md_fallback: &mut Vec<DocumentSymbol>,
) -> bool {
    if out.len() >= MAX_EXTRACTED_SYMBOLS {
        return false;
    }
    match lang {
        SymbolLang::Rust => extract_rust_line(idx, raw, out),
        SymbolLang::TsJs => extract_ts_js_line(idx, raw, out),
        SymbolLang::Python => extract_python_line(idx, raw, out),
        SymbolLang::Go => extract_go_line(idx, raw, out),
        SymbolLang::Markdown => extract_markdown_line(idx, raw, in_fence, out),
        SymbolLang::Toml => extract_toml_line(idx, raw, out),
        SymbolLang::Json => extract_json_line(idx, raw, out),
        SymbolLang::CLike => extract_clike_line(idx, raw, out),
        SymbolLang::Shell => extract_shell_line(idx, raw, out),
        SymbolLang::Generic => {
            extract_rust_line(idx, raw, out);
            if out.is_empty() && md_fallback.len() < MAX_EXTRACTED_SYMBOLS {
                extract_markdown_line(idx, raw, fallback_in_fence, md_fallback);
            }
        }
    }
    out.len() < MAX_EXTRACTED_SYMBOLS
}

fn leading_indent(line: &str) -> usize {
    let mut cols = 0usize;
    for b in line.bytes() {
        match b {
            b' ' => cols += 1,
            b'\t' => cols += 4,
            _ => break,
        }
    }
    cols
}

fn take_ident(s: &str) -> Option<&str> {
    let s = s.trim_start();
    let end = s
        .find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
        .unwrap_or(s.len());
    (end > 0).then_some(&s[..end])
}

fn extract_rust_line(idx: usize, raw: &str, out: &mut Vec<DocumentSymbol>) {
    let indent = leading_indent(raw);
    let t = raw.trim_start();
    if t.is_empty() || t.starts_with("//") || t.starts_with('#') || t.starts_with('*') {
        return;
    }
    let mut rest = t;
    if let Some(after) = rest.strip_prefix("pub") {
        let after = after.trim_start();
        if after.starts_with('(') {
            if let Some(close) = after.find(')') {
                rest = after[close + 1..].trim_start();
            }
        } else if rest.len() > 3 && rest.as_bytes()[3].is_ascii_whitespace() {
            rest = after;
        }
    }
    for kw in ["default ", "const ", "async ", "unsafe ", "extern "] {
        if let Some(after) = rest.strip_prefix(kw) {
            if kw == "const "
                && !after.starts_with("fn ")
                && !after.starts_with("async ")
                && !after.starts_with("unsafe ")
                && !after.starts_with("extern ")
            {
                break;
            }
            rest = after.trim_start();
            if kw == "extern "
                && rest.starts_with('"')
                && let Some(q) = rest[1..].find('"')
            {
                rest = rest[q + 2..].trim_start();
            }
        }
    }

    let line = idx + 1;
    let depth = usize::from(indent >= 4);
    if let Some(after) = rest.strip_prefix("fn ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: if depth > 0 {
                    SymbolKind::Method
                } else {
                    SymbolKind::Function
                },
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("struct ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Struct,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("enum ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Enum,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("trait ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Trait,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("impl") {
        let after_ws = after.trim_start();
        if after.starts_with(char::is_whitespace) || after.starts_with('<') {
            let header = after_ws
                .split('{')
                .next()
                .unwrap_or("")
                .split(" where")
                .next()
                .unwrap_or("")
                .trim();
            if !header.is_empty() {
                let short: String = header.chars().take(48).collect();
                out.push(DocumentSymbol {
                    name: format!("impl {short}"),
                    kind: SymbolKind::Impl,
                    line,
                    depth: 0,
                });
            }
        }
    } else if let Some(after) = rest.strip_prefix("mod ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Module,
                line,
                depth,
            });
        }
    } else if indent == 0
        && let Some(after) = rest
            .strip_prefix("const ")
            .or_else(|| rest.strip_prefix("static "))
        && let Some(name) = take_ident(after)
    {
        out.push(DocumentSymbol {
            name: name.to_owned(),
            kind: SymbolKind::Constant,
            line,
            depth: 0,
        });
    }
}

fn extract_ts_js_line(idx: usize, raw: &str, out: &mut Vec<DocumentSymbol>) {
    let indent = leading_indent(raw);
    let t = raw.trim_start();
    if t.is_empty() || t.starts_with("//") || t.starts_with('*') || t.starts_with("/*") {
        return;
    }
    let mut rest = t;
    for pfx in [
        "export default ",
        "export ",
        "declare ",
        "abstract ",
        "async ",
        "public ",
        "private ",
        "protected ",
        "static ",
    ] {
        if let Some(a) = rest.strip_prefix(pfx) {
            rest = a.trim_start();
        }
    }
    let line = idx + 1;
    let depth = usize::from(indent >= 2);
    if let Some(after) = rest.strip_prefix("function ") {
        let after = after.trim_start_matches('*').trim_start();
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Function,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("class ")
        && let Some(name) = take_ident(after)
    {
        out.push(DocumentSymbol {
            name: name.to_owned(),
            kind: SymbolKind::Class,
            line,
            depth,
        });
    } else if let Some(after) = rest.strip_prefix("interface ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Interface,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("enum ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Enum,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("type ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Interface,
                line,
                depth,
            });
        }
    } else if indent == 0
        && let Some(after) = rest.strip_prefix("const ")
        && let Some(name) = take_ident(after)
        && (after.contains("=>") || after.contains("function"))
    {
        out.push(DocumentSymbol {
            name: name.to_owned(),
            kind: SymbolKind::Function,
            line,
            depth: 0,
        });
    }
}

fn extract_python_line(idx: usize, raw: &str, out: &mut Vec<DocumentSymbol>) {
    let indent = leading_indent(raw);
    let t = raw.trim_start();
    if t.is_empty() || t.starts_with('#') {
        return;
    }
    let rest = t.strip_prefix("async ").unwrap_or(t);
    let line = idx + 1;
    let depth = (indent / 4).min(2);
    if let Some(after) = rest.strip_prefix("def ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: if depth > 0 {
                    SymbolKind::Method
                } else {
                    SymbolKind::Function
                },
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("class ")
        && let Some(name) = take_ident(after)
    {
        out.push(DocumentSymbol {
            name: name.to_owned(),
            kind: SymbolKind::Class,
            line,
            depth,
        });
    }
}

fn extract_go_line(idx: usize, raw: &str, out: &mut Vec<DocumentSymbol>) {
    let t = raw.trim_start();
    let line = idx + 1;
    if let Some(after) = t.strip_prefix("func ") {
        let after = after.trim_start();
        if after.starts_with('(') {
            if let Some(close) = after.find(')')
                && let Some(name) = take_ident(&after[close + 1..])
            {
                out.push(DocumentSymbol {
                    name: name.to_owned(),
                    kind: SymbolKind::Method,
                    line,
                    depth: 1,
                });
            }
        } else if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Function,
                line,
                depth: 0,
            });
        }
    } else if let Some(after) = t.strip_prefix("type ")
        && let Some(name) = take_ident(after)
    {
        let kind = if after.contains("interface") {
            SymbolKind::Interface
        } else {
            SymbolKind::Struct
        };
        out.push(DocumentSymbol {
            name: name.to_owned(),
            kind,
            line,
            depth: 0,
        });
    }
}

fn extract_markdown_line(
    idx: usize,
    raw: &str,
    in_fence: &mut bool,
    out: &mut Vec<DocumentSymbol>,
) {
    let t = raw.trim_start();
    if t.starts_with("```") || t.starts_with("~~~") {
        *in_fence = !*in_fence;
        return;
    }
    if *in_fence {
        return;
    }
    let hashes = t.bytes().take_while(|&b| b == b'#').count();
    if (1..=6).contains(&hashes) && t.as_bytes().get(hashes) == Some(&b' ') {
        let title = t[hashes + 1..].trim().trim_end_matches('#').trim();
        if !title.is_empty() {
            out.push(DocumentSymbol {
                name: title.chars().take(64).collect(),
                kind: SymbolKind::Heading,
                line: idx + 1,
                depth: (hashes - 1).min(3),
            });
        }
    }
}

fn extract_toml_line(idx: usize, raw: &str, out: &mut Vec<DocumentSymbol>) {
    let t = raw.trim();
    if t.starts_with('[') && t.ends_with(']') && t.len() >= 3 {
        let inner = t.trim_matches(|c| c == '[' || c == ']').trim();
        if !inner.is_empty() {
            let depth = usize::from(inner.contains('.'));
            out.push(DocumentSymbol {
                name: inner.to_owned(),
                kind: SymbolKind::Section,
                line: idx + 1,
                depth,
            });
        }
    }
}

fn extract_json_line(idx: usize, raw: &str, out: &mut Vec<DocumentSymbol>) {
    let indent = leading_indent(raw);
    if indent > 4 {
        return;
    }
    let t = raw.trim_start();
    if let Some(rest) = t.strip_prefix('"')
        && let Some(end_q) = rest.find('"')
    {
        let key = &rest[..end_q];
        let after = rest[end_q + 1..].trim_start();
        if !key.is_empty() && after.starts_with(':') {
            out.push(DocumentSymbol {
                name: key.to_owned(),
                kind: SymbolKind::Section,
                line: idx + 1,
                depth: usize::from(indent > 2),
            });
        }
    }
}

fn extract_clike_line(idx: usize, raw: &str, out: &mut Vec<DocumentSymbol>) {
    let indent = leading_indent(raw);
    let t = raw.trim_start();
    if t.is_empty() || t.starts_with("//") || t.starts_with('*') || t.starts_with('#') {
        return;
    }
    let line = idx + 1;
    let depth = usize::from(indent >= 2);
    let mut rest = t;
    for pfx in [
        "public ",
        "private ",
        "protected ",
        "internal ",
        "open ",
        "final ",
        "static ",
        "override ",
        "async ",
        "virtual ",
    ] {
        if let Some(a) = rest.strip_prefix(pfx) {
            rest = a.trim_start();
        }
    }
    if let Some(after) = rest.strip_prefix("class ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Class,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("struct ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Struct,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest
        .strip_prefix("interface ")
        .or_else(|| rest.strip_prefix("protocol "))
    {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Interface,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest.strip_prefix("enum ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Enum,
                line,
                depth,
            });
        }
    } else if let Some(after) = rest
        .strip_prefix("func ")
        .or_else(|| rest.strip_prefix("fun "))
        && let Some(name) = take_ident(after)
    {
        out.push(DocumentSymbol {
            name: name.to_owned(),
            kind: if depth > 0 {
                SymbolKind::Method
            } else {
                SymbolKind::Function
            },
            line,
            depth,
        });
    }
}

fn extract_shell_line(idx: usize, raw: &str, out: &mut Vec<DocumentSymbol>) {
    let t = raw.trim_start();
    if t.is_empty() || t.starts_with('#') {
        return;
    }
    let line = idx + 1;
    if let Some(after) = t.strip_prefix("function ") {
        if let Some(name) = take_ident(after) {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Function,
                line,
                depth: 0,
            });
        }
    } else if let Some(name) = take_ident(t) {
        let after = t[name.len()..].trim_start();
        if after.starts_with("()") {
            out.push(DocumentSymbol {
                name: name.to_owned(),
                kind: SymbolKind::Function,
                line,
                depth: 0,
            });
        }
    }
}
