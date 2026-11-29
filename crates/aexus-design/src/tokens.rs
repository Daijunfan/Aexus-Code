//! Pure-Rust color primitives and complete Dark / Light design tokens.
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
/// Exact hex values extracted from legacy `aexusTokens.css`, `adeSidebarDeck.css`,
/// `adeCloudHosts*.css`, `titlebarpart.css`, and `aexusThemeToggle.ts`.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThemeTokens {
    pub appearance: ThemeAppearance,

    // --- Workbench Regions ---
    pub window_bg: ColorRgba,
    pub titlebar_bg: ColorRgba,
    pub left_sidebar_bg: ColorRgba,
    pub editor_bg: ColorRgba,
    pub studio_canvas_bg: ColorRgba,
    pub bottom_panel_bg: ColorRgba,
    pub right_panel_bg: ColorRgba,
    pub status_strip_bg: ColorRgba,

    // --- VS Code Modern Chrome & Lists ---
    pub activity_bar_bg: ColorRgba,
    pub activity_bar_fg: ColorRgba,
    pub activity_bar_inactive_fg: ColorRgba,
    pub activity_bar_active_border: ColorRgba,
    pub tab_inactive_bg: ColorRgba,
    pub tab_active_top_border: ColorRgba,
    pub list_hover_bg: ColorRgba,
    pub list_active_selection_bg: ColorRgba,
    pub list_active_selection_fg: ColorRgba,
    pub list_inactive_selection_bg: ColorRgba,
    pub status_bar_bg: ColorRgba,
    pub status_bar_fg: ColorRgba,
    pub status_bar_remote_bg: ColorRgba,
    pub command_center_bg: ColorRgba,
    pub command_center_hover_bg: ColorRgba,
    pub command_center_border: ColorRgba,

    // --- Elevation Surfaces ---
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
    pub border_hairline: ColorRgba,
    pub border_active: ColorRgba,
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
    pub accent_cloud_button: ColorRgba,
    pub accent_cloud_button_hover: ColorRgba,
    pub accent_deck: ColorRgba,
    pub accent_rework: ColorRgba,
    pub selection_bg: ColorRgba,
    pub hover_bg: ColorRgba,

    // --- Titlebar Pill Accents ---
    pub theme_pill_fg: ColorRgba,
    pub theme_pill_bg: ColorRgba,
    pub theme_pill_border: ColorRgba,
    pub cloud_pill_fg: ColorRgba,
    pub cloud_pill_bg: ColorRgba,
    pub cloud_pill_border: ColorRgba,

    // --- Semantic Status ---
    pub success: ColorRgba,
    pub warn: ColorRgba,
    pub danger: ColorRgba,
    pub info: ColorRgba,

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

    /// Default Dark Modern palette.
    pub const fn dark() -> Self {
        Self {
            appearance: ThemeAppearance::Dark,

            // Regions (VS Code Dark Modern)
            window_bg: ColorRgba::from_rgb(0x181818),
            titlebar_bg: ColorRgba::from_rgb(0x181818),
            left_sidebar_bg: ColorRgba::from_rgb(0x181818),
            editor_bg: ColorRgba::from_rgb(0x1F1F1F),
            studio_canvas_bg: ColorRgba::from_rgb(0x1F1F1F),
            bottom_panel_bg: ColorRgba::from_rgb(0x181818),
            right_panel_bg: ColorRgba::from_rgb(0x181818),
            status_strip_bg: ColorRgba::from_rgb(0x181818),

            // VS Code Modern Chrome & Lists
            activity_bar_bg: ColorRgba::from_rgb(0x181818),
            activity_bar_fg: ColorRgba::from_rgb(0xD7D7D7),
            activity_bar_inactive_fg: ColorRgba::from_rgb(0x868686),
            activity_bar_active_border: ColorRgba::from_rgb(0x0078D4),
            tab_inactive_bg: ColorRgba::from_rgb(0x181818),
            tab_active_top_border: ColorRgba::from_rgb(0x0078D4),
            list_hover_bg: ColorRgba::from_rgb(0x2A2D2E),
            list_active_selection_bg: ColorRgba::from_rgb(0x04395E),
            list_active_selection_fg: ColorRgba::from_rgb(0xFFFFFF),
            list_inactive_selection_bg: ColorRgba::from_rgb(0x37373D),
            status_bar_bg: ColorRgba::from_rgb(0x181818),
            status_bar_fg: ColorRgba::from_rgb(0xCCCCCC),
            status_bar_remote_bg: ColorRgba::from_rgb(0x0078D4),
            command_center_bg: ColorRgba::from_rgba_u32(0xFFFF_FF0D),
            command_center_hover_bg: ColorRgba::from_rgba_u32(0xFFFF_FF14),
            command_center_border: ColorRgba::from_rgba_u32(0xCCCC_CC33),

            // Elevation surfaces
            surface_sunken: ColorRgba::from_rgb(0x1B1B1B),
            surface_0: ColorRgba::from_rgb(0x1F1F1F),
            surface_1: ColorRgba::from_rgb(0x242424),
            surface_2: ColorRgba::from_rgb(0x282828),
            surface_3: ColorRgba::from_rgb(0x202020),
            surface_4: ColorRgba::from_rgb(0x222222),
            glass_bg: ColorRgba::from_rgba(32, 32, 32, 204), // rgba(32, 32, 32, 0.80)

            // Recessed inputs
            input_bg: ColorRgba::from_rgb(0x313131),
            input_border: ColorRgba::from_rgb(0x3C3C3C),
            input_placeholder: ColorRgba::from_rgb(0x989898),

            // Borders
            border_subtle: ColorRgba::from_rgb(0x2B2B2B),
            border_hairline: ColorRgba::from_rgba(204, 204, 204, 26), // 10%
            border_active: ColorRgba::from_rgba(204, 204, 204, 41),   // 16%
            border_focus: ColorRgba::from_rgb(0x0078D4),
            highlight_top: ColorRgba::from_rgba(255, 255, 255, 15), // 6%

            // Typography / ink
            text_primary: ColorRgba::from_rgb(0xCCCCCC),
            text_strong: ColorRgba::from_rgb(0xFFFFFF),
            text_secondary: ColorRgba::from_rgb(0xCCCCCC),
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
            accent_cloud_button: ColorRgba::from_rgb(0x0369A1),
            accent_cloud_button_hover: ColorRgba::from_rgb(0x075985),
            accent_deck: ColorRgba::from_rgb(0x60A5FA),
            accent_rework: ColorRgba::from_rgb(0xC084FC),
            selection_bg: ColorRgba::from_rgb(0x264F78),
            hover_bg: ColorRgba::from_rgb(0x2A2D2E),

            // Titlebar pills
            theme_pill_fg: ColorRgba::from_rgb(0xFCD34D),
            theme_pill_bg: ColorRgba::from_rgba(251, 191, 36, 26),     // 10%
            theme_pill_border: ColorRgba::from_rgba(251, 191, 36, 77), // 30%
            cloud_pill_fg: ColorRgba::from_rgb(0x7DD3FC),
            cloud_pill_bg: ColorRgba::from_rgba(56, 189, 248, 26),     // 10%
            cloud_pill_border: ColorRgba::from_rgba(56, 189, 248, 77), // 30%

            // Semantic
            success: ColorRgba::from_rgb(0x3FB950),
            warn: ColorRgba::from_rgb(0xD29922),
            danger: ColorRgba::from_rgb(0xF85149),
            info: ColorRgba::from_rgb(0x60A5FA),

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

            // Syntax (VS Code Dark+)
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

            // Terminal 16-color ANSI (Dark Modern)
            terminal: TerminalAnsiPalette {
                background: ColorRgba::from_rgb(0x181818),
                foreground: ColorRgba::from_rgb(0xCCCCCC),
                cursor: ColorRgba::from_rgb(0x38BDF8),
                selection: ColorRgba::from_rgba(56, 189, 248, 72),
                black: ColorRgba::from_rgb(0x1E1E1E),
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
                bright_white: ColorRgba::from_rgb(0xFFFFFF),
            },
        }
    }

    /// Default Light Modern palette.
    pub const fn light() -> Self {
        Self {
            appearance: ThemeAppearance::Light,

            // Regions (VS Code Light Modern)
            window_bg: ColorRgba::from_rgb(0xF8F8F8),
            titlebar_bg: ColorRgba::from_rgb(0xF8F8F8),
            left_sidebar_bg: ColorRgba::from_rgb(0xF8F8F8),
            editor_bg: ColorRgba::from_rgb(0xFFFFFF),
            studio_canvas_bg: ColorRgba::from_rgb(0xFFFFFF),
            bottom_panel_bg: ColorRgba::from_rgb(0xF8F8F8),
            right_panel_bg: ColorRgba::from_rgb(0xF8F8F8),
            status_strip_bg: ColorRgba::from_rgb(0xF8F8F8),

            // VS Code Modern Chrome & Lists
            activity_bar_bg: ColorRgba::from_rgb(0xF8F8F8),
            activity_bar_fg: ColorRgba::from_rgb(0x1F1F1F),
            activity_bar_inactive_fg: ColorRgba::from_rgb(0x616161),
            activity_bar_active_border: ColorRgba::from_rgb(0x005FB8),
            tab_inactive_bg: ColorRgba::from_rgb(0xF8F8F8),
            tab_active_top_border: ColorRgba::from_rgb(0x005FB8),
            list_hover_bg: ColorRgba::from_rgb(0xF2F2F2),
            list_active_selection_bg: ColorRgba::from_rgb(0xE8E8E8),
            list_active_selection_fg: ColorRgba::from_rgb(0x000000),
            list_inactive_selection_bg: ColorRgba::from_rgb(0xE4E6F1),
            status_bar_bg: ColorRgba::from_rgb(0xF8F8F8),
            status_bar_fg: ColorRgba::from_rgb(0x3B3B3B),
            status_bar_remote_bg: ColorRgba::from_rgb(0x005FB8),
            command_center_bg: ColorRgba::from_rgba_u32(0x0000_000D),
            command_center_hover_bg: ColorRgba::from_rgba_u32(0x0000_0014),
            command_center_border: ColorRgba::from_rgba_u32(0x1E1E_1E33),

            // Elevation surfaces
            surface_sunken: ColorRgba::from_rgb(0xF3F3F3),
            surface_0: ColorRgba::from_rgb(0xFFFFFF),
            surface_1: ColorRgba::from_rgb(0xF3F3F3),
            surface_2: ColorRgba::from_rgb(0xF8F8F8),
            surface_3: ColorRgba::from_rgb(0xFFFFFF),
            surface_4: ColorRgba::from_rgb(0xFFFFFF),
            glass_bg: ColorRgba::from_rgba(248, 248, 248, 219),

            // Recessed inputs
            input_bg: ColorRgba::from_rgb(0xFFFFFF),
            input_border: ColorRgba::from_rgb(0xCECECE),
            input_placeholder: ColorRgba::from_rgb(0x767676),

            // Borders
            border_subtle: ColorRgba::from_rgb(0xE5E5E5),
            border_hairline: ColorRgba::from_rgba(30, 30, 30, 26), // 10%
            border_active: ColorRgba::from_rgba(30, 30, 30, 41),   // 16%
            border_focus: ColorRgba::from_rgb(0x005FB8),
            highlight_top: ColorRgba::from_rgba(255, 255, 255, 217), // 85%

            // Typography / ink
            text_primary: ColorRgba::from_rgb(0x3B3B3B),
            text_strong: ColorRgba::from_rgb(0x1E1E1E),
            text_secondary: ColorRgba::from_rgb(0x3B3B3B),
            text_muted: ColorRgba::from_rgb(0x616161),
            line_number: ColorRgba::from_rgb(0x6E7681),
            line_number_active: ColorRgba::from_rgb(0x171184),
            line_number_fg: ColorRgba::from_rgb(0x6E7681),
            line_number_active_fg: ColorRgba::from_rgb(0x171184),
            active_line_bg: ColorRgba::from_rgba_u32(0x0000_0006),

            // Accents
            accent: ColorRgba::from_rgb(0x0369A1),
            accent_primary_button: ColorRgba::from_rgb(0x005FB8),
            accent_primary_button_hover: ColorRgba::from_rgb(0x0258A8),
            accent_cloud_button: ColorRgba::from_rgb(0x0369A1),
            accent_cloud_button_hover: ColorRgba::from_rgb(0x075985),
            accent_deck: ColorRgba::from_rgb(0x1D4ED8),
            accent_rework: ColorRgba::from_rgb(0x5B21B6),
            selection_bg: ColorRgba::from_rgb(0xADD6FF),
            hover_bg: ColorRgba::from_rgb(0xF2F2F2),

            // Titlebar pills
            theme_pill_fg: ColorRgba::from_rgb(0x4338CA),
            theme_pill_bg: ColorRgba::from_rgba(79, 70, 229, 20),     // 8%
            theme_pill_border: ColorRgba::from_rgba(79, 70, 229, 71), // 28%
            cloud_pill_fg: ColorRgba::from_rgb(0x0284C7),
            cloud_pill_bg: ColorRgba::from_rgba(2, 132, 199, 20),     // 8%
            cloud_pill_border: ColorRgba::from_rgba(2, 132, 199, 71), // 28%

            // Semantic
            success: ColorRgba::from_rgb(0x047857),
            warn: ColorRgba::from_rgb(0x92400E),
            danger: ColorRgba::from_rgb(0xB91C1C),
            info: ColorRgba::from_rgb(0x1D4ED8),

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

            // Syntax (VS Code Light+)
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

            // Terminal 16-color ANSI (Light Modern)
            terminal: TerminalAnsiPalette {
                background: ColorRgba::from_rgb(0xF8F8F8),
                foreground: ColorRgba::from_rgb(0x3B3B3B),
                cursor: ColorRgba::from_rgb(0x005FB8),
                selection: ColorRgba::from_rgba(0, 95, 184, 56),
                black: ColorRgba::from_rgb(0x000000),
                red: ColorRgba::from_rgb(0xCD3131),
                green: ColorRgba::from_rgb(0x00BC00),
                yellow: ColorRgba::from_rgb(0x949800),
                blue: ColorRgba::from_rgb(0x0451A5),
                magenta: ColorRgba::from_rgb(0xBC05BC),
                cyan: ColorRgba::from_rgb(0x0598BC),
                white: ColorRgba::from_rgb(0x555555),
                bright_black: ColorRgba::from_rgb(0x666666),
                bright_red: ColorRgba::from_rgb(0xCD3131),
                bright_green: ColorRgba::from_rgb(0x14CE14),
                bright_yellow: ColorRgba::from_rgb(0xB5BA00),
                bright_blue: ColorRgba::from_rgb(0x0451A5),
                bright_magenta: ColorRgba::from_rgb(0xBC05BC),
                bright_cyan: ColorRgba::from_rgb(0x0598BC),
                bright_white: ColorRgba::from_rgb(0xA5A5A5),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vscode_dark_and_light_modern_palettes_match_blueprint() {
        let dark = ThemeTokens::dark();
        assert_eq!(dark.window_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.editor_bg, ColorRgba::from_rgb(0x1F1F1F));
        assert_eq!(dark.border_subtle, ColorRgba::from_rgb(0x2B2B2B));
        assert_eq!(dark.border_focus, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(dark.activity_bar_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.activity_bar_fg, ColorRgba::from_rgb(0xD7D7D7));
        assert_eq!(dark.activity_bar_inactive_fg, ColorRgba::from_rgb(0x868686));
        assert_eq!(dark.activity_bar_active_border, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(dark.tab_inactive_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.tab_active_top_border, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(dark.list_hover_bg, ColorRgba::from_rgb(0x2A2D2E));
        assert_eq!(dark.list_active_selection_bg, ColorRgba::from_rgb(0x04395E));
        assert_eq!(dark.list_active_selection_fg, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(dark.list_inactive_selection_bg, ColorRgba::from_rgb(0x37373D));
        assert_eq!(dark.status_bar_bg, ColorRgba::from_rgb(0x181818));
        assert_eq!(dark.status_bar_fg, ColorRgba::from_rgb(0xCCCCCC));
        assert_eq!(dark.status_bar_remote_bg, ColorRgba::from_rgb(0x0078D4));
        assert_eq!(dark.text_primary, ColorRgba::from_rgb(0xCCCCCC));
        assert_eq!(dark.text_muted, ColorRgba::from_rgb(0x9D9D9D));
        assert_eq!(dark.line_number_fg, ColorRgba::from_rgb(0x6E7681));
        assert_eq!(dark.line_number_active_fg, ColorRgba::from_rgb(0xCCCCCC));
        assert_eq!(dark.syntax.keyword_storage, ColorRgba::from_rgb(0x569CD6));
        assert_eq!(dark.syntax.keyword, ColorRgba::from_rgb(0xC586C0));
        assert_eq!(dark.syntax.string, ColorRgba::from_rgb(0xCE9178));

        let light = ThemeTokens::light();
        assert_eq!(light.window_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.editor_bg, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(light.border_subtle, ColorRgba::from_rgb(0xE5E5E5));
        assert_eq!(light.border_focus, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.activity_bar_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.activity_bar_fg, ColorRgba::from_rgb(0x1F1F1F));
        assert_eq!(light.activity_bar_inactive_fg, ColorRgba::from_rgb(0x616161));
        assert_eq!(light.activity_bar_active_border, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.tab_inactive_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.tab_active_top_border, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.list_hover_bg, ColorRgba::from_rgb(0xF2F2F2));
        assert_eq!(light.list_active_selection_bg, ColorRgba::from_rgb(0xE8E8E8));
        assert_eq!(light.list_active_selection_fg, ColorRgba::from_rgb(0x000000));
        assert_eq!(light.list_inactive_selection_bg, ColorRgba::from_rgb(0xE4E6F1));
        assert_eq!(light.status_bar_bg, ColorRgba::from_rgb(0xF8F8F8));
        assert_eq!(light.status_bar_fg, ColorRgba::from_rgb(0x3B3B3B));
        assert_eq!(light.status_bar_remote_bg, ColorRgba::from_rgb(0x005FB8));
        assert_eq!(light.text_primary, ColorRgba::from_rgb(0x3B3B3B));
        assert_eq!(light.text_muted, ColorRgba::from_rgb(0x616161));
        assert_eq!(light.line_number_fg, ColorRgba::from_rgb(0x6E7681));
        assert_eq!(light.line_number_active_fg, ColorRgba::from_rgb(0x171184));
        assert_eq!(light.syntax.keyword_storage, ColorRgba::from_rgb(0x0000FF));
        assert_eq!(light.syntax.keyword, ColorRgba::from_rgb(0xAF00DB));
        assert_eq!(light.syntax.string, ColorRgba::from_rgb(0xA31515));
    }
}
