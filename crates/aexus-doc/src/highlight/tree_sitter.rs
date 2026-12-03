use std::ops::Range;
use std::sync::Arc;

use ropey::Rope;
use tree_sitter::{InputEdit, Node, Parser, Tree};

use super::{HighlightScope, HighlightSpan, SourceText, SyntaxLanguage, normalize_spans};

/// Zero-copy Rope-chunk feeder for `tree-sitter` 0.25 `parse_with_options`.
pub(crate) fn parse_rope(parser: &mut Parser, rope: &Rope, old_tree: Option<&Tree>) -> Option<Tree> {
    let len = rope.len_bytes();
    parser.parse_with_options(
        &mut |byte_idx, _pt| {
            if byte_idx >= len {
                &[][..]
            } else {
                let (chunk, chunk_byte_idx, _, _) = rope.chunk_at_byte(byte_idx);
                &chunk.as_bytes()[(byte_idx - chunk_byte_idx)..]
            }
        },
        old_tree,
        None,
    )
}

/// Incremental `Tree::edit` + O(log N) binary-search span splicing over a `Rope`.
pub(crate) fn compute_incremental_code_spans(
    lang: SyntaxLanguage,
    parser: &mut Parser,
    rope: &Rope,
    mut old_tree: Tree,
    prev_spans: Arc<Vec<HighlightSpan>>,
    edits: &[InputEdit],
) -> Option<(Tree, Vec<HighlightSpan>, Option<Range<usize>>)> {
    let new_len = rope.len_bytes();
    let mut dirty_min = usize::MAX;
    let mut dirty_max = 0usize;
    let mut spans = Arc::unwrap_or_clone(prev_spans);

    for edit in edits {
        old_tree.edit(edit);
        let delta = edit.new_end_byte as isize - edit.old_end_byte as isize;

        if dirty_min <= dirty_max {
            dirty_min = if dirty_min <= edit.start_byte {
                dirty_min
            } else if dirty_min >= edit.old_end_byte {
                (dirty_min as isize + delta) as usize
            } else {
                edit.start_byte
            };
            dirty_max = if dirty_max <= edit.start_byte {
                dirty_max
            } else if dirty_max >= edit.old_end_byte {
                (dirty_max as isize + delta) as usize
            } else {
                edit.new_end_byte
            };
        }
        dirty_min = dirty_min.min(edit.start_byte);
        dirty_max = dirty_max.max(edit.new_end_byte);

        // O(log N) binary search for spans overlapping [edit.start_byte, edit.old_end_byte)
        let rem_start = spans.partition_point(|s| s.byte_range.end <= edit.start_byte);
        let rem_end = rem_start
            + spans[rem_start..].partition_point(|s| s.byte_range.start < edit.old_end_byte);
        if rem_start < rem_end {
            dirty_min = dirty_min.min(spans[rem_start].byte_range.start);
            let last_end = spans[rem_end - 1].byte_range.end;
            let shifted_end = (last_end.max(edit.old_end_byte) as isize + delta).max(0) as usize;
            dirty_max = dirty_max.max(shifted_end);
            spans.drain(rem_start..rem_end);
        }
        if delta != 0 {
            for s in &mut spans[rem_start..] {
                s.byte_range.start = (s.byte_range.start as isize + delta) as usize;
                s.byte_range.end = (s.byte_range.end as isize + delta) as usize;
            }
        }
    }

    let new_tree = parse_rope(parser, rope, Some(&old_tree))?;

    // Small buffers or Markdown: reuse incremental `new_tree` and collect full root cleanly.
    if new_len <= 4096 || lang == SyntaxLanguage::Markdown {
        let mut fresh = Vec::new();
        collect_code_spans(lang, new_tree.root_node(), rope, 0..new_len, &mut fresh);
        normalize_spans(&mut fresh);
        return Some((new_tree, fresh, None));
    }

    for r in old_tree.changed_ranges(&new_tree) {
        dirty_min = dirty_min.min(r.start_byte);
        dirty_max = dirty_max.max(r.end_byte);
    }

    if dirty_min > dirty_max {
        return Some((new_tree, spans, Some(new_len..new_len)));
    }

    dirty_min = dirty_min.min(new_len);
    dirty_max = dirty_max.min(new_len);

    // Expand dirty window by +-1 full line so adjacent call/member tokens re-classify cleanly.
    let total_lines = rope.len_lines();
    let start_line = rope.byte_to_line(dirty_min).saturating_sub(1);
    let end_line = (rope.byte_to_line(dirty_max) + 2).min(total_lines);
    dirty_min = dirty_min.min(rope.line_to_byte(start_line));
    dirty_max = dirty_max.max(if end_line < total_lines {
        rope.line_to_byte(end_line)
    } else {
        new_len
    });

    if dirty_max.saturating_sub(dirty_min) * 2 >= new_len {
        let mut fresh = Vec::new();
        collect_code_spans(lang, new_tree.root_node(), rope, 0..new_len, &mut fresh);
        normalize_spans(&mut fresh);
        return Some((new_tree, fresh, None));
    }

    // O(log N) binary search for straddling spans in sorted, non-overlapping `spans`
    let mut cut_start = spans.partition_point(|s| s.byte_range.end <= dirty_min);
    let mut cut_end =
        cut_start + spans[cut_start..].partition_point(|s| s.byte_range.start < dirty_max);
    if cut_start < cut_end {
        dirty_min = dirty_min.min(spans[cut_start].byte_range.start);
        dirty_max = dirty_max.max(spans[cut_end - 1].byte_range.end.min(new_len));
    }

    let mut patch = Vec::new();
    collect_code_spans(
        lang,
        new_tree.root_node(),
        rope,
        dirty_min..dirty_max,
        &mut patch,
    );
    normalize_spans(&mut patch);

    if let (Some(first), Some(last)) = (patch.first(), patch.last()) {
        let mut p_min = dirty_min.min(first.byte_range.start);
        let mut p_max = dirty_max.max(last.byte_range.end).min(new_len);
        if p_min < dirty_min || p_max > dirty_max {
            cut_start = spans.partition_point(|s| s.byte_range.end <= p_min);
            cut_end = cut_start + spans[cut_start..].partition_point(|s| s.byte_range.start < p_max);
            if cut_start < cut_end {
                p_min = p_min.min(spans[cut_start].byte_range.start);
                p_max = p_max.max(spans[cut_end - 1].byte_range.end.min(new_len));
            }
            patch.clear();
            collect_code_spans(lang, new_tree.root_node(), rope, p_min..p_max, &mut patch);
            normalize_spans(&mut patch);
            // Re-sync cut bounds if the expanded patch still extends beyond p_min..p_max
            if let (Some(f2), Some(l2)) = (patch.first(), patch.last()) {
                let final_min = p_min.min(f2.byte_range.start);
                let final_max = p_max.max(l2.byte_range.end);
                if final_min < p_min {
                    cut_start = spans.partition_point(|s| s.byte_range.end <= final_min);
                }
                if final_max > p_max {
                    cut_end = cut_start
                        + spans[cut_start..].partition_point(|s| s.byte_range.start < final_max);
                }
            }
        }
    }

    // Splice sorted non-overlapping `patch` directly into `spans` (no global re-sort!).
    let final_dirty_min = patch
        .first()
        .map_or(dirty_min, |s| dirty_min.min(s.byte_range.start));
    let final_dirty_max = patch
        .last()
        .map_or(dirty_max, |s| dirty_max.max(s.byte_range.end))
        .min(new_len);
    spans.splice(cut_start..cut_end, patch);
    Some((new_tree, spans, Some(final_dirty_min..final_dirty_max)))
}

