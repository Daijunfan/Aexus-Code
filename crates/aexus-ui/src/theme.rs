//! GPUI color & font adapters for `aexus-design` pure-Rust tokens.

use aexus_design::{ColorRgba, FontFamilies};
use gpui::{Font, Hsla, Rgba, font, rgba};

/// Converts an `aexus_design::ColorRgba` (`0xRRGGBBAA`) into a `gpui::Rgba`.
#[inline]
pub fn rgba_color(c: ColorRgba) -> Rgba {
    rgba(c.to_rgba_u32())
}

/// Converts an `aexus_design::ColorRgba` (`0xRRGGBBAA`) into a `gpui::Hsla`.
#[inline]
pub fn hsla_color(c: ColorRgba) -> Hsla {
    rgba_color(c).into()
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
