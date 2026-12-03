//! Fast OmniJump fuzzy index across workspace files, open/recent tabs, workspaces,
//! Git worktrees, cloud hosts, terminals, AI sessions, and application commands.
//!
//! Matches VS Code Quick Open (`⌘P`), Command Palette (`⇧⌘P` / `>`), Go to Line (`:line`),
//! `file:line[:col]` direct jump, and legacy `adeOmniJump.ts` prefixes (`@`, `$`, `~`, `/`, `>`).

pub mod fuzzy;
pub mod index;
pub mod query;

pub use aexus_design::command_shortcut_keycaps;
pub use fuzzy::{
    fuzzy_highlight_byte_ranges, fuzzy_match_byte_indices, fuzzy_match_ranges, fuzzy_score,
};
pub use index::{
    DEFAULT_MAX_INDEXED_FILES, OmniJumpIndex, build_workspace_file_items,
    build_workspace_file_items_async, builtin_app_commands,
};
pub use query::{OmniPrefix, ParsedOmniQuery, parse_omni_query};
