//! GPUI color, zoom, typography, and VS Code Modern palette adapters over `aexus-design`.

use aexus_contract::ThemeKind;
use aexus_design::{ColorRgba, FontFamilies, ThemeAppearance, ThemeTokens};
use gpui::{Font, Hsla, Pixels, Rems, Rgba, Window, font, px, rems, rgba as gpui_rgba};

/// VIS-11 4-tier monochrome/brand icon size discipline (logical px).
pub const ICON_ACTIVITY_BAR_PX: f32 = 24.0;
pub const ICON_TOOLBAR_PX: f32 = 16.0;
pub const ICON_ROW_PX: f32 = 14.0;
pub const ICON_BADGE_PX: f32 = 12.0;

/// Default WCAG AA contrast ratio enforced by VS Code (`terminal.integrated.minimumContrastRatio`).
pub const VSCODE_MIN_CONTRAST_RATIO: f64 = 4.5;

/// Authentic macOS VS Code default code editor typography (logical px, scaled by UI zoom).
pub const DEFAULT_EDITOR_FONT_SIZE_PX: f32 = 12.0;
pub const DEFAULT_EDITOR_LINE_HEIGHT_PX: f32 = 18.0;

/// Converts an `aexus_design::ColorRgba` (`0xRRGGBBAA`) into a `gpui::Rgba`.
#[inline]
pub fn rgba_color(c: ColorRgba) -> Rgba {
    gpui_rgba(c.to_rgba_u32())
}

/// Concise alias for [`rgba_color`].
#[inline]
pub fn rgba(c: ColorRgba) -> Rgba {
    rgba_color(c)
}

/// Converts an `aexus_design::ColorRgba` (`0xRRGGBBAA`) into a `gpui::Hsla`.
#[inline]
pub fn hsla_color(c: ColorRgba) -> Hsla {
    rgba_color(c).into()
}

/// Concise alias for [`hsla_color`].
#[inline]
pub fn hsla(c: ColorRgba) -> Hsla {
    hsla_color(c)
}

/// Ensures `fg` meets `min_ratio` WCAG contrast against `bg` and returns `gpui::Rgba`.
#[inline]
pub fn contrast_rgba(fg: ColorRgba, bg: ColorRgba, min_ratio: f64) -> Rgba {
    rgba_color(fg.ensure_min_contrast(bg, min_ratio))
}

/// Ensures `fg` meets `min_ratio` WCAG contrast against `bg` and returns `gpui::Hsla`.
#[inline]
pub fn contrast_hsla(fg: ColorRgba, bg: ColorRgba, min_ratio: f64) -> Hsla {
    hsla_color(fg.ensure_min_contrast(bg, min_ratio))
}

/// Converts logical pixel dimensions to `gpui::Rems` relative to the default 16px root `rem_size`,
/// so elements scale uniformly whenever `window.set_rem_size(px(16.0 * zoom))` changes.
#[inline]
pub fn sp(logical_px: f32) -> Rems {
    rems(logical_px / 16.0)
}

/// Scales a logical pixel length explicitly by `zoom` (clamped to `0.5..=3.0`) into `gpui::Pixels`.
///
/// Use this inside GPU `canvas` paint callbacks and pixel-level geometry math where `Pixels` is
/// required instead of `Rems`.
#[inline]
pub fn sp_px(logical_px: f32, zoom: f32) -> Pixels {
    px(logical_px * zoom.clamp(0.5, 3.0))
}

/// Snaps a logical pixel coordinate or length onto the physical Retina pixel grid (`scale_factor >= 1.0`).
#[inline]
pub fn snap_device_px(logical_px: f32, scale_factor: f32) -> Pixels {
    let scale = scale_factor.max(1.0);
    px((logical_px * scale).round() / scale)
}

/// Reads the active UI zoom factor (`rem_size / 16.0`) from the current GPUI window.
#[inline]
pub fn zoom_from_window(window: &Window) -> f32 {
    f32::from(window.rem_size()) / 16.0
}

