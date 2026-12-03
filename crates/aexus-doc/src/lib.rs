//! Single source-of-truth writable document engine (`DocumentStore`), `ropey`-backed
//! `TextBuffer` with exact UTF-8 <-> UTF-16 CJK IME mapping, streaming Rope search,
//! syntax-aware bracket matching, background `tree-sitter` & unified lexical syntax
//! highlighting, and debounced off-thread symbol extraction (`SymbolIndex`).
//! Zero GPUI dependencies.

pub mod buffer;
pub mod error;
pub mod highlight;
pub mod store;
pub mod symbols;

pub const CRATE_NAME: &str = "aexus-doc";

pub use buffer::{
    DEFAULT_UNDO_COALESCE_WINDOW_MS, EditOp, FindOptions, TextBuffer, UTF8_BOM, UndoGroup,
    UndoStack, content_hash_64, detect_line_ending, find_all_matches_in_rope, find_next_in_rope,
    find_prev_in_rope, rope_content_hash_64,
};
pub use error::DocError;
pub use highlight::{
    HighlightBackend, HighlightReadyCallback, HighlightScope, HighlightSpan, LexicalLanguage,
    SyntaxHighlighter, SyntaxLanguage, detect_language_id, highlight_lexical_str, highlight_sync,
    lex_line_spans,
};
pub use store::{DocChangeEvent, DocumentStore};
pub use symbols::{
    DEFAULT_SYMBOL_DEBOUNCE_MS, DocumentSymbol, SymbolIndex, SymbolKind, SymbolReadyCallback,
    active_symbol_at_line, extract_document_symbols, extract_document_symbols_rope,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RasterImageFormat {
    Png,
    Jpeg,
    Webp,
    Gif,
    Bmp,
    Tiff,
}

impl RasterImageFormat {
    pub fn from_path(path: impl AsRef<std::path::Path>) -> Option<Self> {
        Some(match path.as_ref().extension()?.to_str()?.to_ascii_lowercase().as_str() {
            "png" => Self::Png,
            "jpg" | "jpeg" => Self::Jpeg,
            "webp" => Self::Webp,
            "gif" => Self::Gif,
            "bmp" => Self::Bmp,
            "tif" | "tiff" => Self::Tiff,
            _ => return None,
        })
    }
}
