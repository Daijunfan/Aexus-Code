//! Shared UI utility helpers used across `aexus-ui` views:
//! file-type icons, relative timestamps, UTF-8 boundary clamping, word classification,
//! and zero-allocation ASCII case-insensitive substring matching.

use aexus_design::ColorRgba;

use crate::assets::icon;

/// Returns authentic VS Code `vs-seti` file-type icon path and color for a filename or path.
pub fn file_icon_spec(name: &str, is_dark: bool) -> (&'static str, ColorRgba) {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let lower = base.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        ".gitignore" | ".gitattributes" | ".gitmodules" | ".dockerignore"
    ) {
        return (icon::FILE_GIT, ColorRgba::from_rgb(0xF14E32));
    }
    if lower == "dockerfile" || lower.starts_with("dockerfile.") {
        return (icon::FILE_DOCKER, ColorRgba::from_rgb(0x519ABA));
    }
    if lower == "makefile" || lower == "justfile" || lower == "cmakelists.txt" {
        return (icon::FILE_CONFIG, ColorRgba::from_rgb(0xE37933));
    }
    if lower == "cargo.toml" {
        return (icon::FILE_CONFIG, ColorRgba::from_rgb(0x6D8086));
    }
    if lower == "cargo.lock" || lower.ends_with(".lock") {
        return (icon::FILE_LOCK, ColorRgba::from_rgb(0x8DC149));
    }
    if lower.starts_with(".env") {
        return (icon::FILE_CONFIG, ColorRgba::from_rgb(0xCBCB41));
    }
    if lower.ends_with(".rs") {
        return (icon::FILE_RUST, ColorRgba::from_rgb(0xDEA584));
    }
    if lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".mts") {
        return (icon::FILE_TS, ColorRgba::from_rgb(0x519ABA));
    }
    if lower.ends_with(".js") || lower.ends_with(".jsx") || lower.ends_with(".mjs") {
        return (icon::FILE_JS, ColorRgba::from_rgb(0xCBCB41));
    }
    if lower.ends_with(".swift") {
        return (icon::FILE_SWIFT, ColorRgba::from_rgb(0xE37933));
    }
    if lower.ends_with(".py") || lower.ends_with(".pyi") {
        return (icon::FILE_PYTHON, ColorRgba::from_rgb(0x519ABA));
    }
    if lower.ends_with(".json") || lower.ends_with(".jsonc") || lower.ends_with(".jsonl") {
        return (icon::FILE_JSON, ColorRgba::from_rgb(0xCBCB41));
    }
    if lower.ends_with(".yaml") || lower.ends_with(".yml") {
        return (icon::FILE_YAML, ColorRgba::from_rgb(0xA074C4));
    }
    if lower.ends_with(".toml") || lower.ends_with(".ini") || lower.ends_with(".conf") {
        return (icon::FILE_CONFIG, ColorRgba::from_rgb(0x6D8086));
    }
    if lower.ends_with(".md") || lower.ends_with(".mdx") {
        return (icon::FILE_MARKDOWN, ColorRgba::from_rgb(0x519ABA));
    }
    if lower.ends_with(".png")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || lower.ends_with(".gif")
        || lower.ends_with(".webp")
        || lower.ends_with(".bmp")
        || lower.ends_with(".ico")
    {
        return (icon::FILE_IMAGE, ColorRgba::from_rgb(0xA074C4));
    }
    if lower.ends_with(".svg") {
        return (icon::FILE_SVG, ColorRgba::from_rgb(0xA074C4));
    }
    if lower.ends_with(".sh")
        || lower.ends_with(".bash")
        || lower.ends_with(".zsh")
        || lower.ends_with(".fish")
    {
        return (icon::FILE_SHELL, ColorRgba::from_rgb(0x8DC149));
    }
    if lower.ends_with(".css") || lower.ends_with(".scss") || lower.ends_with(".less") {
        return (icon::FILE_CSS, ColorRgba::from_rgb(0x519ABA));
    }
    if lower.ends_with(".html") || lower.ends_with(".htm") {
        return (icon::FILE_HTML, ColorRgba::from_rgb(0x519ABA));
    }
    if lower.ends_with(".go") {
        return (icon::FILE_GO, ColorRgba::from_rgb(0x519ABA));
    }
    if lower.ends_with(".c")
        || lower.ends_with(".cpp")
        || lower.ends_with(".cc")
        || lower.ends_with(".h")
        || lower.ends_with(".hpp")
    {
        return (icon::FILE_C, ColorRgba::from_rgb(0x519ABA));
    }
    if lower.ends_with(".java") || lower.ends_with(".kt") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0xCC3E44));
    }
    if lower.ends_with(".sql") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0xF55385));
    }
    let muted = if is_dark {
        ColorRgba::from_rgb(0xD4D7D6)
    } else {
        ColorRgba::from_rgb(0x616161)
    };
    (icon::FILE_DEFAULT, muted)
}

/// Formats a compact relative timestamp (`just now`, `5m ago`, `2h ago`, `3d ago`, `1w ago`)
/// relative to `now_ms`.
#[inline]
pub fn format_relative_time_from(now_ms: i64, updated_at_ms: i64) -> String {
    let secs = ((now_ms - updated_at_ms).max(0)) / 1000;
    if secs < 60 {
        "just now".to_owned()
    } else if secs < 3600 {
        format!("{}m ago", secs / 60)
    } else if secs < 86_400 {
        format!("{}h ago", secs / 3600)
    } else if secs < 7 * 86_400 {
        format!("{}d ago", secs / 86_400)
    } else {
        format!("{}w ago", secs / (7 * 86_400))
    }
}

/// Formats a compact relative timestamp against `chrono::Utc::now()`.
#[inline]
pub fn format_relative_time(updated_at_ms: i64) -> String {
    format_relative_time_from(chrono::Utc::now().timestamp_millis(), updated_at_ms)
}

/// Formats an ultra-compact relative duration (`now`, `2m`, `1h`, `3d`, `1w`) for dense
/// VS Code / ADE tree rows and Active Sessions headers.
#[inline]
pub fn format_relative_time_short_from(now_ms: i64, updated_at_ms: i64) -> String {
    let secs = ((now_ms - updated_at_ms).max(0)) / 1000;
    if secs < 60 {
        "now".to_owned()
    } else if secs < 3600 {
        format!("{}m", secs / 60)
    } else if secs < 86_400 {
        format!("{}h", secs / 3600)
    } else if secs < 7 * 86_400 {
        format!("{}d", secs / 86_400)
    } else {
        format!("{}w", secs / (7 * 86_400))
    }
}

/// Formats an ultra-compact relative duration against `chrono::Utc::now()`.
#[inline]
pub fn format_relative_time_short(updated_at_ms: i64) -> String {
    format_relative_time_short_from(chrono::Utc::now().timestamp_millis(), updated_at_ms)
}

/// Clamps `idx` downward to a valid UTF-8 character boundary within `s`.
#[inline]
pub fn clamp_char_boundary(s: &str, idx: usize) -> usize {
    let mut clamped = idx.min(s.len());
    while clamped > 0 && !s.is_char_boundary(clamped) {
        clamped -= 1;
    }
    clamped
}

/// Returns `true` if `ch` is a word character for cursor/selection navigation.
#[inline]
pub fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '-'
}

/// Zero-allocation ASCII case-insensitive substring check (`haystack` contains `needle`).
#[inline]
pub fn contains_ascii_ci(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.len() > h.len() {
        return false;
    }
    h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n))
}
