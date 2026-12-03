//! Multi-Diff engine backed by `imara-diff` (`Algorithm::Histogram`), word/token-level
//! intra-line diff span computation, interactive hunk context expansion, local batched Git
//! collection, and transport-abstracted remote SSH Git diff collection.

pub mod git_collect;
pub mod histogram;
pub mod intraline;
pub mod remote_collect;

use std::ops::Range;
use std::path::PathBuf;

use aexus_contract::{DiffHunkSummary, HunkId, ResourceId};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use git_collect::{collect_git_diff, expand_file_diff_hunk_context};
pub use histogram::{
    compute_histogram_diff, compute_histogram_diff_with_context, expand_hunk_from_texts,
};
pub use intraline::{compute_hunk_intraline_map, compute_intraline_spans};
pub use remote_collect::{
    DEFAULT_MAX_REMOTE_DIFF_FILES, RemoteGitExecOutput, RemoteGitTransport,
    collect_remote_git_diff, collect_remote_git_diff_with, collect_remote_git_diff_with_limit,
};

/// Default number of surrounding context lines included in each unified diff hunk.
pub const DEFAULT_DIFF_CONTEXT_LINES: usize = 3;

#[derive(Debug, Error)]
pub enum DiffError {
    #[error("git command failed in {repo_root}: {message}")]
    GitCommandFailed { repo_root: PathBuf, message: String },
    #[error("failed to spawn git in {repo_root}: {source}")]
    GitSpawn {
        repo_root: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to read file {path}: {source}")]
    ReadFile {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("remote git diff failed: {message}")]
    RemoteCommandFailed { message: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    /// 1-based line number in the old document (`None` for `Added` lines).
    pub old_line: Option<usize>,
    /// 1-based line number in the new document (`None` for `Removed` lines).
    pub new_line: Option<usize>,
    /// Line text without trailing `\r\n` or `\n`.
    pub text: String,
}

/// UTF-8 byte sub-span within a `DiffLine::text` indicating whether that token range
/// was specifically inserted/deleted/modified within a paired intra-line diff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InlineDiffSpan {
    pub byte_range: Range<usize>,
    pub emphasized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub hunk_id: HunkId,
    pub resource: ResourceId,
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub header: String,
    pub lines: Vec<DiffLine>,
}

impl DiffHunk {
    pub fn to_summary(&self, reviewed: bool) -> DiffHunkSummary {
        DiffHunkSummary {
            hunk_id: self.hunk_id.clone(),
            resource: self.resource.clone(),
            old_start: self.old_start,
            old_lines: self.old_lines,
            new_start: self.new_start,
            new_lines: self.new_lines,
            header: self.header.clone(),
            reviewed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileChangeKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    Untracked,
}

impl FileChangeKind {
    /// Single-letter VS Code SCM badge (`M`, `A`, `D`, `R`, `U`).
    pub const fn badge_letter(self) -> &'static str {
        match self {
            Self::Modified => "M",
            Self::Added => "A",
            Self::Deleted => "D",
            Self::Renamed => "R",
            Self::Untracked => "U",
        }
    }

    /// Human-readable status label matching VS Code Source Control tooltips.
    pub const fn label(self) -> &'static str {
        match self {
            Self::Modified => "Modified",
            Self::Added => "Index Added",
            Self::Deleted => "Deleted",
            Self::Renamed => "Renamed",
            Self::Untracked => "Untracked",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDiff {
    pub resource: ResourceId,
    pub old_path: Option<String>,
    pub change_kind: FileChangeKind,
    pub hunks: Vec<DiffHunk>,
    pub additions: usize,
    pub deletions: usize,
    pub is_binary: bool,
}

impl FileDiff {
    pub fn to_hunk_summaries(&self, is_reviewed: impl Fn(&HunkId) -> bool) -> Vec<DiffHunkSummary> {
        self.hunks
            .iter()
            .map(|h| h.to_summary(is_reviewed(&h.hunk_id)))
            .collect()
    }
}
