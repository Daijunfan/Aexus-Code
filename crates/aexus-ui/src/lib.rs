//! Aexus Code GPUI 0.2.2 Native UI Crate.
//!
//! Exports `AexusWorkbench`, `WorkbenchContext`, `WorkbenchContextInit`, `UiRefreshEvent`,
//! and all global GPUI actions and keybindings.

pub mod actions;
pub mod agent_pty_tab;
pub mod assets;
pub mod chrome;
pub mod cloud_hosts;
pub mod components;
pub mod editor;
pub(crate) mod event_bridge;
pub mod ime;
pub mod multibuffer;
pub mod omni_jump;
pub mod right_sidebar;
pub mod sidebar;
pub mod state;
pub mod surface_view;
pub mod terminal_panel;
pub mod theme;
pub mod ui_utils;
pub mod workbench;

pub const CRATE_NAME: &str = "aexus-ui";

pub use actions::*;
pub use state::{UiRefreshEvent, WorkbenchContext, WorkbenchContextInit};
pub use workbench::AexusWorkbench;
