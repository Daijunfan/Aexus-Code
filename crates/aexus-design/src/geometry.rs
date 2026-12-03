//! Workbench layout geometry constants, pure sizing math, radii, spacing, and typography.

use serde::{Deserialize, Serialize};

// --- Workbench Region Geometry (in logical pixels) ---

pub const ACTIVITY_BAR_WIDTH: f32 = 48.0;
pub const ACTIVITY_BAR_WIDTH_PX: f32 = ACTIVITY_BAR_WIDTH;
pub const TITLEBAR_HEIGHT: f32 = 38.0;
pub const TITLEBAR_HEIGHT_PX: f32 = TITLEBAR_HEIGHT;
pub const TAB_BAR_HEIGHT: f32 = 35.0;
pub const TAB_BAR_HEIGHT_PX: f32 = TAB_BAR_HEIGHT;
pub const SIDEBAR_HEADER_HEIGHT: f32 = 35.0;
pub const PANEL_HEADER_HEIGHT_PX: f32 = SIDEBAR_HEADER_HEIGHT;
pub const AGENT_CONTEXT_STRIP_HEIGHT: f32 = 28.0;
pub const AGENT_CONTEXT_STRIP_HEIGHT_PX: f32 = AGENT_CONTEXT_STRIP_HEIGHT;
pub const BREADCRUMB_HEIGHT: f32 = 22.0;
pub const BREADCRUMB_HEIGHT_PX: f32 = BREADCRUMB_HEIGHT;
pub const STATUS_BAR_HEIGHT: f32 = 22.0;
pub const STATUS_STRIP_HEIGHT_PX: f32 = STATUS_BAR_HEIGHT;
pub const EXPLORER_ROW_HEIGHT: f32 = 22.0;
pub const TREE_ROW_HEIGHT_PX: f32 = EXPLORER_ROW_HEIGHT;
pub const ADE_PROJECT_ROW_HEIGHT: f32 = 26.0;
pub const ADE_TREE_ROW_HEIGHT_PX: f32 = ADE_PROJECT_ROW_HEIGHT;
pub const ADE_SESSION_ROW_HEIGHT: f32 = 24.0;
pub const ADE_SESSION_ROW_HEIGHT_PX: f32 = ADE_SESSION_ROW_HEIGHT;
pub const SASH_HIT_ZONE_PX: f32 = 6.0;
pub const OMNIJUMP_WIDTH_PX: f32 = 600.0;

pub const LEFT_SIDEBAR_DEFAULT_PX: f32 = 260.0;
pub const LEFT_SIDEBAR_ADE_DEFAULT_PX: f32 = 280.0;
pub const LEFT_SIDEBAR_MIN_PX: f32 = 200.0;

pub const BOTTOM_PANEL_DEFAULT_PX: f32 = 220.0;
pub const BOTTOM_PANEL_MIN_PX: f32 = 100.0;

pub const RIGHT_PANEL_DEFAULT_PX: f32 = 300.0;
pub const RIGHT_PANEL_MIN_PX: f32 = 280.0;
pub const RIGHT_PANEL_FIRST_OPEN_TARGET_PX: f32 = 420.0;
pub const RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX: f32 = 380.0;
pub const RIGHT_PANEL_FIRST_OPEN_MAX_RATIO: f32 = 0.45;

/// Safe horizontal inset on the left of the fused macOS titlebar for traffic lights (`86px`)
/// so traffic lights retain native VS Code breathing room before nav buttons at `100%–150%` zoom.
pub const MACOS_TRAFFIC_LIGHT_INSET_PX: f32 = 86.0;

/// Structural Fix #2: computes the width of the Right AI Session / Inspector Panel.
///
/// - **ONLY** when first opened (`!user_resized`) and either no width is stored yet
///   or `current_width < RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX` (`380.0`), initializes to:
///   `420.0_f32.min((0.45 * window_width).floor()).max(280.0)`.
/// - **NEVER** shrinks a user-widened right sidebar back down to 45% of the window width!
///   Once `user_resized == true` (or an existing width is already `>= 380.0`), the stored
///   width is preserved (only enforcing the `RIGHT_PANEL_MIN_PX` floor).
pub fn compute_initial_right_panel_width(
    window_width: f32,
    current_width: Option<f32>,
    user_resized: bool,
) -> f32 {
    if user_resized {
        return match current_width {
            Some(width) => width.max(RIGHT_PANEL_MIN_PX),
            None => RIGHT_PANEL_FIRST_OPEN_TARGET_PX.max(RIGHT_PANEL_MIN_PX),
        };
    }

    if let Some(width) = current_width
        && width >= RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX
    {
        return width;
    }

    let ratio_cap = (RIGHT_PANEL_FIRST_OPEN_MAX_RATIO * window_width.max(0.0)).floor();
    RIGHT_PANEL_FIRST_OPEN_TARGET_PX
        .min(ratio_cap)
        .max(RIGHT_PANEL_MIN_PX)
}

