use super::{HighlightScope, HighlightSpan};

pub(super) const RUST_KW: &[&str] = &[
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
    "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut",
    "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "type",
    "unsafe", "use", "where", "while",
];

const RUST_PRIMITIVE_TYPES: &[&str] = &[
    "bool", "char", "str", "u8", "u16", "u32", "u64", "u128", "usize", "i8", "i16", "i32", "i64",
    "i128", "isize", "f32", "f64",
];

const TS_JS_KW: &[&str] = &[
    "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
    "debugger", "declare", "default", "delete", "do", "else", "enum", "export", "extends",
    "finally", "for", "from", "function", "get", "if", "implements", "import", "in", "infer",
    "instanceof", "interface", "is", "keyof", "let", "namespace", "new", "of", "override",
    "private", "protected", "public", "readonly", "return", "satisfies", "set", "static", "super",
    "switch", "this", "throw", "try", "type", "typeof", "var", "void", "while", "with", "yield",
];

const TS_JS_BUILTIN_TYPES: &[&str] = &[
    "any", "bigint", "boolean", "never", "number", "object", "string", "symbol", "unknown",
];

pub(super) const PYTHON_KW: &[&str] = &[
    "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def", "del",
    "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is",
    "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "self", "cls", "try",
    "type", "while", "with", "yield",
];

pub(super) const SWIFT_KW: &[&str] = &[
    "import", "struct", "class", "enum", "protocol", "extension", "func", "var", "let", "if",
    "else", "guard", "switch", "case", "default", "for", "in", "while", "repeat", "return",
    "break", "continue", "throw", "throws", "rethrows", "try", "catch", "do", "async", "await",
    "public", "private", "internal", "fileprivate", "open", "static", "final", "mutating",
    "nonmutating", "override", "init", "deinit", "self", "Self", "super", "some", "any", "where",
    "typealias", "associatedtype", "actor", "weak", "unowned", "defer", "inout", "is", "as",
];

pub(super) const CSTYLE_KW: &[&str] = &[
    "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue",
    "return", "struct", "class", "enum", "union", "typedef", "const", "static", "extern",
    "inline", "void", "int", "long", "short", "char", "float", "double", "bool", "auto",
    "namespace", "using", "template", "typename", "public", "private", "protected", "virtual",
    "override", "new", "delete", "func", "package", "import", "type", "interface", "map", "chan",
    "go", "defer", "select", "range", "var", "sizeof", "constexpr", "fn", "pub", "let", "mut",
    "final", "abstract", "extends", "implements", "try", "catch", "throw", "async", "await",
];

const SHELL_KW: &[&str] = &[
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case",
    "esac", "function", "local", "export", "readonly", "return", "exit", "set", "unset", "shift",
    "echo", "printf", "cd", "source", "FROM", "RUN", "CMD", "ENTRYPOINT", "COPY", "ADD", "ENV",
    "ARG", "WORKDIR", "EXPOSE", "USER", "VOLUME",
];

const SQL_KW: &[&str] = &[
    "select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create",
    "table", "index", "view", "drop", "alter", "add", "column", "primary", "key", "foreign",
    "references", "unique", "not", "null", "default", "join", "inner", "left", "right", "outer",
    "on", "as", "and", "or", "in", "is", "like", "between", "order", "by", "group", "having",
    "limit", "offset", "distinct", "union", "all", "exists", "case", "when", "then", "else", "end",
    "begin", "commit", "rollback", "pragma", "with", "returning",
];

#[inline]
pub(super) fn push_lex_span(
    out: &mut Vec<HighlightSpan>,
    base: usize,
    start: usize,
    end: usize,
    scope: HighlightScope,
) {
    if start < end {
        out.push(HighlightSpan {
            byte_range: (base + start)..(base + end),
            scope,
        });
    }
}