/// Platform-native UI sans-serif font (`.SystemUIFont` on macOS, `Segoe UI` on Windows).
#[inline]
pub fn ui_font() -> Font {
    font(FontFamilies::current().ui_sans)
}

/// Platform-native monospace font (`Menlo` on macOS, `Cascadia Mono` on Windows).
#[inline]
pub fn mono_font() -> Font {
    #[cfg(target_os = "macos")]
    {
        font("Menlo")
    }
    #[cfg(target_os = "windows")]
    {
        font(FontFamilies::WINDOWS.mono)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        font(FontFamilies::LINUX.mono)
    }
}

/// Maps contract [`ThemeKind`] to design [`ThemeAppearance`].
#[inline]
pub const fn appearance_for(kind: ThemeKind) -> ThemeAppearance {
    match kind {
        ThemeKind::Dark => ThemeAppearance::Dark,
        ThemeKind::Light => ThemeAppearance::Light,
    }
}

/// Returns the canonical VS Code Dark Modern or Light Modern [`ThemeTokens`] for `kind`.
#[inline]
pub const fn tokens_for(kind: ThemeKind) -> ThemeTokens {
    ThemeTokens::for_appearance(appearance_for(kind))
}

/// Ergonomic GPUI color palette wrapper over [`ThemeTokens`] exposing every VS Code Modern
/// semantic color directly as `gpui::Rgba` / `gpui::Hsla`.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ThemePalette {
    pub tokens: ThemeTokens,
    pub is_dark: bool,
}

impl ThemePalette {
    #[inline]
    pub const fn from_tokens(tokens: ThemeTokens) -> Self {
        Self {
            is_dark: tokens.appearance.is_dark(),
            tokens,
        }
    }

    #[inline]
    pub const fn from_kind(kind: ThemeKind) -> Self {
        Self::from_tokens(tokens_for(kind))
    }

    #[inline]
    pub const fn dark() -> Self {
        Self::from_tokens(ThemeTokens::dark())
    }

    #[inline]
    pub const fn light() -> Self {
        Self::from_tokens(ThemeTokens::light())
    }

    #[inline]
    pub fn rgba(c: ColorRgba) -> Rgba {
        rgba_color(c)
    }

    #[inline]
    pub fn hsla(c: ColorRgba) -> Hsla {
        hsla_color(c)
    }

    /// Lifts or darkens `fg` to guarantee at least `VSCODE_MIN_CONTRAST_RATIO` (4.5:1) against `bg`.
    #[inline]
    pub fn readable_on(&self, fg: ColorRgba, bg: ColorRgba) -> Rgba {
        rgba_color(fg.ensure_min_contrast(bg, VSCODE_MIN_CONTRAST_RATIO))
    }

    /// Lifts or darkens `fg` to guarantee at least `VSCODE_MIN_CONTRAST_RATIO` (4.5:1) against `bg` as `Hsla`.
    #[inline]
    pub fn readable_hsla_on(&self, fg: ColorRgba, bg: ColorRgba) -> Hsla {
        hsla_color(fg.ensure_min_contrast(bg, VSCODE_MIN_CONTRAST_RATIO))
    }

