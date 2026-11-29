//! Design tokens, theme palettes, layout geometry, OS/engine icons, and keybindings.
//!
//! Strictly UI-framework agnostic (zero `gpui` dependency) so both `aexus-ui` and
//! headless / CLI tools share one single source of truth.

pub mod geometry;
pub mod icons;
pub mod keybindings;
pub mod tokens;

pub use geometry::{
    BOTTOM_PANEL_DEFAULT_PX, BOTTOM_PANEL_MIN_PX, DesktopPlatform, FontFamilies,
    LEFT_SIDEBAR_DEFAULT_PX, LEFT_SIDEBAR_MIN_PX, MACOS_TRAFFIC_LIGHT_INSET_PX, MotionMs,
    RIGHT_PANEL_FIRST_OPEN_MAX_RATIO, RIGHT_PANEL_FIRST_OPEN_TARGET_PX,
    RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX, RIGHT_PANEL_MIN_PX, Radii, STATUS_STRIP_HEIGHT_PX,
    Spacing, TAB_BAR_HEIGHT_PX, TITLEBAR_HEIGHT_PX, TypeScale, clamp_bottom_panel_height,
    clamp_left_sidebar_width, clamp_right_panel_manual_width, compute_initial_right_panel_width,
};
pub use icons::{
    ENGINE_BRANDS, EngineBrand, EngineBrandDescriptor, OS_ICON_DEBIAN, OS_ICON_KALI,
    OS_ICON_LINUX, OS_ICON_MACOS, OS_ICON_UBUNTU, OS_ICON_WINDOWS, OsIconDescriptor, OsIconKind,
    UiGlyph,
};
pub use keybindings::{
    CommandId, DEFAULT_KEYBINDINGS, KeyModifiers, KeyStroke, KeybindingDescriptor,
    default_keybindings, lookup_keybinding,
};
pub use tokens::{
    ColorRgba, DiffPalette, SyntaxPalette, TerminalAnsiPalette, ThemeAppearance, ThemeTokens,
};

