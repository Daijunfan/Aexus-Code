//! Multi-Diff engine (`imara-diff` Histogram + local/remote git diff),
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
    DEFAULT_DIFF_CONTEXT_LINES, DEFAULT_MAX_REMOTE_DIFF_FILES, DiffError, DiffHunk, DiffLine,
    DiffLineKind, FileChangeKind, FileDiff, InlineDiffSpan, RemoteGitExecOutput,
    RemoteGitTransport, collect_git_diff, collect_remote_git_diff, collect_remote_git_diff_with,
    collect_remote_git_diff_with_limit, compute_histogram_diff,
    compute_histogram_diff_with_context, compute_hunk_intraline_map, compute_intraline_spans,
    expand_file_diff_hunk_context, expand_hunk_from_texts,
};
pub use excerpt::{
    DocumentLineInfo, Excerpt, MultibufferDocumentStore, MultibufferError, MultibufferProjection,
    MultibufferRow, MultibufferSession, merge_expanded_ranges,
};
