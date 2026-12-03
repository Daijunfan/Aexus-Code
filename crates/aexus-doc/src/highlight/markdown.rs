use std::collections::HashMap;
use std::ops::Range;

use tree_sitter::{Node, Parser};

use super::lexical::{LexicalLanguage, highlight_lexical_str};
use super::tree_sitter::collect_code_spans;
use super::{
    HighlightBackend, HighlightScope, HighlightSpan, SourceText, SyntaxLanguage, normalize_spans,
};

/// Collect Markdown block, inline, and fenced code block highlight spans.
///
/// Fenced code blocks operate directly on the contiguous `&str` slice without
/// allocating redundant `Rope::from_str` buffers (PERF-10).
pub(crate) fn collect_markdown_spans<S: SourceText + ?Sized>(
    root: Node<'_>,
    source: &S,
    inline_parser: &mut Parser,
    sub_parsers: &mut HashMap<SyntaxLanguage, Parser>,
    spans: &mut Vec<HighlightSpan>,
) {
    let mut cursor = root.walk();
    let mut visited_children = false;

    loop {
        let node = cursor.node();
        if !visited_children {
            let kind = node.kind();
            match kind {
                "atx_heading" | "setext_heading" => {
                    spans.push(HighlightSpan {
                        byte_range: node.byte_range(),
                        scope: HighlightScope::Heading,
                    });
                    visited_children = true;
                    continue;
                }
                "fenced_code_block" => {
                    collect_markdown_fenced_code_block(
                        node.byte_range(),
                        source,
                        sub_parsers,
                        spans,
                    );
                    visited_children = true;
                    continue;
                }
                "indented_code_block" => {
                    spans.push(HighlightSpan {
                        byte_range: node.byte_range(),
                        scope: HighlightScope::Code,
                    });
                    visited_children = true;
                    continue;
                }
                "thematic_break"
                | "list_marker_minus"
                | "list_marker_plus"
                | "list_marker_star"
                | "list_marker_dot"
                | "block_quote_marker" => {
                    spans.push(HighlightSpan {
                        byte_range: node.byte_range(),
                        scope: HighlightScope::Punctuation,
                    });
                    visited_children = true;
                    continue;
                }
                "inline" => {
                    let base = node.start_byte();
                    source.with_str(node.byte_range(), |slice| {
                        if !slice.is_empty()
                            && let Some(inline_tree) = inline_parser.parse(slice, None)
                        {
                            collect_markdown_inline_spans(inline_tree.root_node(), base, spans);
                        }
                    });
                    visited_children = true;
                    continue;
                }
                _ => {}
            }

            if cursor.goto_first_child() {
                continue;
            }
        }

        if cursor.goto_next_sibling() {
            visited_children = false;
        } else if cursor.goto_parent() {
            visited_children = true;
        } else {
            break;
        }
    }
}

pub(crate) fn backend_from_markdown_fence_info(info: &str) -> Option<HighlightBackend> {
    let token = info
        .split(|c: char| c.is_whitespace() || c == ',' || c == '{')
        .next()?
        .trim();
    if token.is_empty() {
        return None;
    }
    match token.to_ascii_lowercase().as_str() {
        "rs" | "rust" => Some(HighlightBackend::TreeSitter(SyntaxLanguage::Rust)),
        "ts" | "typescript" | "mts" | "cts" => {
            Some(HighlightBackend::TreeSitter(SyntaxLanguage::TypeScript))
        }
        "tsx" => Some(HighlightBackend::TreeSitter(SyntaxLanguage::Tsx)),
        "js" | "javascript" | "mjs" | "cjs" => {
            Some(HighlightBackend::TreeSitter(SyntaxLanguage::JavaScript))
        }
        "jsx" => Some(HighlightBackend::TreeSitter(SyntaxLanguage::Jsx)),
        "json" | "jsonc" => Some(HighlightBackend::TreeSitter(SyntaxLanguage::Json)),
        "py" | "python" => Some(HighlightBackend::TreeSitter(SyntaxLanguage::Python)),
        "gitignore" | "ignore" => Some(HighlightBackend::Lexical(LexicalLanguage::GitIgnore)),
        "toml" | "ini" => Some(HighlightBackend::Lexical(LexicalLanguage::Toml)),
        "yaml" | "yml" => Some(HighlightBackend::Lexical(LexicalLanguage::Yaml)),
        "sh" | "bash" | "zsh" | "shell" | "console" | "dockerfile" | "makefile" => {
            Some(HighlightBackend::Lexical(LexicalLanguage::Shell))
        }
        "css" | "scss" | "less" => Some(HighlightBackend::Lexical(LexicalLanguage::Css)),
        "html" | "htm" | "xml" | "svg" => Some(HighlightBackend::Lexical(LexicalLanguage::Html)),
        "swift" => Some(HighlightBackend::Lexical(LexicalLanguage::Swift)),
        "c" | "h" | "cpp" | "cxx" | "cc" | "hpp" | "go" | "golang" | "java" | "kt" | "cs"
        | "zig" | "dart" => Some(HighlightBackend::Lexical(LexicalLanguage::CStyle)),
        "sql" => Some(HighlightBackend::Lexical(LexicalLanguage::Sql)),
        _ => None,
    }
}