pub const CRATE_NAME: &str = "aexus-design";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dark_and_light_tokens_meet_wcag_aa_contrast() {
        let dark = ThemeTokens::dark();
        let light = ThemeTokens::light();

        // Exact brand accent hexes
        assert_eq!(dark.accent, ColorRgba::from_rgb(0x38BDF8));
        assert_eq!(light.accent, ColorRgba::from_rgb(0x0369A1));
        assert_eq!(dark.accent.to_hex(), "#38BDF8");
        assert_eq!(light.accent.to_hex(), "#0369A1");

        // Primary & strong text vs editor/canvas backgrounds must exceed WCAG AA (4.5:1)
        assert!(
            dark.text_primary.contrast_ratio(dark.editor_bg) >= 9.0,
            "dark primary text contrast too low"
        );
        assert!(
            dark.text_muted.contrast_ratio(dark.editor_bg) >= 5.5,
            "dark muted text contrast too low"
        );
        assert!(
            dark.accent.contrast_ratio(dark.editor_bg) >= 7.0,
            "dark accent contrast too low"
        );
        assert!(
            light.text_primary.contrast_ratio(light.editor_bg) >= 10.0,
            "light primary text contrast too low"
        );
        assert!(
            light.text_muted.contrast_ratio(light.studio_canvas_bg) >= 6.0,
            "light muted text contrast too low"
        );
        assert!(
            light.accent.contrast_ratio(light.editor_bg) >= 5.5,
            "light accent contrast too low"
        );

        // Semantic statuses maintain high readability in both themes
        for (name, fg, bg) in [
            ("dark-success", dark.success, dark.editor_bg),
            ("dark-warn", dark.warn, dark.editor_bg),
            ("dark-danger", dark.danger, dark.editor_bg),
            ("dark-info", dark.info, dark.editor_bg),
            ("light-success", light.success, light.editor_bg),
            ("light-warn", light.warn, light.editor_bg),
            ("light-danger", light.danger, light.editor_bg),
            ("light-info", light.info, light.editor_bg),
        ] {
            let ratio = fg.contrast_ratio(bg);
            assert!(
                ratio >= 4.5,
                "{name} contrast ratio {ratio:.2} is below WCAG AA 4.5:1"
            );
        }

        // Terminal 16-color ANSI palette has 16 distinct entries
        assert_eq!(dark.terminal.as_ansi16().len(), 16);
        assert_eq!(light.terminal.as_ansi16().len(), 16);

        // ColorRgba channel & tuple conversion round-trips cleanly
        let (r, g, b, a) = dark.accent.to_f32_tuple();
        assert!((r - 0x38 as f32 / 255.0).abs() < 1e-6);
        assert!((g - 0xBD as f32 / 255.0).abs() < 1e-6);
        assert!((b - 0xF8 as f32 / 255.0).abs() < 1e-6);
        assert!((a - 1.0).abs() < 1e-6);
    }

    #[test]
    fn initial_right_panel_width_structural_fix_2() {
        // First open (no stored width, not user resized) on a wide window -> 420px
        assert_eq!(
            compute_initial_right_panel_width(1440.0, None, false),
            420.0
        );

        // First open on a narrower window (800px * 0.45 = 360px) -> 360px
        assert_eq!(compute_initial_right_panel_width(800.0, None, false), 360.0);

        // First open on a very small window (500px * 0.45 = 225px) -> clamped to min 280px
        assert_eq!(compute_initial_right_panel_width(500.0, None, false), 280.0);

        // First open when stored width is narrower than 380px -> bumps up to target
        assert_eq!(
            compute_initial_right_panel_width(1440.0, Some(300.0), false),
            420.0
        );

        // CRITICAL Structural Fix #2: user-widened right sidebar (> 45% of window) is NEVER shrunk!
        // On a 1200px window, 45% would be 540px, yet a user-widened 760px width MUST stay 760px.
        assert_eq!(
            compute_initial_right_panel_width(1200.0, Some(760.0), true),
            760.0
        );

        // Even if user resized it to 320px (< 380px), user_resized=true preserves user choice (>= 280px)
        assert_eq!(
            compute_initial_right_panel_width(1440.0, Some(320.0), true),
            320.0
        );

        // If user_resized=true with sub-minimum width, enforces RIGHT_PANEL_MIN_PX floor
        assert_eq!(
            compute_initial_right_panel_width(1440.0, Some(150.0), true),
            RIGHT_PANEL_MIN_PX
        );

        // Even when user_resized=false, an already-wide width >= 380px is NEVER shrunk to 45%
        assert_eq!(
            compute_initial_right_panel_width(1000.0, Some(680.0), false),
            680.0
        );
    }

    #[test]
    fn keybindings_format_correctly_for_macos_and_windows() {
        let mode_toggle = lookup_keybinding(CommandId::ToggleWorkbenchMode);
        assert_eq!(
            mode_toggle.primary_gpui(DesktopPlatform::MacOs),
            "alt-cmd-a"
        );
        assert_eq!(
            mode_toggle.primary_gpui(DesktopPlatform::Windows),
            "alt-ctrl-a"
        );
        assert_eq!(mode_toggle.primary_display(DesktopPlatform::MacOs), "⌥⌘A");
        assert_eq!(
            mode_toggle.primary_display(DesktopPlatform::Windows),
            "Ctrl+Alt+A"
        );

        let omni = lookup_keybinding(CommandId::OmniJump);
        assert_eq!(omni.primary_gpui(DesktopPlatform::MacOs), "alt-cmd-j");
        assert_eq!(omni.primary_gpui(DesktopPlatform::Linux), "alt-ctrl-j");
        assert_eq!(
            omni.secondary
                .expect("OmniJump secondary binding")
                .format_gpui(DesktopPlatform::MacOs),
            "cmd-p"
        );

        let left = lookup_keybinding(CommandId::ToggleLeftSidebar);
        let bottom = lookup_keybinding(CommandId::ToggleBottomPanel);
        let right = lookup_keybinding(CommandId::ToggleRightPanel);
        assert_eq!(left.primary_gpui(DesktopPlatform::MacOs), "cmd-b");
        assert_eq!(bottom.primary_gpui(DesktopPlatform::MacOs), "cmd-j");
        assert_eq!(right.primary_gpui(DesktopPlatform::MacOs), "alt-cmd-b");
        assert_eq!(right.primary_gpui(DesktopPlatform::Windows), "alt-ctrl-b");

        let save = lookup_keybinding(CommandId::SaveFile);
        let multi_save = lookup_keybinding(CommandId::SaveAllMultibuffer);
        assert_eq!(save.primary_gpui(DesktopPlatform::MacOs), "cmd-s");
        assert_eq!(multi_save.primary_gpui(DesktopPlatform::MacOs), "alt-cmd-s");

        let add_note = lookup_keybinding(CommandId::AddDiffReviewNote);
        let send_basket = lookup_keybinding(CommandId::SendDiffReviewBasket);
        assert_eq!(
            add_note.primary_gpui(DesktopPlatform::MacOs),
            "shift-alt-cmd-c"
        );
        assert_eq!(
            send_basket.primary_gpui(DesktopPlatform::MacOs),
            "shift-alt-cmd-enter"
        );
        assert_eq!(
            send_basket.primary_gpui(DesktopPlatform::Windows),
            "shift-alt-ctrl-enter"
        );
        assert_eq!(
            send_basket.primary_display(DesktopPlatform::MacOs),
            "⇧⌥⌘↵"
        );
        assert_eq!(
            send_basket.primary_display(DesktopPlatform::Windows),
            "Ctrl+Shift+Alt+Enter"
        );
    }

    #[test]
    fn os_icons_and_engine_brands_match_spec() {
        assert_eq!(
            OsIconKind::Windows.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0x0078D4)
        );
        assert_eq!(
            OsIconKind::Kali.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0x1D72F3)
        );
        assert_eq!(OsIconKind::Kali.descriptor().emblem_id, "os-kali-dragon");
        assert_eq!(
            OsIconKind::Ubuntu.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0xE95420)
        );
        assert_eq!(
            OsIconKind::Debian.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0xD70A53)
        );
        assert_eq!(
            OsIconKind::Linux.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0x38BDF8)
        );

        assert_eq!(
            OsIconKind::resolve("linux", Some("Kali GNU/Linux Rolling")),
            OsIconKind::Kali
        );
        assert_eq!(OsIconKind::resolve("darwin", None), OsIconKind::MacOs);
        assert_eq!(OsIconKind::resolve("win32", None), OsIconKind::Windows);

        assert_eq!(EngineBrand::ALL.len(), 8);
        assert_eq!(EngineBrand::from_id("aexus-claude"), Some(EngineBrand::Claude));
        assert_eq!(EngineBrand::from_id("pi"), Some(EngineBrand::Pi));
        assert_eq!(FontFamilies::MACOS.ui_sans, ".SystemUIFont");
        assert_eq!(FontFamilies::WINDOWS.mono, "Cascadia Mono");
    }
}
