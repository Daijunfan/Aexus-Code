//! Document symbol extraction and non-blocking debounced `SymbolIndex` worker.
//!
//! Powers Editor Breadcrumbs, Explorer `OUTLINE`, and `⇧⌘O` Go to Symbol without
//! blocking the UI thread or allocating full-document `String` copies (fixes PERF-01).

mod extract;
mod index;

use serde::{Deserialize, Serialize};

pub use extract::{extract_document_symbols, extract_document_symbols_rope};
pub use index::{DEFAULT_SYMBOL_DEBOUNCE_MS, SymbolIndex, SymbolReadyCallback};

/// Structural symbol classification matching VS Code symbol icon semantics.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SymbolKind {
    Function,
    Method,
    Struct,
    Class,
    Enum,
    Trait,
    Interface,
    Impl,
    Module,
    Constant,
    Heading,
    Section,
}

impl SymbolKind {
    /// Short iconic badge glyph matching VS Code symbol icon semantics.
    pub const fn badge_glyph(self) -> &'static str {
        match self {
            Self::Function => "ƒ",
            Self::Method => "m",
            Self::Struct => "S",
            Self::Class => "C",
            Self::Enum => "E",
            Self::Trait | Self::Interface => "I",
            Self::Impl => "◊",
            Self::Module => "M",
            Self::Constant => "K",
            Self::Heading => "#",
            Self::Section => "§",
        }
    }

    /// Human-readable symbol kind label.
    pub const fn label(self) -> &'static str {
        match self {
            Self::Function => "function",
            Self::Method => "method",
            Self::Struct => "struct",
            Self::Class => "class",
            Self::Enum => "enum",
            Self::Trait => "trait",
            Self::Interface => "interface",
            Self::Impl => "impl",
            Self::Module => "module",
            Self::Constant => "const",
            Self::Heading => "heading",
            Self::Section => "section",
        }
    }

    /// Authentic VS Code `symbolIcon.*Foreground` 24-bit RGB hex color (`0xRRGGBB`)
    /// for Dark Modern (`is_dark == true`) and Light Modern (`is_dark == false`).
    pub const fn color_rgb(self, is_dark: bool) -> u32 {
        match (self, is_dark) {
            (Self::Function | Self::Method, true) => 0xB180D7,
            (Self::Function | Self::Method, false) => 0x652D90,
            (Self::Struct | Self::Class | Self::Enum | Self::Impl, true) => 0xEE9D28,
            (Self::Struct | Self::Class | Self::Enum | Self::Impl, false) => 0xD67E00,
            (Self::Trait | Self::Interface, true) => 0x75BEFF,
            (Self::Trait | Self::Interface, false) => 0x007ACC,
            (Self::Module | Self::Section, true) => 0xCCCCCC,
            (Self::Module | Self::Section, false) => 0x616161,
            (Self::Constant, true) => 0x4FC1FF,
            (Self::Constant, false) => 0x0070C1,
            (Self::Heading, true) => 0x569CD6,
            (Self::Heading, false) => 0x0000FF,
        }
    }
}

/// A structural outline symbol extracted from a document.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocumentSymbol {
    pub name: String,
    pub kind: SymbolKind,
    /// 1-based line number where the symbol starts.
    pub line: usize,
    /// Visual nesting depth (0 = top-level, 1 = method/nested item).
    pub depth: usize,
}

/// Returns the most specific enclosing symbol at `cursor_line_1based` (for Breadcrumbs & Outline).
///
/// Assumes `symbols` are sorted in ascending `line` order (as guaranteed by
/// [`extract_document_symbols`] and [`extract_document_symbols_rope`]).
pub fn active_symbol_at_line(
    symbols: &[DocumentSymbol],
    cursor_line_1based: usize,
) -> Option<&DocumentSymbol> {
    let idx = symbols.partition_point(|sym| sym.line <= cursor_line_1based);
    idx.checked_sub(1).and_then(|i| symbols.get(i))
}
