//! Single source-of-truth writable document engine (`DocumentStore`), `ropey`-backed
//! `TextBuffer` with exact UTF-8 <-> UTF-16 CJK IME mapping, and background `tree-sitter`
//! syntax highlighter with automatic stale-revision cancellation. Zero GPUI dependencies.

pub mod buffer;
pub mod error;
pub mod highlight;
pub mod store;

pub const CRATE_NAME: &str = "aexus-doc";

pub use buffer::{
    DEFAULT_UNDO_COALESCE_WINDOW_MS, EditOp, TextBuffer, UTF8_BOM, UndoGroup, UndoStack,
    content_hash_64, detect_line_ending,
};
pub use error::DocError;
pub use highlight::{
    HighlightReadyCallback, HighlightScope, HighlightSpan, SyntaxHighlighter, SyntaxLanguage,
    highlight_sync,
};
pub use store::{DocChangeEvent, DocumentStore};