    // --- Workbench Regions ---
    #[inline]
    pub fn window_bg(&self) -> Rgba {
        rgba_color(self.tokens.window_bg)
    }
    #[inline]
    pub fn titlebar_bg(&self) -> Rgba {
        rgba_color(self.tokens.titlebar_bg)
    }
    #[inline]
    pub fn titlebar_inactive_bg(&self) -> Rgba {
        rgba_color(self.tokens.titlebar_inactive_bg)
    }
    #[inline]
    pub fn activity_bar_bg(&self) -> Rgba {
        rgba_color(self.tokens.activity_bar_bg)
    }
    #[inline]
    pub fn activity_bar_fg(&self) -> Hsla {
        hsla_color(self.tokens.activity_bar_fg)
    }
    #[inline]
    pub fn activity_bar_inactive_fg(&self) -> Hsla {
        hsla_color(self.tokens.activity_bar_inactive_fg)
    }
    #[inline]
    pub fn activity_bar_active_border(&self) -> Rgba {
        rgba_color(self.tokens.activity_bar_active_border)
    }
    #[inline]
    pub fn sidebar_bg(&self) -> Rgba {
        rgba_color(self.tokens.sidebar_bg)
    }
    #[inline]
    pub fn editor_bg(&self) -> Rgba {
        rgba_color(self.tokens.editor_bg)
    }
    #[inline]
    pub fn studio_canvas_bg(&self) -> Rgba {
        rgba_color(self.tokens.studio_canvas_bg)
    }
    #[inline]
    pub fn panel_bg(&self) -> Rgba {
        rgba_color(self.tokens.panel_bg)
    }

    // --- Elevation Surfaces ---
    #[inline]
    pub fn surface_sunken(&self) -> Rgba {
        rgba_color(self.tokens.surface_sunken)
    }
    #[inline]
    pub fn surface_0(&self) -> Rgba {
        rgba_color(self.tokens.surface_0)
    }
    #[inline]
    pub fn surface_1(&self) -> Rgba {
        rgba_color(self.tokens.surface_1)
    }
    #[inline]
    pub fn surface_2(&self) -> Rgba {
        rgba_color(self.tokens.surface_2)
    }
    #[inline]
    pub fn surface_3(&self) -> Rgba {
        rgba_color(self.tokens.surface_3)
    }
    #[inline]
    pub fn surface_4(&self) -> Rgba {
        rgba_color(self.tokens.surface_4)
    }

    // --- Tabs & Lists ---
    #[inline]
    pub fn tab_active_bg(&self) -> Rgba {
        rgba_color(self.tokens.tab_active_bg)
    }
    #[inline]
    pub fn tab_inactive_bg(&self) -> Rgba {
        rgba_color(self.tokens.tab_inactive_bg)
    }
    #[inline]
    pub fn tab_hover_bg(&self) -> Rgba {
        rgba_color(self.tokens.tab_hover_bg)
    }
    #[inline]
    pub fn tab_active_border_top(&self) -> Rgba {
        rgba_color(self.tokens.tab_active_border_top)
    }
    #[inline]
    pub fn tab_unfocused_border_top(&self) -> Rgba {
        rgba_color(self.tokens.tab_unfocused_border_top)
    }
    #[inline]
    pub fn list_hover_bg(&self) -> Rgba {
        rgba_color(self.tokens.list_hover_bg)
    }
    #[inline]
    pub fn list_active_selection_bg(&self) -> Rgba {
        rgba_color(self.tokens.list_active_selection_bg)
    }
    #[inline]
    pub fn list_active_selection_fg(&self) -> Rgba {
        rgba_color(self.tokens.list_active_selection_fg)
    }
    #[inline]
    pub fn list_inactive_selection_bg(&self) -> Rgba {
        rgba_color(self.tokens.list_inactive_selection_bg)
    }
    #[inline]
    pub fn selection_bg(&self) -> Rgba {
        rgba_color(self.tokens.selection_bg)
    }
    #[inline]
    pub fn hover_bg(&self) -> Rgba {
        rgba_color(self.tokens.hover_bg)
    }