pub(super) fn lex_rust_line(
    line: &str,
    base: usize,
    in_block_comment: &mut bool,
    out: &mut Vec<HighlightSpan>,
) {
    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        let b = bytes[i];
        if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
            push_lex_span(out, base, i, len, HighlightScope::Comment);
            return;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            if let Some(rel_end) = line[(i + 2)..].find("*/") {
                let end = i + 2 + rel_end + 2;
                push_lex_span(out, base, i, end, HighlightScope::Comment);
                i = end;
                continue;
            }
            push_lex_span(out, base, i, len, HighlightScope::Comment);
            *in_block_comment = true;
            return;
        }
        if (b == b'r' || (matches!(b, b'b' | b'c') && bytes.get(i + 1) == Some(&b'r')))
            && !(i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_'))
        {
            let r_pos = if b == b'r' { i } else { i + 1 };
            let mut hashes = 0usize;
            let mut j = r_pos + 1;
            while j < len && bytes[j] == b'#' {
                hashes += 1;
                j += 1;
            }
            if j < len && bytes[j] == b'"' {
                let start = i;
                j += 1;
                while j < len {
                    if bytes[j] == b'"' {
                        let mut ch_cnt = 0usize;
                        while ch_cnt < hashes && bytes.get(j + 1 + ch_cnt) == Some(&b'#') {
                            ch_cnt += 1;
                        }
                        if ch_cnt == hashes {
                            j += 1 + hashes;
                            break;
                        }
                    }
                    j += 1;
                }
                push_lex_span(out, base, start, j, HighlightScope::String);
                i = j;
                continue;
            }
        }
        if b == b'"' {
            let start = i;
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::String);
            continue;
        }
        if b == b'\'' {
            if bytes.get(i + 1) == Some(&b'\\') {
                let start = i;
                i = (i + 3).min(len);
                while i < len && bytes[i] != b'\'' {
                    i += 1;
                }
                i = (i + 1).min(len);
                push_lex_span(out, base, start, i, HighlightScope::String);
                continue;
            }
            if i + 1 < len
                && line.is_char_boundary(i + 1)
                && let Some(ch) = line[i + 1..].chars().next()
                && ch != '\''
            {
                let after = i + 1 + ch.len_utf8();
                if bytes.get(after) == Some(&b'\'') {
                    push_lex_span(out, base, i, after + 1, HighlightScope::String);
                    i = after + 1;
                    continue;
                }
            }
            if bytes
                .get(i + 1)
                .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_')
            {
                let start = i;
                i += 1;
                while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                push_lex_span(out, base, start, i, HighlightScope::Attribute);
                continue;
            }
            i += 1;
            continue;
        }
        if b.is_ascii_digit() {
            let start = i;
            while i < len && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'.' | b'_')) {
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::Number);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &line[start..i];
            if matches!(word, "true" | "false") {
                push_lex_span(out, base, start, i, HighlightScope::Constant);
            } else if RUST_KW.contains(&word) {
                push_lex_span(out, base, start, i, HighlightScope::Keyword);
            } else if RUST_PRIMITIVE_TYPES.contains(&word) {
                push_lex_span(out, base, start, i, HighlightScope::Type);
            } else if bytes.get(i) == Some(&b'!') {
                i += 1;
                push_lex_span(out, base, start, i, HighlightScope::Function);
            } else if bytes.get(i) == Some(&b'(') {
                push_lex_span(out, base, start, i, HighlightScope::Function);
            } else if word.starts_with(|c: char| c.is_ascii_uppercase()) {
                push_lex_span(out, base, start, i, HighlightScope::Type);
            }
            continue;
        }
        i += 1;
    }
}

pub(super) fn lex_ts_js_line(
    line: &str,
    base: usize,
    in_block_comment: &mut bool,
    out: &mut Vec<HighlightSpan>,
) {
    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        let b = bytes[i];
        if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
            push_lex_span(out, base, i, len, HighlightScope::Comment);
            return;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            if let Some(rel_end) = line[(i + 2)..].find("*/") {
                let end = i + 2 + rel_end + 2;
                push_lex_span(out, base, i, end, HighlightScope::Comment);
                i = end;
                continue;
            }
            push_lex_span(out, base, i, len, HighlightScope::Comment);
            *in_block_comment = true;
            return;
        }
        if matches!(b, b'"' | b'\'' | b'`') {
            let q = b;
            let start = i;
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::String);
            continue;
        }
        if b == b'@' && bytes.get(i + 1).is_some_and(u8::is_ascii_alphabetic) {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::Attribute);
            continue;
        }
        if b.is_ascii_digit() {
            let start = i;
            while i < len && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'.' | b'_')) {
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::Number);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' || b == b'$' {
            let start = i;
            while i < len
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
            {
                i += 1;
            }
            let word = &line[start..i];
            if matches!(word, "true" | "false" | "null" | "undefined") {
                push_lex_span(out, base, start, i, HighlightScope::Constant);
            } else if TS_JS_KW.contains(&word) {
                push_lex_span(out, base, start, i, HighlightScope::Keyword);
            } else if TS_JS_BUILTIN_TYPES.contains(&word) {
                push_lex_span(out, base, start, i, HighlightScope::Type);
            } else if bytes.get(i) == Some(&b'(') {
                push_lex_span(out, base, start, i, HighlightScope::Function);
            } else if word.starts_with(|c: char| c.is_ascii_uppercase()) {
                push_lex_span(out, base, start, i, HighlightScope::Type);
            }
            continue;
        }
        i += 1;
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn lex_generic_tokens(
    s: &str,
    base: usize,
    hash_comment: Option<u8>,
    keywords: &[&str],
    constants: &[&str],
    allow_at_attr: bool,
    c_comments: bool,
    in_block_comment: &mut bool,
    out: &mut Vec<HighlightSpan>,
) {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if Some(b) == hash_comment {
            push_lex_span(out, base, i, bytes.len(), HighlightScope::Comment);
            return;
        }
        if c_comments && b == b'/' && bytes.get(i + 1) == Some(&b'/') {
            push_lex_span(out, base, i, bytes.len(), HighlightScope::Comment);
            return;
        }
        if c_comments && b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            if let Some(rel_end) = s[(i + 2)..].find("*/") {
                let end = i + 2 + rel_end + 2;
                push_lex_span(out, base, i, end, HighlightScope::Comment);
                i = end;
                continue;
            }
            push_lex_span(out, base, i, bytes.len(), HighlightScope::Comment);
            *in_block_comment = true;
            return;
        }
        if b == b'"' || b == b'\'' {
            let q = b;
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::String);
            continue;
        }
        if allow_at_attr && b == b'@' && bytes.get(i + 1).is_some_and(u8::is_ascii_alphabetic) {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::Attribute);
            continue;
        }
        if b.is_ascii_digit()
            || (b == b'-' && bytes.get(i + 1).is_some_and(u8::is_ascii_digit))
        {
            let start = i;
            i += 1;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'.' | b'_' | b'%'))
            {
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::Number);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &s[start..i];
            if constants.contains(&word) {
                push_lex_span(out, base, start, i, HighlightScope::Constant);
            } else if keywords.contains(&word) {
                push_lex_span(out, base, start, i, HighlightScope::Keyword);
            } else if bytes.get(i) == Some(&b'(') {
                push_lex_span(out, base, start, i, HighlightScope::Function);
            } else if word.starts_with(|c: char| c.is_ascii_uppercase()) {
                push_lex_span(out, base, start, i, HighlightScope::Type);
            }
            continue;
        }
        i += 1;
    }
}

