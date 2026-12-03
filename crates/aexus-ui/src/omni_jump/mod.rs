//! Modular VS Code Quick Open (`⌘P`), Command Palette (`⇧⌘P` / `>`), Go to Line (`:line`),
//! Go to Symbol (`#`), and Aexus Omni-Jump (`@sessions`, `$hosts`, `~workspaces`, `%terminals`).
//!
//! Uses `aexus_design::commands::builtin_command_entries()` as the single source of truth for
//! built-in commands and `components::NativeTextInput` for full CJK IME search input.

mod dispatch;
mod view;

pub use view::{OmniJumpEvent, OmniJumpView};
