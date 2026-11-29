//! Unified local filesystem utilities, `.gitignore`-aware directory listing,
//! ripgrep workspace search, debounced file watching, Git worktrees (with macOS
//! APFS `clonefile` CoW support), and OmniJump fuzzy indexing.
//!
//! Zero GPUI dependencies — cross-platform (macOS, Windows, Linux).

pub mod omni_jump;
pub mod path;
pub mod search;
pub mod tree;
pub mod watcher;
pub mod worktree;

pub const CRATE_NAME: &str = "aexus-fs";

pub use omni_jump::{
    DEFAULT_MAX_INDEXED_FILES, OmniJumpIndex, builtin_app_commands, fuzzy_score,
};
pub use path::{
    join_normalized, local_resource, normalize_local_path, normalize_remote_path,
    read_file_bytes, read_file_string, relative_display_path, relative_display_str,
    remote_resource, resource_to_local_path, write_file_atomic, write_string_atomic,
};
pub use search::{
    DEFAULT_MAX_SEARCH_FILESIZE, SearchOptions, search_workspace, search_workspace_async,
    search_workspace_with_options,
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
