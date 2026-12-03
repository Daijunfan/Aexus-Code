use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::ids::{DocRevision, DocumentId, HunkId, ResourceId, ReviewNoteId};

/// Default ±8-line context window for cross-file editable multibuffer slices.
pub const DEFAULT_EXCERPT_CONTEXT_LINES: usize = 8;

const fn default_excerpt_context_lines() -> usize {
    DEFAULT_EXCERPT_CONTEXT_LINES
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LineEnding {
    #[default]
    Lf,
    CrLf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EditorTabSummary {
    pub document_id: DocumentId,
    pub resource: ResourceId,
    pub title: String,
    pub language_id: Option<String>,
    pub dirty: bool,
    pub active: bool,
    pub pinned: bool,
    pub revision: DocRevision,
    pub line_ending: LineEnding,
    pub line_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExcerptSliceRequest {
    pub resource: ResourceId,
    pub start_line: usize,
    pub end_line: usize,
    #[serde(default = "default_excerpt_context_lines")]
    pub context_lines: usize,
}

impl ExcerptSliceRequest {
    pub fn new(resource: ResourceId, start_line: usize, end_line: usize) -> Self {
        Self {
            resource,
            start_line,
            end_line,
            context_lines: DEFAULT_EXCERPT_CONTEXT_LINES,
        }
    }

    pub const fn with_context(
        resource: ResourceId,
        start_line: usize,
        end_line: usize,
        context_lines: usize,
    ) -> Self {
        Self {
            resource,
            start_line,
            end_line,
            context_lines,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffScope {
    Staged,
    Working,
    #[default]
    All,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunkSummary {
    pub hunk_id: HunkId,
    pub resource: ResourceId,
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub header: String,
    pub reviewed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewNote {
    pub id: ReviewNoteId,
    pub resource: ResourceId,
    pub hunk_id: Option<HunkId>,
    pub line: usize,
    pub body: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveFileOutcome {
    pub resource: ResourceId,
    pub ok: bool,
    pub error: Option<String>,
    pub new_revision: Option<DocRevision>,
}
