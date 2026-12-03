pub mod lexical;
mod lexical_code;
mod markdown;
mod tree_sitter;
mod worker;

use std::collections::HashMap;
use std::ops::Range;
use std::path::Path;

use ropey::Rope;
use serde::{Deserialize, Serialize};
use ::tree_sitter::{Language, Parser};

pub use lexical::{LexicalLanguage, highlight_lexical_str, lex_line_spans};
pub use worker::{HighlightReadyCallback, SyntaxHighlighter};

/// Semantic syntax highlight scope aligned with `aexus-design` token palettes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HighlightScope {
    Keyword,
    String,
    Type,
    Function,
    Comment,
    Number,
    Operator,
    Property,
    Constant,
    Punctuation,
    Variable,
    Attribute,
    Heading,
    Emphasis,
    Strong,
    Link,
    Code,
}

/// A non-overlapping syntax highlight span in UTF-8 byte coordinates of the normalized buffer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HighlightSpan {
    pub byte_range: Range<usize>,
    pub scope: HighlightScope,
}

/// Supported tree-sitter languages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyntaxLanguage {
    Rust,
    TypeScript,
    Tsx,
    JavaScript,
    Jsx,
    Json,
    Python,
    Markdown,
}

impl SyntaxLanguage {
    /// Detect language from a file path's extension (case-insensitive).
    pub fn from_path(path: &str) -> Option<Self> {
        let ext = Path::new(path).extension()?.to_str()?;
        Self::from_extension(ext)
    }

    /// Detect language from a file extension (without leading dot, case-insensitive).
    pub fn from_extension(ext: &str) -> Option<Self> {
        match ext.to_ascii_lowercase().as_str() {
            "rs" => Some(Self::Rust),
            "ts" | "mts" | "cts" => Some(Self::TypeScript),
            "tsx" => Some(Self::Tsx),
            "js" | "mjs" | "cjs" => Some(Self::JavaScript),
            "jsx" => Some(Self::Jsx),
            "json" | "jsonc" => Some(Self::Json),
            "py" | "pyi" => Some(Self::Python),
            "md" | "markdown" => Some(Self::Markdown),
            _ => None,
        }
    }

    pub fn language_id(self) -> &'static str {
        match self {
            Self::Rust => "rust",
            Self::TypeScript => "typescript",
            Self::Tsx => "tsx",
            Self::JavaScript => "javascript",
            Self::Jsx => "jsx",
            Self::Json => "json",
            Self::Python => "python",
            Self::Markdown => "markdown",
        }
    }

    pub fn ts_language(self) -> Language {
        match self {
            Self::Rust => tree_sitter_rust::LANGUAGE.into(),
            Self::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Self::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Self::JavaScript | Self::Jsx => tree_sitter_javascript::LANGUAGE.into(),
            Self::Json => tree_sitter_json::LANGUAGE.into(),
            Self::Python => tree_sitter_python::LANGUAGE.into(),
            Self::Markdown => tree_sitter_md::LANGUAGE.into(),
        }
    }
}

/// Detect canonical VS Code language ID from a file path (covering both `tree-sitter`
/// languages and common configuration/systems languages). Returns `None` for plain text
/// or unrecognized extensions.
pub fn detect_language_id(path: &str) -> Option<&'static str> {
    if let Some(ts_lang) = SyntaxLanguage::from_path(path) {
        return Some(ts_lang.language_id());
    }
    let p = Path::new(path);
    let file_name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match file_name.as_str() {
        ".gitignore" | ".dockerignore" | ".npmignore" | ".eslintignore" | ".prettierignore" => {
            return Some("ignore");
        }
        "dockerfile" => return Some("dockerfile"),
        "makefile" | "gnumakefile" => return Some("makefile"),
        ".bashrc" | ".zshrc" | ".bash_profile" | ".zprofile" | ".env" | ".env.local"
        | ".env.example" => return Some("shell"),
        "cargo.lock" => return Some("toml"),
        _ => {}
    }
    let ext = p.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "gitignore" | "ignore" => Some("ignore"),
        "toml" | "ini" | "cfg" => Some("toml"),
        "yaml" | "yml" => Some("yaml"),
        "sh" | "bash" | "zsh" | "fish" | "env" => Some("shell"),
        "css" | "scss" | "less" => Some("css"),
        "html" | "htm" => Some("html"),
        "xml" | "svg" | "plist" => Some("xml"),
        "swift" => Some("swift"),
        "c" | "h" => Some("c"),
        "cpp" | "cc" | "cxx" | "hpp" | "hh" => Some("cpp"),
        "go" => Some("go"),
        "java" => Some("java"),
        "kt" => Some("kotlin"),
        "cs" => Some("csharp"),
        "zig" => Some("zig"),
        "dart" => Some("dart"),
        "sql" => Some("sql"),
        _ => None,
    }
}

/// Backend selected for background or synchronous syntax highlighting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HighlightBackend {
    TreeSitter(SyntaxLanguage),
    Lexical(LexicalLanguage),
}

