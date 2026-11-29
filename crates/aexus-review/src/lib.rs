//! Multi-Diff engine (`imara-diff` Histogram + local git diff),
//! true editable ±8-line overlapping-merge multi-file slice Multibuffer,
//! reviewed-hunk tracking, and Review Basket export.
//!
//! Zero GPUI dependencies.

pub mod basket;
pub mod diff;
pub mod excerpt;

pub const CRATE_NAME: &str = "aexus-review";

pub use basket::{ReviewBasket, ReviewBasketSnapshot, ReviewBundleExport, ReviewedChangeCallback};
pub use diff::{
    DEFAULT_DIFF_CONTEXT_LINES, DiffError, DiffHunk, DiffLine, DiffLineKind, FileChangeKind,
    FileDiff, collect_git_diff, compute_histogram_diff, compute_histogram_diff_with_context,
};
pub use excerpt::{
    DocumentLineInfo, Excerpt, ExcerptProjection, MultibufferDocumentStore, MultibufferError,
    MultibufferProjection, MultibufferRow, MultibufferSession, merge_expanded_ranges,
};