pub(super) fn lex_shell_tokens(line: &str, base: usize, out: &mut Vec<HighlightSpan>) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' && (i == 0 || bytes[i - 1].is_ascii_whitespace()) {
            push_lex_span(out, base, i, bytes.len(), HighlightScope::Comment);
            return;
        }
        if b == b'"' || b == b'\'' {
            let q = b;
            let start = i;
            i += 1;
            while i < bytes.len() {
                if q == b'"' && bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::String);
            continue;
        }
        if b == b'$' {
            let start = i;
            i += 1;
            if bytes.get(i) == Some(&b'{') {
                while i < bytes.len() && bytes[i] != b'}' {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'?' | b'@'))
                {
                    i += 1;
                }
            }
            push_lex_span(out, base, start, i, HighlightScope::Variable);
            continue;
        }
        if b.is_ascii_digit() {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::Number);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'-'))
            {
                i += 1;
            }
            let word = &line[start..i];
            if bytes.get(i) == Some(&b'=') {
                push_lex_span(out, base, start, i, HighlightScope::Property);
            } else if matches!(word, "true" | "false") {
                push_lex_span(out, base, start, i, HighlightScope::Constant);
            } else if SHELL_KW.contains(&word) {
                push_lex_span(out, base, start, i, HighlightScope::Keyword);
            }
            continue;
        }
        i += 1;
    }
}

pub(super) fn lex_sql_tokens(
    line: &str,
    base: usize,
    in_block_comment: &mut bool,
    out: &mut Vec<HighlightSpan>,
) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'-' && bytes.get(i + 1) == Some(&b'-') {
            push_lex_span(out, base, i, bytes.len(), HighlightScope::Comment);
            return;
        }
        if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
            if let Some(rel_end) = line[(i + 2)..].find("*/") {
                let end = i + 2 + rel_end + 2;
                push_lex_span(out, base, i, end, HighlightScope::Comment);
                i = end;
                continue;
            }
            push_lex_span(out, base, i, bytes.len(), HighlightScope::Comment);
            *in_block_comment = true;
            return;
        }
        if bytes[i] == b'\'' || bytes[i] == b'"' {
            let q = bytes[i];
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == q {
                    i += 1;
                    if bytes.get(i) == Some(&q) {
                        i += 1;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::String);
            continue;
        }
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            push_lex_span(out, base, start, i, HighlightScope::Number);
            continue;
        }
        if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &line[start..i];
            if word.eq_ignore_ascii_case("true")
                || word.eq_ignore_ascii_case("false")
                || word.eq_ignore_ascii_case("null")
            {
                push_lex_span(out, base, start, i, HighlightScope::Constant);
            } else if SQL_KW.iter().any(|kw| kw.eq_ignore_ascii_case(word)) {
                push_lex_span(out, base, start, i, HighlightScope::Keyword);
            } else if bytes.get(i) == Some(&b'(') {
                push_lex_span(out, base, start, i, HighlightScope::Function);
            }
            continue;
        }
        i += 1;
    }
}
