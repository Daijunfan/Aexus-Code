//! Unified local filesystem utilities, `.gitignore`-aware directory listing,
//! ripgrep workspace search, debounced file watching, local Git operations & worktrees
//! (with macOS APFS `clonefile` CoW support), and OmniJump fuzzy indexing.
//!
//! Zero GPUI dependencies — cross-platform (macOS, Windows, Linux).

pub mod git;
pub mod omni_jump;
pub mod path;
pub mod search;
pub mod tree;
pub mod watcher;
pub mod worktree;

pub const CRATE_NAME: &str = "aexus-fs";

pub use git::{
    GitChangeEntry, GitHeadBaseline, GitStatusSummary, detect_git_branch, git_commit,
    git_discard_all, git_discard_paths, git_head_baseline_for_file, git_head_file_content,
    git_head_file_content_async, git_stage_all, git_stage_paths, git_status_short_and_diff,
    git_status_summary, git_status_summary_async, git_unstage_all, git_unstage_paths,
    git_worktree_prune, git_worktree_remove_or_prune, parse_git_status_porcelain_branch_z,
    resolve_git_admin_dir,
};
pub use omni_jump::{
    DEFAULT_MAX_INDEXED_FILES, OmniJumpIndex, builtin_app_commands, command_shortcut_keycaps,
    fuzzy_highlight_byte_ranges, fuzzy_match_byte_indices, fuzzy_match_ranges, fuzzy_score,
};
pub use path::{
    join_normalized, local_resource, normalize_local_path, normalize_remote_path,
    read_file_bytes, read_file_string, relative_display_path, relative_display_str,
    remote_resource, resource_to_local_path, write_file_atomic, write_string_atomic,
};
pub use search::{
    CompiledLineMatcher, DEFAULT_MAX_SEARCH_FILESIZE, SearchOptions, find_line_match_ranges,
    search_workspace, search_workspace_async, search_workspace_with_options,
    search_workspace_with_options_cancellable,
};
pub use tree::{
    classify_porcelain_xy, git_status_map, list_directory, list_directory_with_git,
    parse_git_status_porcelain_z, sort_entries, walk_workspace_files,
};
pub use watcher::{DEFAULT_WATCHER_DEBOUNCE, FsChangeEvent, FsChangeKind, WorkspaceWatcher};
pub use worktree::{
    CloneMethod, WorktreeManager, clone_directory_cow, format_worktree_label,
    parse_worktree_porcelain,
};
