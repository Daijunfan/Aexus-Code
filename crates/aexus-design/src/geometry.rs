//! Workbench layout geometry constants, pure sizing math, radii, spacing, and typography.

use serde::{Deserialize, Serialize};

// --- Workbench Region Geometry (in logical pixels) ---

pub const TITLEBAR_HEIGHT_PX: f32 = 35.0;
pub const TAB_BAR_HEIGHT_PX: f32 = 35.0;
pub const PANEL_HEADER_HEIGHT_PX: f32 = 35.0;
pub const STATUS_STRIP_HEIGHT_PX: f32 = 22.0;
pub const ACTIVITY_BAR_WIDTH_PX: f32 = 48.0;
pub const BREADCRUMB_HEIGHT_PX: f32 = 22.0;
pub const TREE_ROW_HEIGHT_PX: f32 = 22.0;

pub const LEFT_SIDEBAR_DEFAULT_PX: f32 = 260.0;
pub const LEFT_SIDEBAR_MIN_PX: f32 = 170.0;

pub const BOTTOM_PANEL_DEFAULT_PX: f32 = 220.0;
pub const BOTTOM_PANEL_MIN_PX: f32 = 100.0;

pub const RIGHT_PANEL_MIN_PX: f32 = 280.0;
pub const RIGHT_PANEL_FIRST_OPEN_TARGET_PX: f32 = 420.0;
pub const RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX: f32 = 380.0;
pub const RIGHT_PANEL_FIRST_OPEN_MAX_RATIO: f32 = 0.45;

/// Safe horizontal inset on the left of the fused macOS titlebar for traffic lights.
pub const MACOS_TRAFFIC_LIGHT_INSET_PX: f32 = 76.0;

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

/// Clamps a manual user drag on the right panel sash without imposing any 45% ceiling.
pub fn clamp_right_panel_manual_width(desired_width: f32, window_width: f32) -> f32 {
    let max_width = (window_width - LEFT_SIDEBAR_MIN_PX).max(RIGHT_PANEL_MIN_PX);
    desired_width.clamp(RIGHT_PANEL_MIN_PX, max_width)
}

/// Clamps the left sidebar width to a safe range.
pub fn clamp_left_sidebar_width(desired_width: f32, window_width: f32) -> f32 {
    let max_width = (window_width * 0.5).max(LEFT_SIDEBAR_MIN_PX);
    desired_width.clamp(LEFT_SIDEBAR_MIN_PX, max_width)
}

/// Clamps the bottom terminal panel height to a safe range.
pub fn clamp_bottom_panel_height(desired_height: f32, window_height: f32) -> f32 {
    let max_height = (window_height - TITLEBAR_HEIGHT_PX - STATUS_STRIP_HEIGHT_PX - 120.0)
        .max(BOTTOM_PANEL_MIN_PX);
    desired_height.clamp(BOTTOM_PANEL_MIN_PX, max_height)
}

/// Border radii scale (logical px).
pub struct Radii;

impl Radii {
    pub const XS: f32 = 2.0;
    pub const SM: f32 = 4.0;
    pub const MD: f32 = 6.0;
    pub const LG: f32 = 8.0;
    pub const XL: f32 = 12.0;
    pub const PILL: f32 = 999.0;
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

/// Motion durations in milliseconds.
pub struct MotionMs;

impl MotionMs {
    pub const INSTANT: u32 = 80;
    pub const FAST: u32 = 120;
    pub const BASE: u32 = 160;
    pub const SLOW: u32 = 240;
    pub const DELIBERATE: u32 = 360;
    pub const PULSE: u32 = 1600;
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
        assert_eq!(TITLEBAR_HEIGHT_PX, 35.0);
        assert_eq!(TAB_BAR_HEIGHT_PX, 35.0);
        assert_eq!(PANEL_HEADER_HEIGHT_PX, 35.0);
        assert_eq!(STATUS_STRIP_HEIGHT_PX, 22.0);
        assert_eq!(ACTIVITY_BAR_WIDTH_PX, 48.0);
        assert_eq!(BREADCRUMB_HEIGHT_PX, 22.0);
        assert_eq!(TREE_ROW_HEIGHT_PX, 22.0);
        assert_eq!(MACOS_TRAFFIC_LIGHT_INSET_PX, 76.0);
    }
}