/// Zoom-aware variant of [`compute_initial_right_panel_width`] scaling target/threshold/floor by `zoom`.
pub fn compute_initial_right_panel_width_zoomed(
    window_width: f32,
    current_width: Option<f32>,
    user_resized: bool,
    zoom: f32,
) -> f32 {
    let z = zoom.clamp(0.5, 3.0);
    let min_px = RIGHT_PANEL_MIN_PX * z;
    let target_px = RIGHT_PANEL_FIRST_OPEN_TARGET_PX * z;
    let threshold_px = RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX * z;
    if user_resized {
        return match current_width {
            Some(width) => width.max(min_px),
            None => target_px.max(min_px),
        };
    }

    if let Some(width) = current_width
        && width >= threshold_px
    {
        return width;
    }

    let ratio_cap = (RIGHT_PANEL_FIRST_OPEN_MAX_RATIO * window_width.max(0.0)).floor();
    target_px.min(ratio_cap).max(min_px)
}

/// Clamps a manual user drag on the right panel sash without imposing any 45% ceiling.
pub fn clamp_right_panel_manual_width(desired_width: f32, window_width: f32) -> f32 {
    clamp_right_panel_manual_width_zoomed(desired_width, window_width, 1.0)
}

/// Zoom-aware manual clamp for the right panel sash.
pub fn clamp_right_panel_manual_width_zoomed(
    desired_width: f32,
    window_width: f32,
    zoom: f32,
) -> f32 {
    let z = zoom.clamp(0.5, 3.0);
    let min_right = RIGHT_PANEL_MIN_PX * z;
    let min_left = LEFT_SIDEBAR_MIN_PX * z;
    let max_width = (window_width - min_left).max(min_right);
    desired_width.clamp(min_right, max_width)
}

/// Clamps the left sidebar width to a safe range.
pub fn clamp_left_sidebar_width(desired_width: f32, window_width: f32) -> f32 {
    clamp_left_sidebar_width_zoomed(desired_width, window_width, 1.0)
}

/// Zoom-aware clamp for the left sidebar width.
pub fn clamp_left_sidebar_width_zoomed(desired_width: f32, window_width: f32, zoom: f32) -> f32 {
    let z = zoom.clamp(0.5, 3.0);
    let min_left = LEFT_SIDEBAR_MIN_PX * z;
    let max_width = (window_width * 0.5).max(min_left);
    desired_width.clamp(min_left, max_width)
}

/// Resolves effective `(left_width, right_width)` for the workbench body row so that even at
/// narrow viewports (`860×540`) and/or high UI zoom (`150%`), the Center Area ALWAYS retains
/// clean, readable space instead of being crushed by sidebars.
pub fn resolve_effective_sidebar_widths(
    window_w: f32,
    zoom: f32,
    left_open: bool,
    left_w: f32,
    right_open: bool,
    right_w: f32,
) -> (f32, f32) {
    let z = if zoom.is_finite() {
        zoom.clamp(0.5, 3.0)
    } else {
        1.0
    };
    let mut left = if left_open && left_w.is_finite() {
        left_w.max(0.0)
    } else {
        0.0
    };
    let mut right = if right_open && right_w.is_finite() {
        right_w.max(0.0)
    } else {
        0.0
    };

    if !window_w.is_finite() || window_w <= 0.0 || (!left_open && !right_open) {
        return (left, right);
    }

    let act_w = ACTIVITY_BAR_WIDTH * z;
    let avail = (window_w - act_w).max(0.0);
    let min_center = (360.0 * z).min((avail * 0.48).max(220.0)).min(avail);
    let budget = (avail - min_center).max(0.0);

    if left_open && right_open {
        let sum = left + right;
        if sum > budget {
            if budget <= 0.0 {
                return (0.0, 0.0);
            }
            let floor_each = 150.0_f32.min(budget * 0.5);
            let scale = budget / sum;
            let mut l = (left * scale).floor();
            let mut r = (budget - l).floor().max(0.0);
            if l < floor_each {
                l = floor_each.floor();
                r = (budget - l).floor().max(0.0);
            } else if r < floor_each {
                r = floor_each.floor();
                l = (budget - r).floor().max(0.0);
            }
            left = l;
            right = r;
        }
    } else if left_open {
        if left > budget {
            left = budget.floor().max(0.0);
        }
    } else if right_open && right > budget {
        right = budget.floor().max(0.0);
    }

    (left, right)
}

/// Clamps the bottom terminal panel height to a safe range.
pub fn clamp_bottom_panel_height(desired_height: f32, window_height: f32) -> f32 {
    clamp_bottom_panel_height_zoomed(desired_height, window_height, 1.0)
}

