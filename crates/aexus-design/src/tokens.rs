//! Pure-Rust color primitives and complete Dark Modern / Light Modern design tokens.
//!
//! Zero GPUI dependency: `ColorRgba` stores packed `0xRRGGBBAA` so both `aexus-ui`
//! and headless / CLI tools can consume exact theme values without pulling in a GUI runtime.

use serde::{Deserialize, Serialize};

/// Packed 32-bit RGBA color (`0xRRGGBBAA`).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ColorRgba(pub u32);

impl ColorRgba {
    /// Creates an opaque color from a 24-bit `0xRRGGBB` hex literal.
    #[inline]
    pub const fn from_rgb(rgb: u32) -> Self {
        Self(((rgb & 0x00FF_FFFF) << 8) | 0xFF)
    }

    /// Creates a color from a 32-bit `0xRRGGBBAA` literal.
    #[inline]
    pub const fn from_rgba_u32(rgba: u32) -> Self {
        Self(rgba)
    }

    /// Creates a color from 8-bit channel values.
    #[inline]
    pub const fn new(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self::from_rgba(r, g, b, a)
    }

    #[inline]
    pub const fn from_rgba(r: u8, g: u8, b: u8, a: u8) -> Self {
        Self(((r as u32) << 24) | ((g as u32) << 16) | ((b as u32) << 8) | (a as u32))
    }

    /// Creates a color from a 24-bit `0xRRGGBB` literal and normalized alpha in `[0.0, 1.0]`.
    #[inline]
    pub fn from_rgb_alpha(rgb: u32, alpha: f32) -> Self {
        let a = (alpha.clamp(0.0, 1.0) * 255.0).round() as u8;
        Self(((rgb & 0x00FF_FFFF) << 8) | (a as u32))
    }

    /// Returns a copy of this color with its alpha replaced by `alpha` in `[0.0, 1.0]`.
    #[inline]
    pub fn with_alpha(self, alpha: f32) -> Self {
        let a = (alpha.clamp(0.0, 1.0) * 255.0).round() as u8;
        Self((self.0 & 0xFFFF_FF00) | (a as u32))
    }

    #[inline]
    pub const fn r(self) -> u8 {
        ((self.0 >> 24) & 0xFF) as u8
    }

    #[inline]
    pub const fn g(self) -> u8 {
        ((self.0 >> 16) & 0xFF) as u8
    }

    #[inline]
    pub const fn b(self) -> u8 {
        ((self.0 >> 8) & 0xFF) as u8
    }

    #[inline]
    pub const fn a(self) -> u8 {
        (self.0 & 0xFF) as u8
    }

    /// Returns the packed `0xRRGGBBAA` value (directly compatible with `gpui::rgba`).
    #[inline]
    pub const fn to_rgba_u32(self) -> u32 {
        self.0
    }

    /// Returns the 24-bit `0xRRGGBB` value (dropping alpha).
    #[inline]
    pub const fn to_rgb_u32(self) -> u32 {
        (self.0 >> 8) & 0x00FF_FFFF
    }

    /// Returns normalized `(r, g, b, a)` channels in `[0.0, 1.0]`.
    #[inline]
    pub fn to_f32_tuple(self) -> (f32, f32, f32, f32) {
        (
            self.r() as f32 / 255.0,
            self.g() as f32 / 255.0,
            self.b() as f32 / 255.0,
            self.a() as f32 / 255.0,
        )
    }

    /// Formats as `#RRGGBB` when opaque, or `#RRGGBBAA` when translucent.
    pub fn to_hex(self) -> String {
        if self.a() == 0xFF {
            format!("#{:02X}{:02X}{:02X}", self.r(), self.g(), self.b())
        } else {
            format!(
                "#{:02X}{:02X}{:02X}{:02X}",
                self.r(),
                self.g(),
                self.b(),
                self.a()
            )
        }
    }

    /// Computes WCAG 2.1 relative luminance in `[0.0, 1.0]`.
    pub fn relative_luminance(self) -> f64 {
        fn linearize(channel: u8) -> f64 {
            let s = channel as f64 / 255.0;
            if s <= 0.03928 {
                s / 12.92
            } else {
                ((s + 0.055) / 1.055).powf(2.4)
            }
        }
        0.2126 * linearize(self.r()) + 0.7152 * linearize(self.g()) + 0.0722 * linearize(self.b())
    }

    /// Computes the WCAG 2.1 contrast ratio (`>= 1.0`) between two opaque colors.
    pub fn contrast_ratio(self, other: Self) -> f64 {
        let l1 = self.relative_luminance();
        let l2 = other.relative_luminance();
        let (lighter, darker) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
        (lighter + 0.05) / (darker + 0.05)
    }
}

/// Active theme appearance.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeAppearance {
    Dark,
    Light,
}

impl ThemeAppearance {
    #[inline]
    pub const fn toggled(self) -> Self {
        match self {
            Self::Dark => Self::Light,
            Self::Light => Self::Dark,
        }
    }

    #[inline]
    pub const fn is_dark(self) -> bool {
        matches!(self, Self::Dark)
    }
}

