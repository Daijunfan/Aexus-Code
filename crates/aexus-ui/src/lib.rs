//! Aexus Code GPUI 0.2.2 Native UI Crate.
//!
//! Exports `AexusWorkbench`, `WorkbenchContext`, `UiRefreshEvent`, and `register_keybindings`.

pub mod activity_bar;
pub mod assets;
pub mod cloud_hosts_view;
pub mod context;
pub mod editor_view;
pub mod ime;
pub mod multibuffer_view;
pub mod omni_jump;
pub mod session_rail;
pub mod sidebar;
pub mod status_bar;
pub mod surface_view;
pub mod terminal_grid;
pub mod theme;
pub mod titlebar;
pub mod workbench;

pub const CRATE_NAME: &str = "aexus-ui";

pub use context::{UiRefreshEvent, WorkbenchContext};
pub use workbench::{AexusWorkbench, register_keybindings};
