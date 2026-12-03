//! Global workbench shortcut matcher for `AexusWKWebView::performKeyEquivalent:`.
//!
//! Reserved workbench chords are forwarded back to `GPUIView` so navigation,
//! panel toggles, zoom, and tab switching work identically even while focus is
//! inside an embedded extension `WKWebView`. Standard editing chords
//! (`⌘C`/`⌘V`/`⌘X`/`⌘A`/`⌘Z`/`⌘F`, IME, arrows, `Enter`) stay native in WebKit.

/// Normalized keyboard chord inspected during `performKeyEquivalent:`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyChord {
    pub key: String,
    pub cmd: bool,
    pub shift: bool,
    pub alt: bool,
    pub ctrl: bool,
}

/// Returns `true` if the given key chord is a reserved global workbench shortcut
/// that must be forwarded to `GPUIView` instead of consumed by `WKWebView`.
pub fn is_reserved_workbench_shortcut(
    key: &str,
    cmd: bool,
    shift: bool,
    alt: bool,
    ctrl: bool,
) -> bool {
    let k = key.to_ascii_lowercase();
    let k = k.as_str();

    // Ctrl-only terminal chords: ⌃` (toggle/focus terminal), ⌃~ / ⌃⇧` (new terminal)
    if ctrl && !cmd && !alt {
        return matches!(k, "`" | "~");
    }

    // All other reserved macOS workbench shortcuts require Command (⌘) without Ctrl.
    if !cmd || ctrl {
        return false;
    }

    // Pure ⌘+<key> (no Shift, no Alt)
    if !shift && !alt {
        return matches!(
            k,
            "q" | "w"
                | "p"
                | "b"
                | "j"
                | "+"
                | "="
                | "-"
                | "_"
                | "0"
                | "1"
                | "2"
                | "3"
                | "4"
                | "5"
                | "6"
                | "7"
                | "8"
                | "9"
                | "{"
                | "}"
        );
    }

    // ⇧⌘+<key> (Shift + Cmd, no Alt)
    if shift && !alt {
        return matches!(
            k,
            "p" | "t" | "n" | "m" | "u" | "[" | "]" | "{" | "}" | "=" | "+" | "-" | "_"
        );
    }

    // ⌥⌘+<key> (Alt + Cmd, no Shift)
    if alt && !shift {
        return matches!(
            k,
            "b" | "a" | "j" | "t" | "h" | "e" | "n" | "arrowleft" | "arrowright" | "left" | "right"
        );
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserved_workbench_shortcuts_are_forwarded() {
        // Core navigation, tabs, panels, zoom
        for (key, cmd, shift, alt, ctrl) in [
            ("p", true, false, false, false),          // ⌘P
            ("P", true, true, false, false),           // ⇧⌘P
            ("w", true, false, false, false),          // ⌘W
            ("t", true, true, false, false),           // ⇧⌘T
            ("b", true, false, false, false),          // ⌘B
            ("j", true, false, false, false),          // ⌘J
            ("b", true, false, true, false),           // ⌥⌘B
            ("a", true, false, true, false),           // ⌥⌘A
            ("+", true, false, false, false),          // ⌘+
            ("=", true, false, false, false),          // ⌘=
            ("=", true, true, false, false),           // ⇧⌘=
            ("-", true, false, false, false),          // ⌘-
            ("0", true, false, false, false),          // ⌘0
            ("1", true, false, false, false),          // ⌘1
            ("9", true, false, false, false),          // ⌘9
            ("{", true, false, false, false),          // ⌘{
            ("}", true, false, false, false),          // ⌘}
            ("[", true, true, false, false),           // ⇧⌘[
            ("]", true, true, false, false),           // ⇧⌘]
            ("`", false, false, false, true),          // ⌃`
            ("~", false, true, false, true),           // ⌃~
            ("arrowleft", true, false, true, false),   // ⌥⌘←
            ("arrowright", true, false, true, false),  // ⌥⌘→
            ("q", true, false, false, false),          // ⌘Q
        ] {
            assert!(
                is_reserved_workbench_shortcut(key, cmd, shift, alt, ctrl),
                "expected ({key}, cmd={cmd}, shift={shift}, alt={alt}, ctrl={ctrl}) to be reserved"
            );
        }
    }

    #[test]
    fn native_webview_editing_shortcuts_stay_local() {
        for (key, cmd, shift, alt, ctrl) in [
            ("c", true, false, false, false),      // ⌘C
            ("v", true, false, false, false),      // ⌘V
            ("x", true, false, false, false),      // ⌘X
            ("a", true, false, false, false),      // ⌘A
            ("z", true, false, false, false),      // ⌘Z
            ("z", true, true, false, false),       // ⇧⌘Z
            ("f", true, false, false, false),      // ⌘F
            ("enter", true, false, false, false),  // ⌘Enter
            ("enter", false, true, false, false),  // ⇧Enter
            ("a", false, false, false, false),     // plain typing
            ("arrowup", false, false, false, false),
            ("escape", false, false, false, false),
            ("tab", false, false, false, false),
        ] {
            assert!(
                !is_reserved_workbench_shortcut(key, cmd, shift, alt, ctrl),
                "expected ({key}, cmd={cmd}, shift={shift}, alt={alt}, ctrl={ctrl}) to pass through"
            );
        }
    }
}