/// Syntax highlighting token palette for the code editor and code fences.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyntaxPalette {
    pub keyword: ColorRgba,
    pub keyword_storage: ColorRgba,
    pub string: ColorRgba,
    pub type_name: ColorRgba,
    pub function: ColorRgba,
    pub comment: ColorRgba,
    pub number: ColorRgba,
    pub operator: ColorRgba,
    pub property: ColorRgba,
    pub constant: ColorRgba,
    pub variable: ColorRgba,
    pub punctuation: ColorRgba,
    pub tag: ColorRgba,
    pub attribute: ColorRgba,
    pub escape: ColorRgba,
    pub invalid: ColorRgba,
}

/// Diff & multi-diff gutter and inline highlight colors.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffPalette {
    pub added_bg: ColorRgba,
    pub added_fg: ColorRgba,
    pub added_gutter: ColorRgba,
    pub deleted_bg: ColorRgba,
    pub deleted_fg: ColorRgba,
    pub deleted_gutter: ColorRgba,
    pub modified_gutter: ColorRgba,
    pub hunk_header_bg: ColorRgba,
    pub hunk_header_fg: ColorRgba,
    pub inline_added_bg: ColorRgba,
    pub inline_deleted_bg: ColorRgba,
}

/// 16-color ANSI terminal palette plus canvas/cursor/selection colors.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalAnsiPalette {
    pub background: ColorRgba,
    pub foreground: ColorRgba,
    pub cursor: ColorRgba,
    pub selection: ColorRgba,
    pub black: ColorRgba,
    pub red: ColorRgba,
    pub green: ColorRgba,
    pub yellow: ColorRgba,
    pub blue: ColorRgba,
    pub magenta: ColorRgba,
    pub cyan: ColorRgba,
    pub white: ColorRgba,
    pub bright_black: ColorRgba,
    pub bright_red: ColorRgba,
    pub bright_green: ColorRgba,
    pub bright_yellow: ColorRgba,
    pub bright_blue: ColorRgba,
    pub bright_magenta: ColorRgba,
    pub bright_cyan: ColorRgba,
    pub bright_white: ColorRgba,
}

impl TerminalAnsiPalette {
    /// Returns the 16 standard ANSI colors in canonical index order `0..16`.
    #[inline]
    pub const fn as_ansi16(&self) -> [ColorRgba; 16] {
        [
            self.black,
            self.red,
            self.green,
            self.yellow,
            self.blue,
            self.magenta,
            self.cyan,
            self.white,
            self.bright_black,
            self.bright_red,
            self.bright_green,
            self.bright_yellow,
            self.bright_blue,
            self.bright_magenta,
            self.bright_cyan,
            self.bright_white,
        ]
    }
}