/// Zoom-aware clamp for the bottom terminal panel height, accounting for actual zoomed titlebar
/// (`(38 * zoom).max(34)`) and status bar (`(22 * zoom).max(20)`) chrome heights.
pub fn clamp_bottom_panel_height_zoomed(
    desired_height: f32,
    window_height: f32,
    zoom: f32,
) -> f32 {
    let z = zoom.clamp(0.5, 3.0);
    let titlebar_h = (TITLEBAR_HEIGHT_PX * z).max(34.0);
    let status_h = (STATUS_STRIP_HEIGHT_PX * z).max(20.0);
    let min_editor_h = 120.0 * z;
    let min_bottom_h = BOTTOM_PANEL_MIN_PX * z;
    let max_height = (window_height - titlebar_h - status_h - min_editor_h).max(min_bottom_h);
    desired_height.clamp(min_bottom_h, max_height)
}

/// Converts a UI zoom factor (`1.0` = 100%) to a rounded integer percentage.
#[inline]
pub fn format_zoom_percent(zoom_factor: f32) -> u32 {
    (zoom_factor.clamp(0.5, 3.0) * 100.0).round() as u32
}

/// Crisp VS Code Modern border radii allowlist (logical px): `0 / 2 / 4 / 6px`.
///
/// Zero `999px` pill constants — tiny `6px..8px` circular live status dots and `16px`
/// Activity Bar numeric badges should use circular rounding directly at the call site.
pub struct Radii;

impl Radii {
    /// `0px`: Center tabs, panel dividers, scrollbars, Activity Bar indicator, status bar.
    pub const NONE: f32 = 0.0;
    /// `2px`: Checkboxes, inline find-match badges, compact status tags.
    pub const XS: f32 = 2.0;
    /// `4px`: Toolbar icon buttons, primary/secondary buttons, inputs, dropdowns, tree hover.
    pub const SM: f32 = 4.0;
    /// `6px`: Command Center bar, context menus, popovers, modal dialogs.
    pub const MD: f32 = 6.0;
    /// Maximum allowed non-circular corner radius (`6px`, alias of `MD`).
    pub const LG: f32 = 6.0;
}

/// Spacing scale (logical px).
pub struct Spacing;

impl Spacing {
    pub const XXS: f32 = 2.0;
    pub const XS: f32 = 4.0;
    pub const SM: f32 = 6.0;
    pub const MD: f32 = 8.0;
    pub const LG: f32 = 12.0;
    pub const XL: f32 = 16.0;
    pub const XXL: f32 = 24.0;
}

/// Integer-px typography scale matching `aexusTokens.css`.
pub struct TypeScale;

impl TypeScale {
    pub const TEXT_2XS: f32 = 10.0;
    pub const LH_2XS: f32 = 14.0;
    pub const TEXT_XS: f32 = 11.0;
    pub const LH_XS: f32 = 16.0;
    pub const TEXT_SM: f32 = 12.0;
    pub const LH_SM: f32 = 18.0;
    pub const TEXT_MD: f32 = 13.0;
    pub const LH_MD: f32 = 20.0;
    pub const TEXT_LG: f32 = 15.0;
    pub const LH_LG: f32 = 22.0;
    pub const TEXT_XL: f32 = 18.0;
    pub const LH_XL: f32 = 24.0;
    pub const TEXT_2XL: f32 = 26.0;
    pub const LH_2XL: f32 = 32.0;
}

/// Target desktop platform for font stacks and keybinding display.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DesktopPlatform {
    MacOs,
    Windows,
    Linux,
}

impl DesktopPlatform {
    /// Returns the compile-time host desktop platform.
    #[inline]
    pub const fn current() -> Self {
        #[cfg(target_os = "macos")]
        {
            Self::MacOs
        }
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Self::Linux
        }
    }
}

/// Platform-appropriate UI and monospace font stacks.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FontFamilies {
    pub ui_sans: &'static str,
    pub mono: &'static str,
    pub mono_fallback: &'static str,
}

impl FontFamilies {
    pub const MACOS: Self = Self {
        ui_sans: ".SystemUIFont",
        mono: "JetBrains Mono",
        mono_fallback: "Menlo",
    };

    pub const WINDOWS: Self = Self {
        ui_sans: "Segoe UI",
        mono: "Cascadia Mono",
        mono_fallback: "Consolas",
    };

    pub const LINUX: Self = Self {
        ui_sans: "Inter",
        mono: "JetBrains Mono",
        mono_fallback: "DejaVu Sans Mono",
    };

    #[inline]
    pub const fn for_platform(platform: DesktopPlatform) -> Self {
        match platform {
            DesktopPlatform::MacOs => Self::MACOS,
            DesktopPlatform::Windows => Self::WINDOWS,
            DesktopPlatform::Linux => Self::LINUX,
        }
    }