    // --- Borders, Menus, Badges, Inputs & Typography ---
    #[inline]
    pub fn border_subtle(&self) -> Rgba {
        rgba_color(self.tokens.border_subtle)
    }
    #[inline]
    pub fn border_hairline_subtle(&self) -> Rgba {
        rgba_color(self.tokens.border_hairline_subtle)
    }
    #[inline]
    pub fn border_hairline(&self) -> Rgba {
        rgba_color(self.tokens.border_hairline)
    }
    #[inline]
    pub fn border_active(&self) -> Rgba {
        rgba_color(self.tokens.border_active)
    }
    #[inline]
    pub fn border_strong(&self) -> Rgba {
        rgba_color(self.tokens.border_strong)
    }
    #[inline]
    pub fn border_focus(&self) -> Rgba {
        rgba_color(self.tokens.border_focus)
    }
    #[inline]
    pub fn menu_bg(&self) -> Rgba {
        rgba_color(self.tokens.menu_bg)
    }
    #[inline]
    pub fn menu_border(&self) -> Rgba {
        rgba_color(self.tokens.menu_border)
    }
    #[inline]
    pub fn menu_selection_bg(&self) -> Rgba {
        rgba_color(self.tokens.button_bg)
    }
    #[inline]
    pub fn menu_selection_fg(&self) -> Rgba {
        rgba_color(ColorRgba::from_rgb(0xFFFFFF))
    }
    /// Official VS Code `badge.background` (`#616161` Dark Modern / `#CCCCCC` Light Modern).
    #[inline]
    pub fn badge_bg(&self) -> Rgba {
        if self.is_dark {
            rgba_color(ColorRgba::from_rgb(0x616161))
        } else {
            rgba_color(ColorRgba::from_rgb(0xCCCCCC))
        }
    }
    /// Official VS Code `badge.foreground` (`#F8F8F8` Dark Modern / `#3B3B3B` Light Modern).
    #[inline]
    pub fn badge_fg(&self) -> Rgba {
        if self.is_dark {
            rgba_color(ColorRgba::from_rgb(0xF8F8F8))
        } else {
            rgba_color(ColorRgba::from_rgb(0x3B3B3B))
        }
    }
    /// Official VS Code `activityBarBadge.background` (`#0078D4` Dark / `#005FB8` Light).
    #[inline]
    pub fn activity_bar_badge_bg(&self) -> Rgba {
        rgba_color(self.tokens.button_bg)
    }
    /// Official VS Code `activityBarBadge.foreground` (`#FFFFFF`).
    #[inline]
    pub fn activity_bar_badge_fg(&self) -> Rgba {
        rgba_color(ColorRgba::from_rgb(0xFFFFFF))
    }
    #[inline]
    pub fn tooltip_bg(&self) -> Rgba {
        rgba_color(self.tokens.tooltip_bg)
    }
    #[inline]
    pub fn tooltip_border(&self) -> Rgba {
        rgba_color(self.tokens.tooltip_border)
    }
    #[inline]
    pub fn tooltip_fg(&self) -> Rgba {
        rgba_color(self.tokens.tooltip_fg)
    }
    #[inline]
    pub fn toolbar_hover_bg(&self) -> Rgba {
        rgba_color(self.tokens.toolbar_hover_bg)
    }
    #[inline]
    pub fn toolbar_active_bg(&self) -> Rgba {
        rgba_color(self.tokens.toolbar_active_bg)
    }
    #[inline]
    pub fn input_bg(&self) -> Rgba {
        rgba_color(self.tokens.input_bg)
    }
    #[inline]
    pub fn input_border(&self) -> Rgba {
        rgba_color(self.tokens.input_border)
    }
    #[inline]
    pub fn input_placeholder(&self) -> Rgba {
        rgba_color(self.tokens.input_placeholder)
    }
    #[inline]
    pub fn text_primary(&self) -> Rgba {
        rgba_color(self.tokens.text_primary)
    }
    #[inline]
    pub fn text_strong(&self) -> Rgba {
        rgba_color(self.tokens.text_strong)
    }
    #[inline]
    pub fn text_secondary(&self) -> Rgba {
        rgba_color(self.tokens.text_secondary)
    }
    #[inline]
    pub fn text_muted(&self) -> Rgba {
        rgba_color(self.tokens.text_muted)
    }
    #[inline]
    pub fn line_number_fg(&self) -> Rgba {
        rgba_color(self.tokens.line_number_fg)
    }
    #[inline]
    pub fn line_number_active_fg(&self) -> Rgba {
        rgba_color(self.tokens.line_number_active_fg)
    }