/// Complete design-token palette for Aexus Code (Dark Modern & Light Modern).
///
/// Exact hex & translucent overlay values extracted from legacy `aexusTokens.css`,
/// `adeColors.ts`, `adeSidebarDeck.css`, `adeCloudHosts.css`, `titlebarpart.css`,
/// and `aexusThemeToggle.ts`.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeTokens {
    pub appearance: ThemeAppearance,

    // --- Workbench Regions ---
    pub window_bg: ColorRgba,
    pub titlebar_bg: ColorRgba,
    pub titlebar_inactive_bg: ColorRgba,
    pub activity_bar_bg: ColorRgba,
    pub activity_bar_fg: ColorRgba,
    pub activity_bar_inactive_fg: ColorRgba,
    pub activity_bar_active_border: ColorRgba,
    pub sidebar_bg: ColorRgba,
    pub left_sidebar_bg: ColorRgba,
    pub editor_bg: ColorRgba,
    pub studio_canvas_bg: ColorRgba,
    pub panel_bg: ColorRgba,
    pub bottom_panel_bg: ColorRgba,
    pub right_panel_bg: ColorRgba,
    pub status_strip_bg: ColorRgba,

    // --- VS Code Modern Chrome & Lists ---
    pub tab_active_bg: ColorRgba,
    pub tab_inactive_bg: ColorRgba,
    pub tab_hover_bg: ColorRgba,
    pub tab_active_top_border: ColorRgba,
    pub tab_active_border_top: ColorRgba,
    pub tab_unfocused_active_top_border: ColorRgba,
    pub tab_unfocused_border_top: ColorRgba,
    pub list_hover_bg: ColorRgba,
    pub list_active_selection_bg: ColorRgba,
    pub list_active_selection_fg: ColorRgba,
    pub list_inactive_selection_bg: ColorRgba,
    pub menu_bg: ColorRgba,
    pub menu_border: ColorRgba,
    pub status_bar_bg: ColorRgba,
    pub status_bar_fg: ColorRgba,
    pub status_bar_remote_bg: ColorRgba,
    pub status_bar_hover_bg: ColorRgba,
    pub status_bar_prominent_bg: ColorRgba,
    pub command_center_bg: ColorRgba,
    pub command_center_hover_bg: ColorRgba,
    pub command_center_border: ColorRgba,

    // --- Toolbar, Tooltip & Keycap Chrome ---
    pub toolbar_hover_bg: ColorRgba,
    pub toolbar_active_bg: ColorRgba,
    pub tooltip_bg: ColorRgba,
    pub tooltip_border: ColorRgba,
    pub tooltip_fg: ColorRgba,
    pub kbd_bg: ColorRgba,
    pub kbd_border: ColorRgba,
    pub kbd_bottom_border: ColorRgba,

    // --- Elevation Surfaces (`aexusTokens.css` surface-sunken..surface-4) ---
    pub surface_sunken: ColorRgba,
    pub surface_0: ColorRgba,
    pub surface_1: ColorRgba,
    pub surface_2: ColorRgba,
    pub surface_3: ColorRgba,
    pub surface_4: ColorRgba,
    pub glass_bg: ColorRgba,

    // --- Recessed Input Wells ---
    pub input_bg: ColorRgba,
    pub input_border: ColorRgba,
    pub input_placeholder: ColorRgba,

    // --- Borders & Highlights ---
    pub border_subtle: ColorRgba,
    pub border_hairline_subtle: ColorRgba,
    pub border_hairline: ColorRgba,
    pub border_active: ColorRgba,
    pub border_strong: ColorRgba,
    pub border_focus: ColorRgba,
    pub highlight_top: ColorRgba,

    // --- Typography / Ink ---
    pub text_primary: ColorRgba,
    pub text_strong: ColorRgba,
    pub text_secondary: ColorRgba,
    pub text_muted: ColorRgba,
    pub line_number: ColorRgba,
    pub line_number_active: ColorRgba,
    pub line_number_fg: ColorRgba,
    pub line_number_active_fg: ColorRgba,
    pub active_line_bg: ColorRgba,

    // --- Brand & Interactive Accents ---
    pub accent: ColorRgba,
    pub accent_primary_button: ColorRgba,
    pub accent_primary_button_hover: ColorRgba,
    pub button_bg: ColorRgba,
    pub button_hover_bg: ColorRgba,
    pub button_sec_bg: ColorRgba,
    pub button_danger_bg: ColorRgba,
    pub accent_cloud_button: ColorRgba,
    pub accent_cloud_button_hover: ColorRgba,
    pub accent_deck: ColorRgba,
    pub accent_rework: ColorRgba,
    pub selection_bg: ColorRgba,
    pub hover_bg: ColorRgba,

    // --- Titlebar Mode Switch & Pill Accents (`titlebarpart.css`) ---
    pub mode_track_bg: ColorRgba,
    pub mode_track_border: ColorRgba,
    pub mode_active_bg: ColorRgba,
    pub mode_active_border: ColorRgba,
    pub mode_ade_active_bg: ColorRgba,
    pub mode_ade_active_border: ColorRgba,
    pub mode_ade_active_fg: ColorRgba,
    pub theme_pill_fg: ColorRgba,
    pub theme_pill_bg: ColorRgba,
    pub theme_pill_border: ColorRgba,
    pub theme_pill_hover_fg: ColorRgba,
    pub theme_pill_hover_bg: ColorRgba,
    pub theme_pill_hover_border: ColorRgba,
    pub cloud_pill_fg: ColorRgba,
    pub cloud_pill_bg: ColorRgba,
    pub cloud_pill_border: ColorRgba,
    pub cloud_pill_hover_fg: ColorRgba,
    pub cloud_pill_hover_bg: ColorRgba,
    pub cloud_pill_hover_border: ColorRgba,

    // --- Semantic & Live Agent Status ---
    pub success: ColorRgba,
    pub warn: ColorRgba,
    pub warning: ColorRgba,
    pub danger: ColorRgba,
    pub info: ColorRgba,
    pub status_running: ColorRgba,
    pub status_waiting: ColorRgba,
    pub status_idle: ColorRgba,
    pub status_error: ColorRgba,

    // --- Specialized Sub-Palettes ---
    pub diff: DiffPalette,
    pub syntax: SyntaxPalette,
    pub terminal: TerminalAnsiPalette,
}

impl ThemeTokens {
    /// Returns the palette matching `appearance`.
    #[inline]
    pub const fn for_appearance(appearance: ThemeAppearance) -> Self {
        match appearance {
            ThemeAppearance::Dark => Self::dark(),
            ThemeAppearance::Light => Self::light(),
        }
    }

