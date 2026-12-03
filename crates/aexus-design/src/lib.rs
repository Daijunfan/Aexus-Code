//! Design tokens, theme palettes, layout geometry, OS/engine icons, and keybindings.
//!
//! Strictly UI-framework agnostic (zero `gpui` dependency) so both `aexus-ui` and
//! headless / CLI tools share one single source of truth.

pub mod commands;
pub mod geometry;
pub mod icons;
pub mod keybindings;
pub mod tokens;

pub use commands::{
    COMMAND_PALETTE_ENTRIES, CommandPaletteEntry, builtin_command_entries,
    command_shortcut_keycaps, command_shortcut_keycaps_for_platform, lookup_command,
};
pub use geometry::{
    ACTIVITY_BAR_WIDTH, ACTIVITY_BAR_WIDTH_PX, ADE_PROJECT_ROW_HEIGHT, ADE_SESSION_ROW_HEIGHT,
    ADE_SESSION_ROW_HEIGHT_PX, ADE_TREE_ROW_HEIGHT_PX, AGENT_CONTEXT_STRIP_HEIGHT,
    AGENT_CONTEXT_STRIP_HEIGHT_PX, BOTTOM_PANEL_DEFAULT_PX, BOTTOM_PANEL_MIN_PX, BREADCRUMB_HEIGHT,
    BREADCRUMB_HEIGHT_PX, DesktopPlatform, EXPLORER_ROW_HEIGHT, FontFamilies,
    LEFT_SIDEBAR_ADE_DEFAULT_PX, LEFT_SIDEBAR_DEFAULT_PX, LEFT_SIDEBAR_MIN_PX,
    MACOS_TRAFFIC_LIGHT_INSET_PX, OMNIJUMP_WIDTH_PX, PANEL_HEADER_HEIGHT_PX,
    RIGHT_PANEL_DEFAULT_PX, RIGHT_PANEL_FIRST_OPEN_MAX_RATIO, RIGHT_PANEL_FIRST_OPEN_TARGET_PX,
    RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX, RIGHT_PANEL_MIN_PX, Radii, SASH_HIT_ZONE_PX,
    SIDEBAR_HEADER_HEIGHT, STATUS_BAR_HEIGHT, STATUS_STRIP_HEIGHT_PX, Spacing, TAB_BAR_HEIGHT,
    TAB_BAR_HEIGHT_PX, TITLEBAR_HEIGHT, TITLEBAR_HEIGHT_PX, TREE_ROW_HEIGHT_PX, TypeScale,
    clamp_bottom_panel_height, clamp_bottom_panel_height_zoomed, clamp_left_sidebar_width,
    clamp_left_sidebar_width_zoomed, clamp_right_panel_manual_width,
    clamp_right_panel_manual_width_zoomed, compute_initial_right_panel_width,
    compute_initial_right_panel_width_zoomed, format_zoom_percent,
    resolve_effective_sidebar_widths,
};
pub use icons::{
    ENGINE_BRANDS, EngineBrand, EngineBrandDescriptor, LlmVendorKind, OS_ICON_ALPINE,
    OS_ICON_ARCH, OS_ICON_DEBIAN, OS_ICON_KALI, OS_ICON_LINUX, OS_ICON_MACOS, OS_ICON_ROCKY,
    OS_ICON_UBUNTU, OS_ICON_WINDOWS, OsIconDescriptor, OsIconKind,
};
pub use keybindings::{
    CommandId, DEFAULT_KEYBINDINGS, KeyModifiers, KeyStroke, KeybindingDescriptor,
    default_keybindings, lookup_keybinding, shortcut_badge,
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

        // Exact official VS Code Modern brand accent hexes
        assert_eq!(dark.accent, ColorRgba::from_rgb(0x4DAAFC));
        assert_eq!(light.accent, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(dark.accent.to_hex(), "#4DAAFC");
        assert_eq!(light.accent.to_hex(), "#005FB8");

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
            dark.accent.contrast_ratio(dark.editor_bg) >= 6.5,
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
        assert!((r - 0x4D as f32 / 255.0).abs() < 1e-6);
        assert!((g - 0xAA as f32 / 255.0).abs() < 1e-6);
        assert!((b - 0xFC as f32 / 255.0).abs() < 1e-6);
        assert!((a - 1.0).abs() < 1e-6);
    }

    #[test]
    fn initial_right_panel_width_structural_fix_2() {
        assert_eq!(
            compute_initial_right_panel_width(1440.0, None, false),
            420.0
        );
        assert_eq!(compute_initial_right_panel_width(800.0, None, false), 360.0);
        assert_eq!(compute_initial_right_panel_width(500.0, None, false), 280.0);
        assert_eq!(
            compute_initial_right_panel_width(1440.0, Some(300.0), false),
            420.0
        );
        assert_eq!(
            compute_initial_right_panel_width(1200.0, Some(760.0), true),
            760.0
        );
        assert_eq!(
            compute_initial_right_panel_width(1440.0, Some(320.0), true),
            320.0
        );
        assert_eq!(
            compute_initial_right_panel_width(1440.0, Some(150.0), true),
            RIGHT_PANEL_MIN_PX
        );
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

        let zoom_in = lookup_keybinding(CommandId::ZoomIn);
        assert_eq!(zoom_in.primary_display(DesktopPlatform::MacOs), "⌘+");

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
            send_basket.primary_display(DesktopPlatform::MacOs),
            "⇧⌥⌘↵"
        );
    }

    #[test]
    fn os_icons_engine_brands_and_llm_vendors_match_spec() {
        assert_eq!(
            OsIconKind::Windows.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0x4DAAFC)
        );
        assert_eq!(
            OsIconKind::Windows.descriptor().brand_color_light,
            ColorRgba::from_rgb(0x005FB8)
        );
        assert_eq!(
            OsIconKind::Kali.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0x58A6FF)
        );
        assert_eq!(
            OsIconKind::Kali.descriptor().brand_color_light,
            ColorRgba::from_rgb(0x1958D2)
        );
        assert_eq!(OsIconKind::Kali.descriptor().emblem_id, "os-kali-dragon");
        assert_eq!(
            OsIconKind::Ubuntu.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0xFB6A38)
        );
        assert_eq!(
            OsIconKind::Debian.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0xF8688E)
        );
        assert_eq!(
            OsIconKind::Rocky.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0x10B981)
        );
        assert_eq!(
            OsIconKind::Arch.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0x2CA8E6)
        );
        assert_eq!(
            EngineBrand::Codex.descriptor().brand_color_dark,
            ColorRgba::from_rgb(0x34D399)
        );
        assert_eq!(
            EngineBrand::Codex.descriptor().brand_color_light,
            ColorRgba::from_rgb(0x046C4E)
        );
        assert!(EngineBrand::Codex.descriptor().badge_bg_dark.a() > 0);
        assert!(EngineBrand::Codex.descriptor().badge_bg_light.a() > 0);

        assert_eq!(
            OsIconKind::resolve("linux", Some("Kali GNU/Linux Rolling")),
            OsIconKind::Kali
        );
        assert_eq!(
            OsIconKind::resolve("linux", Some("Rocky Linux 9.4")),
            OsIconKind::Rocky
        );
        assert_eq!(
            OsIconKind::resolve("linux", Some("Arch Linux")),
            OsIconKind::Arch
        );
        assert_eq!(
            OsIconKind::resolve("linux", Some("Alpine Linux v3.20")),
            OsIconKind::Alpine
        );
        assert_eq!(OsIconKind::resolve("darwin", None), OsIconKind::MacOs);
        assert_eq!(OsIconKind::resolve("win32", None), OsIconKind::Windows);

        assert_eq!(EngineBrand::ALL.len(), 8);
        assert_eq!(EngineBrand::from_id("aexus-claude"), Some(EngineBrand::Claude));
        assert_eq!(EngineBrand::from_id("agy"), Some(EngineBrand::Antigravity));
        assert_eq!(EngineBrand::from_id("pi"), Some(EngineBrand::Pi));
        assert_eq!(
            LlmVendorKind::resolve(Some("Hydrogen Medium"), Some(EngineBrand::Antigravity)),
            LlmVendorKind::Gemini
        );
        assert_eq!(
            LlmVendorKind::resolve(Some("deepseek-flash-low"), Some(EngineBrand::Claude)),
            LlmVendorKind::DeepSeek
        );
        assert_eq!(FontFamilies::MACOS.ui_sans, ".SystemUIFont");
        assert_eq!(FontFamilies::WINDOWS.mono, "Cascadia Mono");
    }

    #[test]
    fn vscode_dark_and_light_modern_palettes_match_ux_spec() {
        let dark = ThemeTokens::dark();
        assert_eq!(dark.window_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.titlebar_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.titlebar_inactive_bg, ColorRgba::from_rgb(0x1F1F1F));
        assert_eq!(dark.activity_bar_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.activity_bar_fg, ColorRgba::from_rgb(0xD7D7D7));
        assert_eq!(dark.activity_bar_inactive_fg, ColorRgba::from_rgb(0x868686));
        assert_eq!(
            dark.activity_bar_active_border,
            ColorRgba::from_rgb(0x0078D4)
        );
        assert_eq!(dark.sidebar_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.panel_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.editor_bg, ColorRgba::from_rgb(0x1F1F1F));
        assert_eq!(dark.tab_active_bg, ColorRgba::from_rgb(0x1F1F1F));
        assert_eq!(dark.tab_inactive_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.tab_hover_bg, ColorRgba::from_rgb(0x1F1F1F));
        assert_eq!(dark.tab_active_top_border, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(dark.tab_active_border_top, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(
            dark.tab_unfocused_active_top_border,
            ColorRgba::from_rgb(0x2B2B2B)
        );
        assert_eq!(dark.tab_unfocused_border_top, ColorRgba::from_rgb(0x2B2B2B));
        assert_eq!(dark.surface_2, ColorRgba::from_rgb(0x252526));
        assert_eq!(dark.border_subtle, ColorRgba::from_rgb(0x2B2B2B));
        assert_eq!(dark.border_focus, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(dark.input_bg, ColorRgba::from_rgb(0x313131));
        assert_eq!(dark.input_border, ColorRgba::from_rgb(0x3C3C3C));
        assert_eq!(dark.button_bg, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(dark.button_hover_bg, ColorRgba::from_rgb(0x026EC1));
        assert_eq!(dark.button_sec_bg, ColorRgba::from_rgb(0x313131));
        assert_eq!(dark.button_danger_bg, ColorRgba::from_rgb(0xC72E2E));
        assert_eq!(dark.menu_bg, ColorRgba::from_rgb(0x1F1F1F));
        assert_eq!(dark.menu_border, ColorRgba::from_rgb(0x454545));
        assert_eq!(dark.list_hover_bg, ColorRgba::from_rgb(0x2A2D2E));
        assert_eq!(dark.list_active_selection_bg, ColorRgba::from_rgb(0x04395E));
        assert_eq!(dark.list_active_selection_fg, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(
            dark.list_inactive_selection_bg,
            ColorRgba::from_rgb(0x37373D)
        );
        assert_eq!(dark.status_bar_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.status_bar_fg, ColorRgba::from_rgb(0xCCCCCC));
        assert_eq!(dark.status_bar_remote_bg, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(
            dark.status_bar_prominent_bg,
            ColorRgba::from_rgba_u32(0x6E76_8166)
        );
        assert_eq!(dark.mode_ade_active_border, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(dark.mode_ade_active_fg, ColorRgba::from_rgb(0x75BEFF));
        assert_ne!(dark.mode_ade_active_bg, dark.mode_active_bg);
        assert_eq!(dark.status_running, ColorRgba::from_rgb(0x4DAAFC));
        assert_eq!(dark.status_waiting, ColorRgba::from_rgb(0xCCA700));
        assert_eq!(dark.status_idle, ColorRgba::from_rgb(0x73C991));
        assert_eq!(dark.status_error, ColorRgba::from_rgb(0xF14C4C));
        assert_eq!(dark.text_primary, ColorRgba::from_rgb(0xCCCCCC));
        assert_eq!(dark.text_strong, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(dark.text_muted, ColorRgba::from_rgb(0x9D9D9D));
        assert_eq!(dark.line_number_fg, ColorRgba::from_rgb(0x6E7681));
        assert_eq!(dark.line_number_active_fg, ColorRgba::from_rgb(0xCCCCCC));
        assert_eq!(dark.syntax.keyword_storage, ColorRgba::from_rgb(0x569CD6));
        assert_eq!(dark.syntax.keyword, ColorRgba::from_rgb(0xC586C0));
        assert_eq!(dark.syntax.string, ColorRgba::from_rgb(0xCE9178));
        assert_eq!(dark.terminal.cursor, ColorRgba::from_rgb(0xAEAFAD));
        assert_eq!(dark.terminal.black, ColorRgba::from_rgb(0x000000));
        assert_eq!(dark.terminal.bright_white, ColorRgba::from_rgb(0xE5E5E5));

        let light = ThemeTokens::light();
        assert_eq!(light.window_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.titlebar_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.titlebar_inactive_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.activity_bar_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.activity_bar_fg, ColorRgba::from_rgb(0x1F1F1F));
        assert_eq!(
            light.activity_bar_inactive_fg,
            ColorRgba::from_rgb(0x616161)
        );
        assert_eq!(
            light.activity_bar_active_border,
            ColorRgba::from_rgb(0x005FB8)
        );
        assert_eq!(light.sidebar_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.panel_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.editor_bg, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(light.tab_active_bg, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(light.tab_inactive_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.tab_hover_bg, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(light.tab_active_top_border, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.tab_active_border_top, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(
            light.tab_unfocused_active_top_border,
            ColorRgba::from_rgb(0xE5E5E5)
        );
        assert_eq!(
            light.tab_unfocused_border_top,
            ColorRgba::from_rgb(0xE5E5E5)
        );
        assert_eq!(light.surface_sunken, ColorRgba::from_rgb(0xF3F3F3));
        assert_eq!(light.surface_0, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.surface_1, ColorRgba::from_rgb(0xF3F3F3));
        assert_eq!(light.surface_2, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(light.border_subtle, ColorRgba::from_rgb(0xE5E5E5));
        assert_eq!(light.border_focus, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.input_bg, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(light.input_border, ColorRgba::from_rgb(0xCECECE));
        assert_eq!(light.button_bg, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.button_hover_bg, ColorRgba::from_rgb(0x0258A8));
        assert_eq!(light.button_sec_bg, ColorRgba::from_rgb(0xE5E5E5));
        assert_eq!(light.button_danger_bg, ColorRgba::from_rgb(0xD13438));
        assert_eq!(light.menu_bg, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(light.menu_border, ColorRgba::from_rgb(0xCECECE));
        assert_eq!(light.list_hover_bg, ColorRgba::from_rgb(0xF2F2F2));
        assert_eq!(
            light.list_active_selection_bg,
            ColorRgba::from_rgb(0xE8E8E8)
        );
        assert_eq!(
            light.list_active_selection_fg,
            ColorRgba::from_rgb(0x000000)
        );
        assert_eq!(
            light.list_inactive_selection_bg,
            ColorRgba::from_rgb(0xE4E6F1)
        );
        assert_eq!(light.status_bar_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.status_bar_fg, ColorRgba::from_rgb(0x3B3B3B));
        assert_eq!(light.status_bar_remote_bg, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(
            light.status_bar_prominent_bg,
            ColorRgba::from_rgba_u32(0x6E76_8166)
        );
        assert_eq!(light.mode_ade_active_border, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.mode_ade_active_fg, ColorRgba::from_rgb(0x005FB8));
        assert_ne!(light.mode_ade_active_bg, light.mode_active_bg);
        assert_eq!(light.status_running, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.status_waiting, ColorRgba::from_rgb(0xBF8803));
        assert_eq!(light.status_idle, ColorRgba::from_rgb(0x388A34));
        assert_eq!(light.status_error, ColorRgba::from_rgb(0xE51400));
        assert_eq!(light.text_primary, ColorRgba::from_rgb(0x3B3B3B));
        assert_eq!(light.text_strong, ColorRgba::from_rgb(0x1F1F1F));
        assert_eq!(light.text_muted, ColorRgba::from_rgb(0x616161));
        assert_eq!(light.line_number_fg, ColorRgba::from_rgb(0x6E7681));
        assert_eq!(light.line_number_active_fg, ColorRgba::from_rgb(0x171184));
        assert_eq!(light.syntax.keyword_storage, ColorRgba::from_rgb(0x0000FF));
        assert_eq!(light.syntax.keyword, ColorRgba::from_rgb(0xAF00DB));
        assert_eq!(light.syntax.string, ColorRgba::from_rgb(0xA31515));
        assert_eq!(light.terminal.cursor, ColorRgba::from_rgb(0x3B3B3B));
        assert_eq!(light.terminal.green, ColorRgba::from_rgb(0x107C10));
        assert_eq!(light.terminal.bright_red, ColorRgba::from_rgb(0xF14C4C));
        assert_eq!(light.terminal.bright_blue, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.terminal.bright_magenta, ColorRgba::from_rgb(0xD670D6));
        assert_eq!(light.terminal.bright_cyan, ColorRgba::from_rgb(0x29B8DB));
    }

    #[test]
    fn all_os_icons_and_engine_brands_meet_wcag_aa_contrast() {
        let dark = ThemeTokens::dark();
        let light = ThemeTokens::light();

        for kind in OsIconKind::ALL {
            let desc = kind.descriptor();
            let dark_fg = desc.brand_color(ThemeAppearance::Dark);
            let light_fg = desc.brand_color(ThemeAppearance::Light);
            let dark_badge = desc.badge_bg(ThemeAppearance::Dark);
            let light_badge = desc.badge_bg(ThemeAppearance::Light);
            assert!(dark_badge.a() > 0, "{} dark badge_bg alpha must be > 0", desc.label);
            assert!(light_badge.a() > 0, "{} light badge_bg alpha must be > 0", desc.label);

            for (bg_name, bg) in [
                ("dark.panel_bg", dark.panel_bg),
                ("dark.editor_bg", dark.editor_bg),
                ("dark.list_hover_bg", dark.list_hover_bg),
                ("dark.badge_over_panel", dark_badge.blend_over(dark.panel_bg)),
                ("dark.badge_over_editor", dark_badge.blend_over(dark.editor_bg)),
            ] {
                let ratio = dark_fg.contrast_ratio(bg);
                assert!(
                    ratio >= 4.5,
                    "OsIcon {} dark ({}) vs {} contrast {:.2} < 4.5",
                    desc.label,
                    dark_fg.to_hex(),
                    bg_name,
                    ratio
                );
            }

            for (bg_name, bg) in [
                ("light.panel_bg", light.panel_bg),
                ("light.editor_bg", light.editor_bg),
                ("light.list_hover_bg", light.list_hover_bg),
                ("light.badge_over_panel", light_badge.blend_over(light.panel_bg)),
                ("light.badge_over_editor", light_badge.blend_over(light.editor_bg)),
            ] {
                let ratio = light_fg.contrast_ratio(bg);
                assert!(
                    ratio >= 4.5,
                    "OsIcon {} light ({}) vs {} contrast {:.2} < 4.5",
                    desc.label,
                    light_fg.to_hex(),
                    bg_name,
                    ratio
                );
            }
        }

        for brand in EngineBrand::ALL {
            let desc = brand.descriptor();
            let dark_fg = desc.color(ThemeAppearance::Dark);
            let light_fg = desc.color(ThemeAppearance::Light);
            let dark_badge = desc.badge_bg(ThemeAppearance::Dark);
            let light_badge = desc.badge_bg(ThemeAppearance::Light);
            assert!(
                dark_badge.a() > 0,
                "EngineBrand {} dark badge_bg alpha must be > 0",
                desc.display_name
            );
            assert!(
                light_badge.a() > 0,
                "EngineBrand {} light badge_bg alpha must be > 0",
                desc.display_name
            );

            for (bg_name, bg) in [
                ("dark.panel_bg", dark.panel_bg),
                ("dark.editor_bg", dark.editor_bg),
                ("dark.list_hover_bg", dark.list_hover_bg),
                ("dark.badge_over_panel", dark_badge.blend_over(dark.panel_bg)),
                ("dark.badge_over_editor", dark_badge.blend_over(dark.editor_bg)),
            ] {
                let ratio = dark_fg.contrast_ratio(bg);
                assert!(
                    ratio >= 4.5,
                    "EngineBrand {} dark ({}) vs {} contrast {:.2} < 4.5",
                    desc.display_name,
                    dark_fg.to_hex(),
                    bg_name,
                    ratio
                );
            }

            for (bg_name, bg) in [
                ("light.panel_bg", light.panel_bg),
                ("light.editor_bg", light.editor_bg),
                ("light.list_hover_bg", light.list_hover_bg),
                ("light.badge_over_panel", light_badge.blend_over(light.panel_bg)),
                ("light.badge_over_editor", light_badge.blend_over(light.editor_bg)),
            ] {
                let ratio = light_fg.contrast_ratio(bg);
                assert!(
                    ratio >= 4.5,
                    "EngineBrand {} light ({}) vs {} contrast {:.2} < 4.5",
                    desc.display_name,
                    light_fg.to_hex(),
                    bg_name,
                    ratio
                );
            }
        }
    }
}