impl HighlightBackend {
    /// Detect the best syntax highlighting backend for `path` (Tree-sitter where available,
    /// multi-line state-aware lexical highlighter for config/systems languages).
    pub fn from_path(path: &str) -> Option<Self> {
        if let Some(ts) = SyntaxLanguage::from_path(path) {
            return Some(Self::TreeSitter(ts));
        }
        match detect_language_id(path)? {
            "ignore" => Some(Self::Lexical(LexicalLanguage::GitIgnore)),
            "toml" => Some(Self::Lexical(LexicalLanguage::Toml)),
            "yaml" => Some(Self::Lexical(LexicalLanguage::Yaml)),
            "shell" | "dockerfile" | "makefile" => Some(Self::Lexical(LexicalLanguage::Shell)),
            "css" => Some(Self::Lexical(LexicalLanguage::Css)),
            "html" | "xml" => Some(Self::Lexical(LexicalLanguage::Html)),
            "swift" => Some(Self::Lexical(LexicalLanguage::Swift)),
            "c" | "cpp" | "go" | "java" | "kotlin" | "csharp" | "zig" | "dart" => {
                Some(Self::Lexical(LexicalLanguage::CStyle))
            }
            "sql" => Some(Self::Lexical(LexicalLanguage::Sql)),
            _ => None,
        }
    }
}

/// Zero-copy source text abstraction shared by `&str` (fenced blocks, sync calls) and `&Rope`.
pub(crate) trait SourceText {
    fn with_str<R>(&self, range: Range<usize>, f: impl FnOnce(&str) -> R) -> R;
}

impl SourceText for str {
    #[inline]
    fn with_str<R>(&self, range: Range<usize>, f: impl FnOnce(&str) -> R) -> R {
        if range.start >= range.end
            || range.end > self.len()
            || !self.is_char_boundary(range.start)
            || !self.is_char_boundary(range.end)
        {
            return f("");
        }
        f(&self[range])
    }
}

impl SourceText for Rope {
    #[inline]
    fn with_str<R>(&self, range: Range<usize>, f: impl FnOnce(&str) -> R) -> R {
        let len = Rope::len_bytes(self);
        if range.start >= range.end || range.end > len {
            return f("");
        }
        let Ok(start_char) = self.try_byte_to_char(range.start) else {
            return f("");
        };
        let Ok(end_char) = self.try_byte_to_char(range.end) else {
            return f("");
        };
        if start_char >= end_char
            || self.char_to_byte(start_char) != range.start
            || self.char_to_byte(end_char) != range.end
        {
            return f("");
        }
        let slice = self.slice(start_char..end_char);
        if let Some(s) = slice.as_str() {
            f(s)
        } else {
            let owned = slice.to_string();
            f(&owned)
        }
    }
}

/// Synchronously highlight `source` using `tree-sitter`, returning sorted, non-overlapping spans.
pub fn highlight_sync(language: SyntaxLanguage, source: &str) -> Vec<HighlightSpan> {
    let mut parser = Parser::new();
    if parser.set_language(&language.ts_language()).is_err() {
        return Vec::new();
    }
    let Some(tree) = parser.parse(source, None) else {
        return Vec::new();
    };

    let mut spans = Vec::new();
    if language == SyntaxLanguage::Markdown {
        let mut inline_parser = Parser::new();
        let _ = inline_parser.set_language(&tree_sitter_md::INLINE_LANGUAGE.into());
        let mut sub_parsers = HashMap::new();
        markdown::collect_markdown_spans(
            tree.root_node(),
            source,
            &mut inline_parser,
            &mut sub_parsers,
            &mut spans,
        );
    } else {
        tree_sitter::collect_code_spans(
            language,
            tree.root_node(),
            source,
            0..source.len(),
            &mut spans,
        );
    }

    normalize_spans(&mut spans);
    spans
}

/// Ensure spans are sorted by `start` and non-overlapping (keeping first/most specific span).
pub(crate) fn normalize_spans(spans: &mut Vec<HighlightSpan>) {
    spans.retain(|s| s.byte_range.start < s.byte_range.end);
    spans.sort_by(|a, b| {
        a.byte_range
            .start
            .cmp(&b.byte_range.start)
            .then_with(|| a.byte_range.end.cmp(&b.byte_range.end))
    });
    let mut out: Vec<HighlightSpan> = Vec::with_capacity(spans.len());
    for span in spans.drain(..) {
        if let Some(prev) = out.last_mut() {
            if span.byte_range.end <= prev.byte_range.end {
                continue;
            }
            if span.byte_range.start < prev.byte_range.end {
                if prev.scope == span.scope {
                    prev.byte_range.end = span.byte_range.end;
                } else {
                    let prev_end = prev.byte_range.end;
                    out.push(HighlightSpan {
                        byte_range: prev_end..span.byte_range.end,
                        scope: span.scope,
                    });
                }
                continue;
            }
        }
        out.push(span);
    }
    *spans = out;
}