    /// Default Dark Modern palette (`Default Dark Modern` + `aexusTokens.css` dark).
    pub const fn dark() -> Self {
        Self {
            appearance: ThemeAppearance::Dark,

            // Regions (VS Code Dark Modern)
            window_bg: ColorRgba::from_rgb(0x181818),
            titlebar_bg: ColorRgba::from_rgb(0x181818),
            titlebar_inactive_bg: ColorRgba::from_rgb(0x1F1F1F),
            activity_bar_bg: ColorRgba::from_rgb(0x181818),
            activity_bar_fg: ColorRgba::from_rgb(0xD7D7D7),
            activity_bar_inactive_fg: ColorRgba::from_rgb(0x868686),
            activity_bar_active_border: ColorRgba::from_rgb(0x0078D4),
            sidebar_bg: ColorRgba::from_rgb(0x181818),
            left_sidebar_bg: ColorRgba::from_rgb(0x181818),
            editor_bg: ColorRgba::from_rgb(0x1F1F1F),
            studio_canvas_bg: ColorRgba::from_rgb(0x1F1F1F),
            panel_bg: ColorRgba::from_rgb(0x181818),
            bottom_panel_bg: ColorRgba::from_rgb(0x181818),
            right_panel_bg: ColorRgba::from_rgb(0x181818),
            status_strip_bg: ColorRgba::from_rgb(0x181818),

            // VS Code Modern Chrome & Lists
            tab_active_bg: ColorRgba::from_rgb(0x1F1F1F),
            tab_inactive_bg: ColorRgba::from_rgb(0x181818),
            tab_hover_bg: ColorRgba::from_rgb(0x1F1F1F),
            tab_active_top_border: ColorRgba::from_rgb(0x0078D4),
            tab_active_border_top: ColorRgba::from_rgb(0x0078D4),
            tab_unfocused_active_top_border: ColorRgba::from_rgb(0x2B2B2B),
            tab_unfocused_border_top: ColorRgba::from_rgb(0x2B2B2B),
            list_hover_bg: ColorRgba::from_rgb(0x2A2D2E),
            list_active_selection_bg: ColorRgba::from_rgb(0x04395E),
            list_active_selection_fg: ColorRgba::from_rgb(0xFFFFFF),
            list_inactive_selection_bg: ColorRgba::from_rgb(0x37373D),
            menu_bg: ColorRgba::from_rgb(0x222222),
            menu_border: ColorRgba::from_rgb(0x313131),
            status_bar_bg: ColorRgba::from_rgb(0x181818),
            status_bar_fg: ColorRgba::from_rgb(0xCCCCCC),
            status_bar_remote_bg: ColorRgba::from_rgb(0x0078D4),
            status_bar_hover_bg: ColorRgba::from_rgba_u32(0xF1F1_F133),
            status_bar_prominent_bg: ColorRgba::from_rgba_u32(0x6E76_8166),
            command_center_bg: ColorRgba::from_rgb(0x242424),
            command_center_hover_bg: ColorRgba::from_rgb(0x2A2D2E),
            command_center_border: ColorRgba::from_rgb(0x3C3C3C),

            // Toolbar, Tooltip & Keycap Chrome
            toolbar_hover_bg: ColorRgba::from_rgba(90, 93, 94, 79), // rgba(90, 93, 94, 0.31)
            toolbar_active_bg: ColorRgba::from_rgba(99, 102, 103, 92),
            tooltip_bg: ColorRgba::from_rgb(0x252526),
            tooltip_border: ColorRgba::from_rgb(0x313131),
            tooltip_fg: ColorRgba::from_rgb(0xCCCCCC),
            kbd_bg: ColorRgba::from_rgba(128, 128, 128, 43), // rgba(128, 128, 128, 0.17)
            kbd_border: ColorRgba::from_rgba(68, 68, 68, 153),
            kbd_bottom_border: ColorRgba::from_rgba(85, 85, 85, 178),

            // Elevation surfaces (`#1b1b1b` sunken -> `#1f1f1f` -> `#222224` -> `#252526` -> `#28282b` -> `#2c2c30`)
            surface_sunken: ColorRgba::from_rgb(0x1B1B1B),
            surface_0: ColorRgba::from_rgb(0x1F1F1F),
            surface_1: ColorRgba::from_rgb(0x222224),
            surface_2: ColorRgba::from_rgb(0x252526),
            surface_3: ColorRgba::from_rgb(0x28282B),
            surface_4: ColorRgba::from_rgb(0x2C2C30),
            glass_bg: ColorRgba::from_rgba(32, 32, 34, 214),

            // Recessed inputs
            input_bg: ColorRgba::from_rgb(0x313131),
            input_border: ColorRgba::from_rgb(0x3C3C3C),
            input_placeholder: ColorRgba::from_rgb(0x989898),

            // Borders (`aexusTokens.css` 6% / 10% / 16% hairlines + `#2b2b2b` subtle)
            border_subtle: ColorRgba::from_rgb(0x2B2B2B),
            border_hairline_subtle: ColorRgba::from_rgba(204, 204, 204, 15), // 6%
            border_hairline: ColorRgba::from_rgba(204, 204, 204, 26),        // 10%
            border_active: ColorRgba::from_rgba(204, 204, 204, 41),          // 16%
            border_strong: ColorRgba::from_rgb(0x454545),
            border_focus: ColorRgba::from_rgb(0x0078D4),
            highlight_top: ColorRgba::from_rgba(255, 255, 255, 15), // 6%

            // Typography / ink
            text_primary: ColorRgba::from_rgb(0xCCCCCC),
            text_strong: ColorRgba::from_rgb(0xFFFFFF),
            text_secondary: ColorRgba::from_rgb(0xCBD5E1),
            text_muted: ColorRgba::from_rgb(0x9D9D9D),
            line_number: ColorRgba::from_rgb(0x6E7681),
            line_number_active: ColorRgba::from_rgb(0xCCCCCC),
            line_number_fg: ColorRgba::from_rgb(0x6E7681),
            line_number_active_fg: ColorRgba::from_rgb(0xCCCCCC),
            active_line_bg: ColorRgba::from_rgba_u32(0xFFFF_FF0A),

            // Accents
            accent: ColorRgba::from_rgb(0x38BDF8),
            accent_primary_button: ColorRgba::from_rgb(0x0078D4),
            accent_primary_button_hover: ColorRgba::from_rgb(0x026EC1),
            button_bg: ColorRgba::from_rgb(0x0078D4),
            button_hover_bg: ColorRgba::from_rgb(0x026EC1),
            button_sec_bg: ColorRgba::from_rgba(0, 0, 0, 0),
            button_danger_bg: ColorRgba::from_rgb(0xC72E2E),
            accent_cloud_button: ColorRgba::from_rgb(0x0369A1),
            accent_cloud_button_hover: ColorRgba::from_rgb(0x075985),
            accent_deck: ColorRgba::from_rgb(0x60A5FA),
            accent_rework: ColorRgba::from_rgb(0xC084FC),
            selection_bg: ColorRgba::from_rgb(0x264F78),
            hover_bg: ColorRgba::from_rgb(0x2A2D2E),

            // Titlebar Mode Switch & Pill Accents
            mode_track_bg: ColorRgba::from_rgb(0x141414),
            mode_track_border: ColorRgba::from_rgba_u32(0xCCCC_CC33),
            mode_active_bg: ColorRgba::from_rgb(0x2D2D30),
            mode_active_border: ColorRgba::from_rgba(204, 204, 204, 46),
            mode_ade_active_bg: ColorRgba::from_rgba(0, 120, 212, 56), // 22% #0078D4
            mode_ade_active_border: ColorRgba::from_rgb(0x0078D4),
            mode_ade_active_fg: ColorRgba::from_rgb(0x75BEFF),
            theme_pill_fg: ColorRgba::from_rgb(0xFCD34D),
            theme_pill_bg: ColorRgba::from_rgba(251, 191, 36, 26),
            theme_pill_border: ColorRgba::from_rgba(251, 191, 36, 77),
            theme_pill_hover_fg: ColorRgba::from_rgb(0xFDE68A),
            theme_pill_hover_bg: ColorRgba::from_rgba(251, 191, 36, 46),
            theme_pill_hover_border: ColorRgba::from_rgba(251, 191, 36, 138),
            cloud_pill_fg: ColorRgba::from_rgb(0x38BDF8),
            cloud_pill_bg: ColorRgba::from_rgba(56, 189, 248, 36),
            cloud_pill_border: ColorRgba::from_rgba(56, 189, 248, 89),
            cloud_pill_hover_fg: ColorRgba::from_rgb(0xBAE6FD),
            cloud_pill_hover_bg: ColorRgba::from_rgba(56, 189, 248, 51),
            cloud_pill_hover_border: ColorRgba::from_rgba(56, 189, 248, 143),

            // Semantic & Live Agent Status
            success: ColorRgba::from_rgb(0x3FB950),
            warn: ColorRgba::from_rgb(0xD29922),
            warning: ColorRgba::from_rgb(0xD29922),
            danger: ColorRgba::from_rgb(0xF85149),
            info: ColorRgba::from_rgb(0x60A5FA),
            status_running: ColorRgba::from_rgb(0x3794FF),
            status_waiting: ColorRgba::from_rgb(0xCCA700),
            status_idle: ColorRgba::from_rgb(0x73C991),
            status_error: ColorRgba::from_rgb(0xF14C4C),

            // Diff
            diff: DiffPalette {
                added_bg: ColorRgba::from_rgba(46, 160, 67, 46),
                added_fg: ColorRgba::from_rgb(0x6EE7B7),
                added_gutter: ColorRgba::from_rgb(0x2EA043),
                deleted_bg: ColorRgba::from_rgba(248, 81, 73, 46),
                deleted_fg: ColorRgba::from_rgb(0xFCA5A5),
                deleted_gutter: ColorRgba::from_rgb(0xF85149),
                modified_gutter: ColorRgba::from_rgb(0x0078D4),
                hunk_header_bg: ColorRgba::from_rgba(56, 189, 248, 26),
                hunk_header_fg: ColorRgba::from_rgb(0x7DD3FC),
                inline_added_bg: ColorRgba::from_rgba(46, 160, 67, 92),
                inline_deleted_bg: ColorRgba::from_rgba(248, 81, 73, 92),
            },

            // Syntax (VS Code Dark Modern / Dark+)
            syntax: SyntaxPalette {
                keyword: ColorRgba::from_rgb(0xC586C0),
                keyword_storage: ColorRgba::from_rgb(0x569CD6),
                string: ColorRgba::from_rgb(0xCE9178),
                type_name: ColorRgba::from_rgb(0x4EC9B0),
                function: ColorRgba::from_rgb(0xDCDCAA),
                comment: ColorRgba::from_rgb(0x6A9955),
                number: ColorRgba::from_rgb(0xB5CEA8),
                operator: ColorRgba::from_rgb(0xD4D4D4),
                property: ColorRgba::from_rgb(0x9CDCFE),
                constant: ColorRgba::from_rgb(0x4FC1FF),
                variable: ColorRgba::from_rgb(0x9CDCFE),
                punctuation: ColorRgba::from_rgb(0xD4D4D4),
                tag: ColorRgba::from_rgb(0x569CD6),
                attribute: ColorRgba::from_rgb(0x9CDCFE),
                escape: ColorRgba::from_rgb(0xD7BA7D),
                invalid: ColorRgba::from_rgb(0xF44747),
            },

            // Terminal 16-color ANSI (`terminalColorRegistry.ts` Dark Modern verbatim)
            terminal: TerminalAnsiPalette {
                background: ColorRgba::from_rgb(0x181818),
                foreground: ColorRgba::from_rgb(0xCCCCCC),
                cursor: ColorRgba::from_rgb(0xAEAFAD),
                selection: ColorRgba::from_rgba(38, 79, 120, 180),
                black: ColorRgba::from_rgb(0x000000),
                red: ColorRgba::from_rgb(0xCD3131),
                green: ColorRgba::from_rgb(0x0DBC79),
                yellow: ColorRgba::from_rgb(0xE5E510),
                blue: ColorRgba::from_rgb(0x2472C8),
                magenta: ColorRgba::from_rgb(0xBC3FBC),
                cyan: ColorRgba::from_rgb(0x11A8CD),
                white: ColorRgba::from_rgb(0xE5E5E5),
                bright_black: ColorRgba::from_rgb(0x666666),
                bright_red: ColorRgba::from_rgb(0xF14C4C),
                bright_green: ColorRgba::from_rgb(0x23D18B),
                bright_yellow: ColorRgba::from_rgb(0xF5F543),
                bright_blue: ColorRgba::from_rgb(0x3B8EEA),
                bright_magenta: ColorRgba::from_rgb(0xD670D6),
                bright_cyan: ColorRgba::from_rgb(0x29B8DB),
                bright_white: ColorRgba::from_rgb(0xE5E5E5),
            },
        }
    }