    #[inline]
    pub const fn current() -> Self {
        Self::for_platform(DesktopPlatform::current())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vscode_modern_geometry_constants_match_spec() {
        assert_eq!(ACTIVITY_BAR_WIDTH, 48.0);
        assert_eq!(TITLEBAR_HEIGHT, 38.0);
        assert_eq!(TITLEBAR_HEIGHT_PX, 38.0);
        assert_eq!(TAB_BAR_HEIGHT, 35.0);
        assert_eq!(TAB_BAR_HEIGHT_PX, 35.0);
        assert_eq!(SIDEBAR_HEADER_HEIGHT, 35.0);
        assert_eq!(PANEL_HEADER_HEIGHT_PX, 35.0);
        assert_eq!(AGENT_CONTEXT_STRIP_HEIGHT, 28.0);
        assert_eq!(BREADCRUMB_HEIGHT, 22.0);
        assert_eq!(BREADCRUMB_HEIGHT_PX, 22.0);
        assert_eq!(STATUS_BAR_HEIGHT, 22.0);
        assert_eq!(STATUS_STRIP_HEIGHT_PX, 22.0);
        assert_eq!(EXPLORER_ROW_HEIGHT, 22.0);
        assert_eq!(TREE_ROW_HEIGHT_PX, 22.0);
        assert_eq!(ADE_PROJECT_ROW_HEIGHT, 26.0);
        assert_eq!(ADE_TREE_ROW_HEIGHT_PX, 26.0);
        assert_eq!(ADE_SESSION_ROW_HEIGHT, 24.0);
        assert_eq!(Radii::NONE, 0.0);
        assert_eq!(Radii::XS, 2.0);
        assert_eq!(Radii::SM, 4.0);
        assert_eq!(Radii::MD, 6.0);
        assert_eq!(MACOS_TRAFFIC_LIGHT_INSET_PX, 86.0);
        assert_eq!(format_zoom_percent(1.0), 100);
        assert_eq!(format_zoom_percent(1.1), 110);
        assert_eq!(format_zoom_percent(0.9), 90);
    }

    #[test]
    fn resolve_effective_sidebar_widths_preserves_center_at_narrow_and_zoomed_viewports() {
        // 1440x900 @ 100% with default 260/300 -> sidebars untouched, center = 832px
        let (l, r) = resolve_effective_sidebar_widths(1440.0, 1.0, true, 260.0, true, 300.0);
        assert_eq!((l, r), (260.0, 300.0));
        assert!(1440.0 - ACTIVITY_BAR_WIDTH - l - r >= 360.0);

        // 1440x900 @ 150% with zoomed 390/450 -> center MUST stay >= 540px (360 * 1.5)
        let (l, r) = resolve_effective_sidebar_widths(1440.0, 1.5, true, 390.0, true, 450.0);
        let center_1440_z150 = 1440.0 - ACTIVITY_BAR_WIDTH * 1.5 - l - r;
        assert!(
            center_1440_z150 >= 540.0,
            "1440x900 @ 150% center too narrow: {center_1440_z150} (l={l}, r={r})"
        );
        assert!(l >= 150.0 && r >= 150.0);

        // 860x540 @ 100% -> center MUST stay >= 360px and both sidebars >= 150px
        let (l, r) = resolve_effective_sidebar_widths(860.0, 1.0, true, 260.0, true, 300.0);
        let center_860_z100 = 860.0 - ACTIVITY_BAR_WIDTH - l - r;
        assert!(
            center_860_z100 >= 360.0,
            "860x540 @ 100% center too narrow: {center_860_z100} (l={l}, r={r})"
        );
        assert!(l >= 150.0 && r >= 150.0);

        // 860x540 @ 150% -> center MUST stay >= 378px (~48% of avail) and sidebars >= 150px
        let (l, r) = resolve_effective_sidebar_widths(860.0, 1.5, true, 390.0, true, 450.0);
        let avail_860_z150 = 860.0 - ACTIVITY_BAR_WIDTH * 1.5;
        let center_860_z150 = avail_860_z150 - l - r;
        assert!(
            center_860_z150 >= (avail_860_z150 * 0.48) - 1.0,
            "860x540 @ 150% center too narrow: {center_860_z150} (l={l}, r={r})"
        );
        assert!(l >= 150.0 && r >= 150.0);

        // Single open sidebar yields to min_center too; closed sidebars return 0.0
        let (l_only, r_closed) =
            resolve_effective_sidebar_widths(860.0, 1.0, true, 620.0, false, 300.0);
        assert_eq!(r_closed, 0.0);
        assert!(860.0 - ACTIVITY_BAR_WIDTH - l_only >= 360.0);

        assert_eq!(
            resolve_effective_sidebar_widths(860.0, 1.5, false, 390.0, false, 450.0),
            (0.0, 0.0)
        );
    }
}
