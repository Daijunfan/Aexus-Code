//! Native VS Code Dark/Light Modern window chrome views for Aexus Code:
//! - [`activity_bar::ActivityBarView`]: Restored `48px` vertical Left Activity Bar (VIS-01).
//! - [`titlebar::TitleBarView`]: Clean 3-zone `38px` zoom-safe Titlebar (VIS-02).
//! - [`status_bar::StatusBarView`]: Context-aware `22px` Status Bar & dynamic Undo toast (VIS-12).

pub mod activity_bar;
pub mod status_bar;
pub mod titlebar;

use gpui::prelude::*;
use gpui::{AnyElement, Window, canvas};

use crate::state::{UiBoundsRegistry, WorkbenchContext};
use crate::theme::zoom_from_window;

pub use activity_bar::ActivityBarView;
pub use status_bar::StatusBarView;
pub use titlebar::{TitleBarEvent, TitleBarView};

/// Non-interactive zero-hit-test GPUI bounds probe recording its parent's exact logical-pixel
/// bounding box into [`UiBoundsRegistry`] during prepaint for `--visual-harness` hit testing.
pub(crate) fn bounds_probe(selector: impl Into<String>, registry: &UiBoundsRegistry) -> AnyElement {
    let selector = selector.into();
    let registry = registry.clone();
    canvas(
        move |bounds, _window, _cx| {
            registry.record_bounds(selector.clone(), bounds);
        },
        |_bounds, _state, _window, _cx| {},
    )
    .absolute()
    .inset_0()
    .into_any_element()
}

/// Resolves the active UI zoom factor consistently across runtime and headless windows.
#[inline]
pub(crate) fn effective_zoom(ctx: &WorkbenchContext, window: &Window) -> f32 {
    let stored = ctx.zoom_level();
    let win = zoom_from_window(window);
    if (stored - 1.0).abs() > 0.01 {
        stored
    } else {
        win
    }
}
