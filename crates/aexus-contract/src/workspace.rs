use serde::{Deserialize, Serialize};

use crate::ids::{ResourceId, WorkspaceId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitFileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Untracked,
    Conflicted,
    Ignored,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceFolder {
    pub id: WorkspaceId,
    pub name: String,
    pub root: ResourceId,
    pub active: bool,
    pub added_at_ms: i64,
}

/// Enriched workspace entry returned by `workspace list` / `project list`,
/// preserving full JSON compatibility with [`WorkspaceFolder`] via `#[serde(flatten)]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceListItem {
    #[serde(flatten)]
    pub folder: WorkspaceFolder,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default)]
    pub session_count: usize,
    #[serde(default)]
    pub active_session_count: usize,
    #[serde(default)]
    pub hidden_session_count: usize,
}

impl WorkspaceListItem {
    pub fn from_folder(folder: WorkspaceFolder) -> Self {
        Self {
            folder,
            collapsed: false,
            sort_order: 0,
            session_count: 0,
            active_session_count: 0,
            hidden_session_count: 0,
        }
    }
}

/// Summary of local Git repository state for a workspace folder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceGitStatusSummary {
    pub branch: Option<String>,
    #[serde(default)]
    pub ahead: usize,
    #[serde(default)]
    pub behind: usize,
    #[serde(default)]
    pub staged: usize,
    #[serde(default)]
    pub unstaged: usize,
    #[serde(default)]
    pub untracked: usize,
}

/// Named session grouping inside an ADE project folder (backed by `workspace_session_groups`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdeSessionGroup {
    pub id: String,
    pub workspace_id: WorkspaceId,
    pub name: String,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub created_at_ms: i64,
    #[serde(default)]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_ms: Option<i64>,
    pub git_status: Option<GitFileStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchMatch {
    pub resource: ResourceId,
    pub line: usize,
    pub column: usize,
    pub line_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeInfo {
    pub path: String,
    pub branch: Option<String>,
    pub head_sha: String,
    pub is_main: bool,
    pub is_detached: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JumpItemKind {
    File,
    Workspace,
    Host,
    Terminal,
    Session,
    Surface,
    Command,
    Symbol,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JumpItem {
    pub kind: JumpItemKind,
    pub title: String,
    pub subtitle: Option<String>,
    pub target_uri: String,
    pub score: i64,
}