fn collect_markdown_fenced_code_block<S: SourceText + ?Sized>(
    block_range: Range<usize>,
    source: &S,
    sub_parsers: &mut HashMap<SyntaxLanguage, Parser>,
    spans: &mut Vec<HighlightSpan>,
) {
    source.with_str(block_range.clone(), |block_str| {
        let Some(first_nl) = block_str.find('\n') else {
            spans.push(HighlightSpan {
                byte_range: block_range.clone(),
                scope: HighlightScope::Code,
            });
            return;
        };
        let open_line = &block_str[..first_nl];
        let trimmed_open = open_line.trim_start();
        let fence_char = if trimmed_open.starts_with("```") {
            '`'
        } else if trimmed_open.starts_with("~~~") {
            '~'
        } else {
            spans.push(HighlightSpan {
                byte_range: block_range.clone(),
                scope: HighlightScope::Code,
            });
            return;
        };
        let info = trimmed_open.trim_start_matches(fence_char).trim();
        let Some(backend) = backend_from_markdown_fence_info(info) else {
            spans.push(HighlightSpan {
                byte_range: block_range.clone(),
                scope: HighlightScope::Code,
            });
            return;
        };

        // Emit Code scope for opening fence line (including info string)
        let inner_rel_start = first_nl + 1;
        spans.push(HighlightSpan {
            byte_range: block_range.start..(block_range.start + inner_rel_start),
            scope: HighlightScope::Code,
        });

        // Locate optional closing fence line (` ``` ` / ` ~~~ `)
        let trimmed_end = block_str.strip_suffix('\n').unwrap_or(block_str);
        let last_line_rel = trimmed_end.rfind('\n').map(|p| p + 1).unwrap_or(0);
        let has_closing_fence = last_line_rel >= inner_rel_start && {
            let last_trimmed = trimmed_end[last_line_rel..].trim();
            last_trimmed.len() >= 3 && last_trimmed.chars().all(|c| c == fence_char)
        };
        let inner_rel_end = if has_closing_fence {
            last_line_rel
        } else {
            block_str.len()
        };

        if inner_rel_start < inner_rel_end {
            let inner_src = &block_str[inner_rel_start..inner_rel_end];
            let base = block_range.start + inner_rel_start;
            let mut inner_spans = Vec::new();
            match backend {
                HighlightBackend::TreeSitter(lang) => {
                    let parser = sub_parsers.entry(lang).or_insert_with(|| {
                        let mut p = Parser::new();
                        let _ = p.set_language(&lang.ts_language());
                        p
                    });
                    if let Some(sub_tree) = parser.parse(inner_src, None) {
                        // Zero-copy directly on `&str` slice (fixes PERF-10: no Rope::from_str!)
                        collect_code_spans(
                            lang,
                            sub_tree.root_node(),
                            inner_src,
                            0..inner_src.len(),
                            &mut inner_spans,
                        );
                        normalize_spans(&mut inner_spans);
                    }
                }
                HighlightBackend::Lexical(lex_lang) => {
                    // Direct `&str` lexical pass (fixes PERF-10: no Rope::from_str!)
                    inner_spans = highlight_lexical_str(lex_lang, inner_src);
                }
            }
            for mut sp in inner_spans {
                sp.byte_range.start += base;
                sp.byte_range.end += base;
                spans.push(sp);
            }
        }

        if inner_rel_end < block_str.len() {
            spans.push(HighlightSpan {
                byte_range: (block_range.start + inner_rel_end)..block_range.end,
                scope: HighlightScope::Code,
            });
        }
    });
}

fn collect_markdown_inline_spans(
    root: Node<'_>,
    base_offset: usize,
    spans: &mut Vec<HighlightSpan>,
) {
    let mut cursor = root.walk();
    let mut visited_children = false;

    loop {
        let node = cursor.node();
        if !visited_children {
            let scope = match node.kind() {
                "code_span" => Some(HighlightScope::Code),
                "strong_emphasis" => Some(HighlightScope::Strong),
                "emphasis" => Some(HighlightScope::Emphasis),
                "link_destination" | "uri_autolink" | "email_autolink" => {
                    Some(HighlightScope::Link)
                }
                _ => None,
            };
            if let Some(scope) = scope {
                let r = node.byte_range();
                spans.push(HighlightSpan {
                    byte_range: (base_offset + r.start)..(base_offset + r.end),
                    scope,
                });
                visited_children = true;
                continue;
            }
            if cursor.goto_first_child() {
                continue;
            }
        }

        if cursor.goto_next_sibling() {
            visited_children = false;
        } else if cursor.goto_parent() {
            visited_children = true;
        } else {
            break;
        }
    }
}