/// Collect syntax highlight spans overlapping `window` directly from either `&Rope` or `&str`.
pub(crate) fn collect_code_spans<S: SourceText + ?Sized>(
    language: SyntaxLanguage,
    root: Node<'_>,
    source: &S,
    window: Range<usize>,
    spans: &mut Vec<HighlightSpan>,
) {
    if window.start >= window.end {
        return;
    }
    let mut cursor = root.walk();
    let mut visited_children = false;

    loop {
        let node = cursor.node();
        if !visited_children {
            let nr = node.byte_range();
            if nr.end <= window.start || nr.start >= window.end {
                // Subtree completely disjoint from target window; skip children.
            } else if is_interpolated_or_escaped_string(language, node) {
                collect_string_with_children(language, node, source, window.clone(), spans);
            } else if let Some(atomic_scope) = classify_atomic_node(language, node) {
                spans.push(HighlightSpan {
                    byte_range: nr,
                    scope: atomic_scope,
                });
            } else if node.child_count() == 0 {
                let scope =
                    source.with_str(nr.clone(), |text| classify_leaf_node(language, node, text));
                if let Some(scope) = scope {
                    spans.push(HighlightSpan {
                        byte_range: nr,
                        scope,
                    });
                }
            } else if cursor.goto_first_child() {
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

/// Returns `true` when a string/template literal contains nested `escape_sequence`,
/// `template_substitution` (`${...}`), or Python `interpolation` (`{...}`) children
/// that should be highlighted with VS Code Dark+/Light+ fidelity instead of flattened.
fn is_interpolated_or_escaped_string(language: SyntaxLanguage, node: Node<'_>) -> bool {
    let kind = node.kind();
    if !matches!(
        kind,
        "template_string" | "string_literal" | "char_literal" | "string"
    ) {
        return false;
    }
    if language == SyntaxLanguage::Json
        && kind == "string"
        && let Some(parent) = node.parent()
        && parent.kind() == "pair"
        && parent
            .child_by_field_name("key")
            .is_some_and(|k| k.id() == node.id())
    {
        return false;
    }
    let count = node.child_count();
    for i in 0..count {
        if let Some(child) = node.child(i) {
            let ck = child.kind();
            if matches!(
                ck,
                "escape_sequence" | "template_substitution" | "interpolation"
            ) {
                return true;
            }
            if ck == "string_content" {
                let sub_count = child.child_count();
                for j in 0..sub_count {
                    if child
                        .child(j)
                        .is_some_and(|sc| sc.kind() == "escape_sequence")
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn collect_string_with_children<S: SourceText + ?Sized>(
    language: SyntaxLanguage,
    str_node: Node<'_>,
    source: &S,
    window: Range<usize>,
    spans: &mut Vec<HighlightSpan>,
) {
    let full = str_node.byte_range();
    let mut cursor_byte = full.start;
    let count = str_node.child_count();

    for i in 0..count {
        let Some(child) = str_node.child(i) else {
            continue;
        };
        let cr = child.byte_range();
        match child.kind() {
            "escape_sequence" => {
                if cursor_byte < cr.start {
                    spans.push(HighlightSpan {
                        byte_range: cursor_byte..cr.start,
                        scope: HighlightScope::String,
                    });
                }
                spans.push(HighlightSpan {
                    byte_range: cr.clone(),
                    scope: HighlightScope::Constant,
                });
                cursor_byte = cr.end;
            }
            "string_content" if child.child_count() > 0 => {
                let sub_count = child.child_count();
                for j in 0..sub_count {
                    if let Some(sc) = child.child(j)
                        && sc.kind() == "escape_sequence"
                    {
                        let sr = sc.byte_range();
                        if cursor_byte < sr.start {
                            spans.push(HighlightSpan {
                                byte_range: cursor_byte..sr.start,
                                scope: HighlightScope::String,
                            });
                        }
                        spans.push(HighlightSpan {
                            byte_range: sr.clone(),
                            scope: HighlightScope::Constant,
                        });
                        cursor_byte = sr.end;
                    }
                }
                if cursor_byte < cr.end {
                    spans.push(HighlightSpan {
                        byte_range: cursor_byte..cr.end,
                        scope: HighlightScope::String,
                    });
                    cursor_byte = cr.end;
                }
            }
            "template_substitution" | "interpolation" => {
                if cursor_byte < cr.start {
                    spans.push(HighlightSpan {
                        byte_range: cursor_byte..cr.start,
                        scope: HighlightScope::String,
                    });
                }
                let sub_count = child.child_count();
                for j in 0..sub_count {
                    if let Some(sub) = child.child(j) {
                        let sr = sub.byte_range();
                        if !sub.is_named() {
                            spans.push(HighlightSpan {
                                byte_range: sr,
                                scope: HighlightScope::Keyword,
                            });
                        } else {
                            collect_code_spans(language, sub, source, window.clone(), spans);
                        }
                    }
                }
                cursor_byte = cr.end;
            }
            _ => {}
        }
    }

    if cursor_byte < full.end {
        spans.push(HighlightSpan {
            byte_range: cursor_byte..full.end,
            scope: HighlightScope::String,
        });
    }
}

fn classify_atomic_node(language: SyntaxLanguage, node: Node<'_>) -> Option<HighlightScope> {
    let kind = node.kind();
    match kind {
        "line_comment" | "block_comment" | "comment" => return Some(HighlightScope::Comment),
        "string_literal"
        | "raw_string_literal"
        | "char_literal"
        | "template_string"
        | "regex" => return Some(HighlightScope::String),
        "attribute_item" | "inner_attribute_item" | "decorator" => {
            return Some(HighlightScope::Attribute);
        }
        "predefined_type" | "primitive_type" | "type_identifier" => {
            return Some(HighlightScope::Type);
        }
        _ => {}
    }

    if kind == "string" {
        if language == SyntaxLanguage::Json
            && let Some(parent) = node.parent()
            && parent.kind() == "pair"
            && let Some(key_node) = parent.child_by_field_name("key")
            && key_node.id() == node.id()
        {
            return Some(HighlightScope::Property);
        }
        return Some(HighlightScope::String);
    }

    None
}

fn is_callee_member_access(member_node: Node<'_>) -> bool {
    let Some(gp) = member_node.parent() else {
        return false;
    };
    matches!(gp.kind(), "call_expression" | "call" | "macro_invocation")
        && gp
            .child_by_field_name("function")
            .or_else(|| gp.child_by_field_name("macro"))
            .is_some_and(|f| f.id() == member_node.id())
}

fn classify_leaf_node(
    language: SyntaxLanguage,
    node: Node<'_>,
    text: &str,
) -> Option<HighlightScope> {
    let kind = node.kind();
    if text.trim().is_empty() {
        return None;
    }

    match kind {
        "integer_literal" | "float_literal" | "number" | "integer" | "float" => {
            return Some(HighlightScope::Number);
        }
        "boolean_literal" | "true" | "false" | "null" | "none" | "undefined" => {
            return Some(HighlightScope::Constant);
        }
        "escape_sequence" => return Some(HighlightScope::Constant),
        "type_identifier" | "primitive_type" | "predefined_type" => {
            return Some(HighlightScope::Type);
        }
        "property_identifier" | "field_identifier" => {
            if let Some(parent) = node.parent() {
                let pkind = parent.kind();
                if matches!(pkind, "member_expression" | "field_expression")
                    && parent
                        .child_by_field_name("property")
                        .or_else(|| parent.child_by_field_name("field"))
                        .is_some_and(|n| n.id() == node.id())
                    && is_callee_member_access(parent)
                {
                    return Some(HighlightScope::Function);
                }
                if pkind == "method_definition"
                    && parent
                        .child_by_field_name("name")
                        .is_some_and(|n| n.id() == node.id())
                {
                    return Some(HighlightScope::Function);
                }
                if pkind == "pair"
                    && parent
                        .child_by_field_name("key")
                        .is_some_and(|n| n.id() == node.id())
                    && parent.child_by_field_name("value").is_some_and(|v| {
                        matches!(v.kind(), "arrow_function" | "function_expression" | "function")
                    })
                {
                    return Some(HighlightScope::Function);
                }
            }
            return Some(HighlightScope::Property);
        }
        "shorthand_property_identifier" => return Some(HighlightScope::Property),
        "lifetime" | "label" => return Some(HighlightScope::Attribute),
        _ => {}
    }

    if matches!(
        kind,
        "identifier" | "shorthand_property_identifier_pattern" | "metavariable"
    ) {
        if let Some(scope) = classify_identifier_by_parent(node, text) {
            return Some(scope);
        }

        if language == SyntaxLanguage::Python {
            if matches!(text, "self" | "cls") {
                return Some(HighlightScope::Keyword);
            }
            if matches!(text, "True" | "False" | "None") {
                return Some(HighlightScope::Constant);
            }
            if matches!(
                text,
                "int" | "str" | "float" | "bool" | "bytes" | "list" | "dict" | "set" | "tuple"
                    | "object"
            ) {
                return Some(HighlightScope::Type);
            }
        }

        if text.len() > 1
            && text
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        {
            return Some(HighlightScope::Constant);
        }
        if matches!(
            language,
            SyntaxLanguage::Rust
                | SyntaxLanguage::TypeScript
                | SyntaxLanguage::Tsx
                | SyntaxLanguage::Jsx
                | SyntaxLanguage::JavaScript
                | SyntaxLanguage::Python
        ) && text.starts_with(|c: char| c.is_ascii_uppercase())
        {
            return Some(HighlightScope::Type);
        }
        return Some(HighlightScope::Variable);
    }

    if !node.is_named() {
        if text == "!"
            && node
                .parent()
                .is_some_and(|p| p.kind() == "macro_invocation")
        {
            return Some(HighlightScope::Function);
        }
        if matches!(text, "<" | ">" | "/" | "</" | "/>")
            && node.parent().is_some_and(|p| {
                let pk = p.kind();
                pk.starts_with("jsx_")
                    || matches!(
                        pk,
                        "type_arguments" | "type_parameters" | "generic_type" | "lifetime"
                    )
            })
        {
            return Some(HighlightScope::Punctuation);
        }
        if is_keyword(language, text) {
            return Some(HighlightScope::Keyword);
        }
        if is_operator(text) {
            return Some(HighlightScope::Operator);
        }
        if is_punctuation(text) {
            return Some(HighlightScope::Punctuation);
        }
    }

    match kind {
        "self" | "super" | "crate" | "mutable_specifier" | "this" => Some(HighlightScope::Keyword),
        _ => None,
    }
}

fn classify_identifier_by_parent(node: Node<'_>, text: &str) -> Option<HighlightScope> {
    let parent = node.parent()?;
    let pkind = parent.kind();

    if matches!(
        pkind,
        "jsx_opening_element" | "jsx_closing_element" | "jsx_self_closing_element"
    ) && parent
        .child_by_field_name("name")
        .is_some_and(|n| n.id() == node.id())
    {
        return Some(if text.starts_with(|c: char| c.is_ascii_uppercase()) {
            HighlightScope::Type
        } else {
            HighlightScope::Keyword
        });
    }

    if matches!(
        pkind,
        "function_item"
            | "function_declaration"
            | "function_definition"
            | "method_definition"
            | "function_signature"
            | "function_signature_item"
    ) && parent
        .child_by_field_name("name")
        .is_some_and(|n| n.id() == node.id())
    {
        return Some(HighlightScope::Function);
    }

    if pkind == "variable_declarator"
        && parent
            .child_by_field_name("name")
            .is_some_and(|n| n.id() == node.id())
        && parent.child_by_field_name("value").is_some_and(|v| {
            matches!(
                v.kind(),
                "arrow_function" | "function_expression" | "function" | "generator_function"
            )
        })
    {
        return Some(HighlightScope::Function);
    }

    if matches!(pkind, "call_expression" | "call" | "macro_invocation")
        && parent
            .child_by_field_name("function")
            .or_else(|| parent.child_by_field_name("macro"))
            .is_some_and(|n| n.id() == node.id())
    {
        if text.starts_with(|c: char| c.is_ascii_uppercase()) && pkind != "macro_invocation" {
            return Some(HighlightScope::Type);
        }
        return Some(HighlightScope::Function);
    }

    if pkind == "scoped_identifier"
        && parent
            .child_by_field_name("name")
            .is_some_and(|n| n.id() == node.id())
        && is_callee_member_access(parent)
    {
        return Some(HighlightScope::Function);
    }

    if pkind == "attribute"
        && parent
            .child_by_field_name("attribute")
            .is_some_and(|n| n.id() == node.id())
    {
        return Some(if is_callee_member_access(parent) {
            HighlightScope::Function
        } else {
            HighlightScope::Property
        });
    }

    if pkind == "keyword_argument"
        && parent
            .child_by_field_name("name")
            .is_some_and(|n| n.id() == node.id())
    {
        return Some(HighlightScope::Property);
    }

    if matches!(
        pkind,
        "class_definition"
            | "class_declaration"
            | "interface_declaration"
            | "type_alias_declaration"
            | "enum_declaration"
    ) && parent
        .child_by_field_name("name")
        .is_some_and(|n| n.id() == node.id())
    {
        return Some(HighlightScope::Type);
    }

    None
}

fn is_keyword(language: SyntaxLanguage, text: &str) -> bool {
    match language {
        SyntaxLanguage::Rust => matches!(
            text,
            "as" | "async" | "await" | "break" | "const" | "continue" | "crate" | "dyn" | "else"
                | "enum" | "extern" | "fn" | "for" | "if" | "impl" | "in" | "let" | "loop"
                | "match" | "mod" | "move" | "mut" | "pub" | "ref" | "return" | "self" | "Self"
                | "static" | "struct" | "super" | "trait" | "type" | "unsafe" | "use" | "where"
                | "while"
        ),
        SyntaxLanguage::TypeScript
        | SyntaxLanguage::Tsx
        | SyntaxLanguage::JavaScript
        | SyntaxLanguage::Jsx => matches!(
            text,
            "as" | "async" | "await" | "break" | "case" | "catch" | "class" | "const" | "continue"
                | "debugger" | "declare" | "default" | "delete" | "do" | "else" | "enum" | "export"
                | "extends" | "finally" | "for" | "from" | "function" | "get" | "if" | "implements"
                | "import" | "in" | "infer" | "instanceof" | "interface" | "is" | "keyof" | "let"
                | "namespace" | "new" | "of" | "package" | "private" | "protected" | "public"
                | "readonly" | "return" | "satisfies" | "set" | "static" | "super" | "switch"
                | "this" | "throw" | "try" | "type" | "typeof" | "var" | "void" | "while" | "with"
                | "yield"
        ),
        SyntaxLanguage::Python => matches!(
            text,
            "and" | "as" | "assert" | "async" | "await" | "break" | "class" | "continue" | "def"
                | "del" | "elif" | "else" | "except" | "finally" | "for" | "from" | "global"
                | "if" | "import" | "in" | "is" | "lambda" | "nonlocal" | "not" | "or" | "pass"
                | "raise" | "return" | "try" | "while" | "with" | "yield" | "match" | "case"
        ),
        SyntaxLanguage::Json | SyntaxLanguage::Markdown => false,
    }
}

fn is_operator(text: &str) -> bool {
    matches!(
        text,
        "+" | "-" | "*" | "/" | "%" | "=" | "==" | "!=" | "===" | "!==" | "<" | "<=" | ">" | ">="
            | "&&" | "||" | "!" | "&" | "|" | "^" | "~" | "<<" | ">>" | "=>" | "->" | "+=" | "-="
            | "*=" | "/=" | ".." | "..=" | "?" | "::" | "??" | "?."
    )
}

fn is_punctuation(text: &str) -> bool {
    matches!(
        text,
        "(" | ")" | "{" | "}" | "[" | "]" | "," | ";" | ":" | "."
    )
}