    // --- Accents, Buttons, Mode & Live Agent Status ---
    #[inline]
    pub fn accent(&self) -> Rgba {
        rgba_color(self.tokens.accent)
    }
    #[inline]
    pub fn accent_hsla(&self) -> Hsla {
        hsla_color(self.tokens.accent)
    }
    #[inline]
    pub fn button_bg(&self) -> Rgba {
        rgba_color(self.tokens.button_bg)
    }
    #[inline]
    pub fn button_hover_bg(&self) -> Rgba {
        rgba_color(self.tokens.button_hover_bg)
    }
    #[inline]
    pub fn button_sec_bg(&self) -> Rgba {
        rgba_color(self.tokens.button_sec_bg)
    }
    #[inline]
    pub fn button_danger_bg(&self) -> Rgba {
        rgba_color(self.tokens.button_danger_bg)
    }
    #[inline]
    pub fn mode_ade_active_bg(&self) -> Rgba {
        rgba_color(self.tokens.mode_ade_active_bg)
    }
    #[inline]
    pub fn mode_ade_active_border(&self) -> Rgba {
        rgba_color(self.tokens.mode_ade_active_border)
    }
    #[inline]
    pub fn mode_ade_active_fg(&self) -> Rgba {
        rgba_color(self.tokens.mode_ade_active_fg)
    }
    #[inline]
    pub fn success(&self) -> Rgba {
        rgba_color(self.tokens.success)
    }
    #[inline]
    pub fn warn(&self) -> Rgba {
        rgba_color(self.tokens.warn)
    }
    #[inline]
    pub fn warning(&self) -> Rgba {
        rgba_color(self.tokens.warning)
    }
    #[inline]
    pub fn danger(&self) -> Rgba {
        rgba_color(self.tokens.danger)
    }
    #[inline]
    pub fn info(&self) -> Rgba {
        rgba_color(self.tokens.info)
    }
    #[inline]
    pub fn status_bar_bg(&self) -> Rgba {
        rgba_color(self.tokens.status_bar_bg)
    }
    #[inline]
    pub fn status_bar_fg(&self) -> Rgba {
        rgba_color(self.tokens.status_bar_fg)
    }
    #[inline]
    pub fn status_running(&self) -> Rgba {
        rgba_color(self.tokens.status_running)
    }
    #[inline]
    pub fn status_waiting(&self) -> Rgba {
        rgba_color(self.tokens.status_waiting)
    }
    #[inline]
    pub fn status_idle(&self) -> Rgba {
        rgba_color(self.tokens.status_idle)
    }
    #[inline]
    pub fn status_error(&self) -> Rgba {
        rgba_color(self.tokens.status_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_palette_exposes_dark_and_light_modern_tokens() {
        let dark = ThemePalette::from_kind(ThemeKind::Dark);
        let light = ThemePalette::from_kind(ThemeKind::Light);
        assert!(dark.is_dark);
        assert!(!light.is_dark);
        assert_eq!(dark.tokens, tokens_for(ThemeKind::Dark));
        assert_eq!(light.tokens, tokens_for(ThemeKind::Light));
        assert_eq!(dark.tokens.activity_bar_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(light.tokens.activity_bar_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(dark.tokens.accent, ColorRgba::from_rgb(0x4DAAFC));
        assert_eq!(light.tokens.accent, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(dark.tokens.button_danger_bg, ColorRgba::from_rgb(0xC72E2E));
        assert_eq!(light.tokens.button_danger_bg, ColorRgba::from_rgb(0xD13438));
        assert_eq!(f32::from(sp_px(24.0, 1.25)), 30.0);
        assert_eq!(f32::from(snap_device_px(10.3, 2.0)), 10.5);
    }
}