    /// Default Light Modern palette (`Default Light Modern` + `aexusTokens.css` light).
    pub const fn light() -> Self {
        Self {
            appearance: ThemeAppearance::Light,

            // Regions (VS Code Light Modern)
            window_bg: ColorRgba::from_rgb(0xF8F8F8),
            titlebar_bg: ColorRgba::from_rgb(0xF8F8F8),
            titlebar_inactive_bg: ColorRgba::from_rgb(0xF8F8F8),
            activity_bar_bg: ColorRgba::from_rgb(0xF8F8F8),
            activity_bar_fg: ColorRgba::from_rgb(0x1F1F1F),
            activity_bar_inactive_fg: ColorRgba::from_rgb(0x616161),
            activity_bar_active_border: ColorRgba::from_rgb(0x005FB8),
            sidebar_bg: ColorRgba::from_rgb(0xF8F8F8),
            left_sidebar_bg: ColorRgba::from_rgb(0xF8F8F8),
            editor_bg: ColorRgba::from_rgb(0xFFFFFF),
            studio_canvas_bg: ColorRgba::from_rgb(0xFFFFFF),
            panel_bg: ColorRgba::from_rgb(0xF8F8F8),
            bottom_panel_bg: ColorRgba::from_rgb(0xF8F8F8),
            right_panel_bg: ColorRgba::from_rgb(0xF8F8F8),
            status_strip_bg: ColorRgba::from_rgb(0xF8F8F8),

            // VS Code Modern Chrome & Lists
            tab_active_bg: ColorRgba::from_rgb(0xFFFFFF),
            tab_inactive_bg: ColorRgba::from_rgb(0xF8F8F8),
            tab_hover_bg: ColorRgba::from_rgb(0xFFFFFF),
            tab_active_top_border: ColorRgba::from_rgb(0x005FB8),
            tab_active_border_top: ColorRgba::from_rgb(0x005FB8),
            tab_unfocused_active_top_border: ColorRgba::from_rgb(0xE5E5E5),
            tab_unfocused_border_top: ColorRgba::from_rgb(0xE5E5E5),
            list_hover_bg: ColorRgba::from_rgb(0xF2F2F2),
            list_active_selection_bg: ColorRgba::from_rgb(0xE8E8E8),
            list_active_selection_fg: ColorRgba::from_rgb(0x000000),
            list_inactive_selection_bg: ColorRgba::from_rgb(0xE4E6F1),
            menu_bg: ColorRgba::from_rgb(0xFFFFFF),
            menu_border: ColorRgba::from_rgb(0xCECECE),
            status_bar_bg: ColorRgba::from_rgb(0xF8F8F8),
            status_bar_fg: ColorRgba::from_rgb(0x3B3B3B),
            status_bar_remote_bg: ColorRgba::from_rgb(0x005FB8),
            status_bar_hover_bg: ColorRgba::from_rgba_u32(0x1F1F_1F11),
            status_bar_prominent_bg: ColorRgba::from_rgba_u32(0x6E76_8166),
            command_center_bg: ColorRgba::from_rgb(0xEFEFEF),
            command_center_hover_bg: ColorRgba::from_rgb(0xE8E8E8),
            command_center_border: ColorRgba::from_rgb(0xCECECE),

            // Toolbar, Tooltip & Keycap Chrome
            toolbar_hover_bg: ColorRgba::from_rgba(184, 184, 184, 79), // rgba(184, 184, 184, 0.31)
            toolbar_active_bg: ColorRgba::from_rgba(166, 166, 166, 92),
            tooltip_bg: ColorRgba::from_rgb(0xF3F3F3),
            tooltip_border: ColorRgba::from_rgb(0xE5E5E5),
            tooltip_fg: ColorRgba::from_rgb(0x3B3B3B),
            kbd_bg: ColorRgba::from_rgba(221, 221, 221, 115),
            kbd_border: ColorRgba::from_rgba(204, 204, 204, 178),
            kbd_bottom_border: ColorRgba::from_rgba(187, 187, 187, 196),

            // Elevation surfaces (`aexusTokens.css` light ceramic verbatim: `#F1F5F9` -> `#F4F6F9` -> `#F8FAFC` -> `#FFFFFF`)
            surface_sunken: ColorRgba::from_rgb(0xF1F5F9),
            surface_0: ColorRgba::from_rgb(0xF4F6F9),
            surface_1: ColorRgba::from_rgb(0xF8FAFC),
            surface_2: ColorRgba::from_rgb(0xFFFFFF),
            surface_3: ColorRgba::from_rgb(0xFFFFFF),
            surface_4: ColorRgba::from_rgb(0xFFFFFF),
            glass_bg: ColorRgba::from_rgba(255, 255, 255, 219),

            // Recessed inputs
            input_bg: ColorRgba::from_rgb(0xFFFFFF),
            input_border: ColorRgba::from_rgb(0xCECECE),
            input_placeholder: ColorRgba::from_rgb(0x767676),

            // Borders (`aexusTokens.css` light slate hairlines + `#e5e5e5`)
            border_subtle: ColorRgba::from_rgb(0xE5E5E5),
            border_hairline_subtle: ColorRgba::from_rgba(15, 23, 42, 15), // 6%
            border_hairline: ColorRgba::from_rgba(15, 23, 42, 26),        // 10%
            border_active: ColorRgba::from_rgba(15, 23, 42, 41),          // 16%
            border_strong: ColorRgba::from_rgb(0xD4D4D4),
            border_focus: ColorRgba::from_rgb(0x005FB8),
            highlight_top: ColorRgba::from_rgba(255, 255, 255, 217), // 85%

            // Typography / ink
            text_primary: ColorRgba::from_rgb(0x3B3B3B),
            text_strong: ColorRgba::from_rgb(0x1F1F1F),
            text_secondary: ColorRgba::from_rgb(0x334155),
            text_muted: ColorRgba::from_rgb(0x616161),
            line_number: ColorRgba::from_rgb(0x6E7681),
            line_number_active: ColorRgba::from_rgb(0x171184),
            line_number_fg: ColorRgba::from_rgb(0x6E7681),
            line_number_active_fg: ColorRgba::from_rgb(0x171184),
            active_line_bg: ColorRgba::from_rgba_u32(0x0000_000D),

            // Accents
            accent: ColorRgba::from_rgb(0x0369A1),
            accent_primary_button: ColorRgba::from_rgb(0x005FB8),
            accent_primary_button_hover: ColorRgba::from_rgb(0x0258A8),
            button_bg: ColorRgba::from_rgb(0x005FB8),
            button_hover_bg: ColorRgba::from_rgb(0x0258A8),
            button_sec_bg: ColorRgba::from_rgb(0xE5E5E5),
            button_danger_bg: ColorRgba::from_rgb(0xD13438),
            accent_cloud_button: ColorRgba::from_rgb(0x0369A1),
            accent_cloud_button_hover: ColorRgba::from_rgb(0x075985),
            accent_deck: ColorRgba::from_rgb(0x1D4ED8),
            accent_rework: ColorRgba::from_rgb(0x5B21B6),
            selection_bg: ColorRgba::from_rgb(0xADD6FF),
            hover_bg: ColorRgba::from_rgb(0xE8E8E8),

            // Titlebar Mode Switch & Pill Accents
            mode_track_bg: ColorRgba::from_rgba(15, 23, 42, 14),
            mode_track_border: ColorRgba::from_rgba(15, 23, 42, 26),
            mode_active_bg: ColorRgba::from_rgb(0xFFFFFF),
            mode_active_border: ColorRgba::from_rgb(0xD4D4D4),
            mode_ade_active_bg: ColorRgba::from_rgba(0, 95, 184, 31), // 12% #005FB8
            mode_ade_active_border: ColorRgba::from_rgb(0x005FB8),
            mode_ade_active_fg: ColorRgba::from_rgb(0x005FB8),
            theme_pill_fg: ColorRgba::from_rgb(0x4338CA),
            theme_pill_bg: ColorRgba::from_rgba(79, 70, 229, 20),
            theme_pill_border: ColorRgba::from_rgba(79, 70, 229, 71),
            theme_pill_hover_fg: ColorRgba::from_rgb(0x3730A3),
            theme_pill_hover_bg: ColorRgba::from_rgba(79, 70, 229, 38),
            theme_pill_hover_border: ColorRgba::from_rgba(79, 70, 229, 122),
            cloud_pill_fg: ColorRgba::from_rgb(0x0369A1),
            cloud_pill_bg: ColorRgba::from_rgba(3, 105, 161, 36),
            cloud_pill_border: ColorRgba::from_rgba(3, 105, 161, 89),
            cloud_pill_hover_fg: ColorRgba::from_rgb(0x0369A1),
            cloud_pill_hover_bg: ColorRgba::from_rgba(2, 132, 199, 41),
            cloud_pill_hover_border: ColorRgba::from_rgba(2, 132, 199, 128),

            // Semantic & Live Agent Status
            success: ColorRgba::from_rgb(0x047857),
            warn: ColorRgba::from_rgb(0x92400E),
            warning: ColorRgba::from_rgb(0x92400E),
            danger: ColorRgba::from_rgb(0xB91C1C),
            info: ColorRgba::from_rgb(0x1D4ED8),
            status_running: ColorRgba::from_rgb(0x005FB8),
            status_waiting: ColorRgba::from_rgb(0xBF8803),
            status_idle: ColorRgba::from_rgb(0x388A34),
            status_error: ColorRgba::from_rgb(0xE51400),

            // Diff
            diff: DiffPalette {
                added_bg: ColorRgba::from_rgba(46, 160, 67, 36),
                added_fg: ColorRgba::from_rgb(0x047857),
                added_gutter: ColorRgba::from_rgb(0x2EA043),
                deleted_bg: ColorRgba::from_rgba(248, 81, 73, 36),
                deleted_fg: ColorRgba::from_rgb(0xB91C1C),
                deleted_gutter: ColorRgba::from_rgb(0xF85149),
                modified_gutter: ColorRgba::from_rgb(0x005FB8),
                hunk_header_bg: ColorRgba::from_rgba(3, 105, 161, 24),
                hunk_header_fg: ColorRgba::from_rgb(0x0369A1),
                inline_added_bg: ColorRgba::from_rgba(46, 160, 67, 72),
                inline_deleted_bg: ColorRgba::from_rgba(248, 81, 73, 72),
            },

            // Syntax (VS Code Light Modern / Light+)
            syntax: SyntaxPalette {
                keyword: ColorRgba::from_rgb(0xAF00DB),
                keyword_storage: ColorRgba::from_rgb(0x0000FF),
                string: ColorRgba::from_rgb(0xA31515),
                type_name: ColorRgba::from_rgb(0x267F99),
                function: ColorRgba::from_rgb(0x795E26),
                comment: ColorRgba::from_rgb(0x008000),
                number: ColorRgba::from_rgb(0x098658),
                operator: ColorRgba::from_rgb(0x000000),
                property: ColorRgba::from_rgb(0x001080),
                constant: ColorRgba::from_rgb(0x0070C1),
                variable: ColorRgba::from_rgb(0x001080),
                punctuation: ColorRgba::from_rgb(0x000000),
                tag: ColorRgba::from_rgb(0x800000),
                attribute: ColorRgba::from_rgb(0xE50000),
                escape: ColorRgba::from_rgb(0xEE0000),
                invalid: ColorRgba::from_rgb(0xCD3131),
            },

            // Terminal 16-color ANSI (`terminalColorRegistry.ts` Light Modern verbatim)
            terminal: TerminalAnsiPalette {
                background: ColorRgba::from_rgb(0xF8F8F8),
                foreground: ColorRgba::from_rgb(0x3B3B3B),
                cursor: ColorRgba::from_rgb(0x3B3B3B),
                selection: ColorRgba::from_rgba(0, 95, 184, 56),
                black: ColorRgba::from_rgb(0x000000),
                red: ColorRgba::from_rgb(0xCD3131),
                green: ColorRgba::from_rgb(0x107C10),
                yellow: ColorRgba::from_rgb(0x949800),
                blue: ColorRgba::from_rgb(0x0451A5),
                magenta: ColorRgba::from_rgb(0xBC05BC),
                cyan: ColorRgba::from_rgb(0x0598BC),
                white: ColorRgba::from_rgb(0x555555),
                bright_black: ColorRgba::from_rgb(0x666666),
                bright_red: ColorRgba::from_rgb(0xF14C4C),
                bright_green: ColorRgba::from_rgb(0x14CE14),
                bright_yellow: ColorRgba::from_rgb(0xB5BA00),
                bright_blue: ColorRgba::from_rgb(0x3B8EEA),
                bright_magenta: ColorRgba::from_rgb(0xD670D6),
                bright_cyan: ColorRgba::from_rgb(0x29B8DB),
                bright_white: ColorRgba::from_rgb(0xA5A5A5),
            },
        }
    }
}
