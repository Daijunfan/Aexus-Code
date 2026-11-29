//! Embedded monochrome VS Code Codicon, full-color OS brand, and 8-Engine brand SVG asset source
//! for GPUI 0.2.2.
//!
//! All SVGs are compiled directly into the binary as `&'static [u8]` (zero runtime disk I/O):
//! - Monochrome Codicons declare explicit `xmlns`, `width="16"`, `height="16"`, `viewBox="0 0 16 16"`,
//!   and opaque `black` fill/stroke so GPUI's `resvg`/`usvg` alpha-mask rasterizer tints them cleanly
//!   via [`codicon`].
//! - Full-color OS & 8-Engine brand SVGs declare explicit `width="32" height="32"` so GPUI's
//!   `ImageAssetLoader` (`ScaleFactor(2.0)` -> 64x64 RGBA) renders sharp Retina multi-color logos
//!   and gradients via [`color_svg_icon`].

use std::borrow::Cow;

use aexus_contract::EngineKind;
use aexus_design::OsIconKind;
use gpui::prelude::*;
use gpui::{AssetSource, Hsla, ImageSource, Resource, Result, SharedString, Svg, img, px, svg};

/// String asset path constants for every embedded monochrome Codicon, full-color OS, and Engine SVG.
pub mod icon {
    // --- Layout / Chrome (Monochrome) ---
    pub const LAYOUT_SIDEBAR_LEFT: &str = "icons/layout-sidebar-left.svg";
    pub const LAYOUT_SIDEBAR_LEFT_OFF: &str = "icons/layout-sidebar-left-off.svg";
    pub const LAYOUT_PANEL: &str = "icons/layout-panel.svg";
    pub const LAYOUT_PANEL_OFF: &str = "icons/layout-panel-off.svg";
    pub const LAYOUT_SIDEBAR_RIGHT: &str = "icons/layout-sidebar-right.svg";
    pub const LAYOUT_SIDEBAR_RIGHT_OFF: &str = "icons/layout-sidebar-right-off.svg";
    pub const SUN: &str = "icons/sun.svg";
    pub const MOON: &str = "icons/moon.svg";
    pub const CLOUD: &str = "icons/cloud.svg";

    // --- Activity / Explorer / Git (Monochrome) ---
    pub const FILES: &str = "icons/files.svg";
    pub const SEARCH: &str = "icons/search.svg";
    pub const GIT_COMPARE: &str = "icons/git-compare.svg";
    pub const GIT_BRANCH: &str = "icons/git-branch.svg";
    pub const CHEVRON_RIGHT: &str = "icons/chevron-right.svg";
    pub const CHEVRON_DOWN: &str = "icons/chevron-down.svg";
    pub const FOLDER: &str = "icons/folder.svg";
    pub const FOLDER_OPENED: &str = "icons/folder-opened.svg";
    pub const FOLDER_OPENED_BLUE: &str = "icons/folder-opened-blue.svg";
    pub const WORKSPACE_OPEN: &str = "icons/workspace-open.svg";
    pub const FILE_CODE: &str = "icons/file-code.svg";
    pub const FILE: &str = "icons/file.svg";
    pub const COLLAPSE_ALL: &str = "icons/collapse-all.svg";

    // --- Terminal / Chat / Actions (Monochrome) ---
    pub const TERMINAL: &str = "icons/terminal.svg";
    pub const ADD: &str = "icons/add.svg";
    pub const CLOSE: &str = "icons/close.svg";
    pub const TRASH: &str = "icons/trash.svg";
    pub const SPLIT_HORIZONTAL: &str = "icons/split-horizontal.svg";
    pub const SEND: &str = "icons/send.svg";
    pub const STOP_CIRCLE: &str = "icons/stop-circle.svg";
    pub const COPY: &str = "icons/copy.svg";
    pub const CHECK: &str = "icons/check.svg";
    pub const REFRESH: &str = "icons/refresh.svg";
    pub const SPARK: &str = "icons/spark.svg";
    pub const EDIT: &str = "icons/edit.svg";
    pub const SERVER: &str = "icons/server.svg";
    pub const BROADCAST: &str = "icons/broadcast.svg";
    pub const ELLIPSIS: &str = "icons/ellipsis.svg";

    // --- Extended Codicons (Monochrome) ---
    pub const GO_TO_FILE: &str = "icons/go-to-file.svg";
    pub const NEW_FILE: &str = "icons/new-file.svg";
    pub const NEW_FOLDER: &str = "icons/new-folder.svg";
    pub const HISTORY: &str = "icons/history.svg";
    pub const ARROW_LEFT: &str = "icons/arrow-left.svg";
    pub const PIN: &str = "icons/pin.svg";
    pub const PINNED: &str = "icons/pinned.svg";
    pub const DISCARD: &str = "icons/discard.svg";
    pub const PLUS: &str = "icons/plus.svg";
    pub const MINUS: &str = "icons/minus.svg";
    pub const CASE_SENSITIVE: &str = "icons/case-sensitive.svg";
    pub const REGEX: &str = "icons/regex.svg";
    pub const WHOLE_WORD: &str = "icons/whole-word.svg";

    // --- Legacy Monochrome OS Vector Silhouettes ---
    pub const OS_MACOS: &str = "icons/os-macos.svg";
    pub const OS_WINDOWS: &str = "icons/os-windows.svg";
    pub const OS_LINUX: &str = "icons/os-linux.svg";

    // --- Full-Color OS Brand SVGs ---
    pub const OS_MACOS_DARK: &str = "icons/os-macos-dark.svg";
    pub const OS_MACOS_LIGHT: &str = "icons/os-macos-light.svg";
    pub const OS_WINDOWS_COLOR: &str = "icons/os-windows-color.svg";
    pub const OS_KALI_COLOR: &str = "icons/os-kali-color.svg";
    pub const OS_UBUNTU_COLOR: &str = "icons/os-ubuntu-color.svg";
    pub const OS_DEBIAN_COLOR: &str = "icons/os-debian-color.svg";

    // --- Full-Color 8-Engine Brand SVGs (Dark & Light) ---
    pub const ENGINE_CLAUDE_DARK: &str = "icons/engine-claude-dark.svg";
    pub const ENGINE_CLAUDE_LIGHT: &str = "icons/engine-claude-light.svg";
    pub const ENGINE_CODEX_DARK: &str = "icons/engine-codex-dark.svg";
    pub const ENGINE_CODEX_LIGHT: &str = "icons/engine-codex-light.svg";
    pub const ENGINE_KILO_DARK: &str = "icons/engine-kilo-dark.svg";
    pub const ENGINE_KILO_LIGHT: &str = "icons/engine-kilo-light.svg";
    pub const ENGINE_OPENCODE_DARK: &str = "icons/engine-opencode-dark.svg";
    pub const ENGINE_OPENCODE_LIGHT: &str = "icons/engine-opencode-light.svg";
    pub const ENGINE_DSH_DARK: &str = "icons/engine-dsh-dark.svg";
    pub const ENGINE_DSH_LIGHT: &str = "icons/engine-dsh-light.svg";
    pub const ENGINE_ANTIGRAVITY_DARK: &str = "icons/engine-antigravity-dark.svg";
    pub const ENGINE_ANTIGRAVITY_LIGHT: &str = "icons/engine-antigravity-light.svg";
    pub const ENGINE_CLINE_DARK: &str = "icons/engine-cline-dark.svg";
    pub const ENGINE_CLINE_LIGHT: &str = "icons/engine-cline-light.svg";
    pub const ENGINE_PI_DARK: &str = "icons/engine-pi-dark.svg";
    pub const ENGINE_PI_LIGHT: &str = "icons/engine-pi-light.svg";

    /// Registry of all monochrome alpha-mask Codicon SVGs.
    pub const MONOCHROME: &[&str] = &[
        LAYOUT_SIDEBAR_LEFT,
        LAYOUT_SIDEBAR_LEFT_OFF,
        LAYOUT_PANEL,
        LAYOUT_PANEL_OFF,
        LAYOUT_SIDEBAR_RIGHT,
        LAYOUT_SIDEBAR_RIGHT_OFF,
        SUN,
        MOON,
        CLOUD,
        FILES,
        SEARCH,
        GIT_COMPARE,
        GIT_BRANCH,
        CHEVRON_RIGHT,
        CHEVRON_DOWN,
        FOLDER,
        FOLDER_OPENED,
        FOLDER_OPENED_BLUE,
        WORKSPACE_OPEN,
        FILE_CODE,
        FILE,
        COLLAPSE_ALL,
        TERMINAL,
        ADD,
        CLOSE,
        TRASH,
        SPLIT_HORIZONTAL,
        SEND,
        STOP_CIRCLE,
        COPY,
        CHECK,
        REFRESH,
        SPARK,
        EDIT,
        SERVER,
        BROADCAST,
        ELLIPSIS,
        GO_TO_FILE,
        NEW_FILE,
        NEW_FOLDER,
        HISTORY,
        ARROW_LEFT,
        PIN,
        PINNED,
        DISCARD,
        PLUS,
        MINUS,
        CASE_SENSITIVE,
        REGEX,
        WHOLE_WORD,
        OS_MACOS,
        OS_WINDOWS,
        OS_LINUX,
    ];

    /// Registry of all full-color OS brand SVGs.
    pub const COLOR_OS: &[&str] = &[
        OS_MACOS_DARK,
        OS_MACOS_LIGHT,
        OS_WINDOWS_COLOR,
        OS_KALI_COLOR,
        OS_UBUNTU_COLOR,
        OS_DEBIAN_COLOR,
    ];

    /// Registry of all full-color 8-Engine brand SVGs (dark & light variants).
    pub const COLOR_ENGINES: &[&str] = &[
        ENGINE_CLAUDE_DARK,
        ENGINE_CLAUDE_LIGHT,
        ENGINE_CODEX_DARK,
        ENGINE_CODEX_LIGHT,
        ENGINE_KILO_DARK,
        ENGINE_KILO_LIGHT,
        ENGINE_OPENCODE_DARK,
        ENGINE_OPENCODE_LIGHT,
        ENGINE_DSH_DARK,
        ENGINE_DSH_LIGHT,
        ENGINE_ANTIGRAVITY_DARK,
        ENGINE_ANTIGRAVITY_LIGHT,
        ENGINE_CLINE_DARK,
        ENGINE_CLINE_LIGHT,
        ENGINE_PI_DARK,
        ENGINE_PI_LIGHT,
    ];

    /// Complete registry of all embedded icon paths (monochrome + full-color OS + full-color Engine).
    pub const ALL: &[&str] = &[
        // Monochrome
        LAYOUT_SIDEBAR_LEFT,
        LAYOUT_SIDEBAR_LEFT_OFF,
        LAYOUT_PANEL,
        LAYOUT_PANEL_OFF,
        LAYOUT_SIDEBAR_RIGHT,
        LAYOUT_SIDEBAR_RIGHT_OFF,
        SUN,
        MOON,
        CLOUD,
        FILES,
        SEARCH,
        GIT_COMPARE,
        GIT_BRANCH,
        CHEVRON_RIGHT,
        CHEVRON_DOWN,
        FOLDER,
        FOLDER_OPENED,
        FOLDER_OPENED_BLUE,
        WORKSPACE_OPEN,
        FILE_CODE,
        FILE,
        COLLAPSE_ALL,
        TERMINAL,
        ADD,
        CLOSE,
        TRASH,
        SPLIT_HORIZONTAL,
        SEND,
        STOP_CIRCLE,
        COPY,
        CHECK,
        REFRESH,
        SPARK,
        EDIT,
        SERVER,
        BROADCAST,
        ELLIPSIS,
        GO_TO_FILE,
        NEW_FILE,
        NEW_FOLDER,
        HISTORY,
        ARROW_LEFT,
        PIN,
        PINNED,
        DISCARD,
        PLUS,
        MINUS,
        CASE_SENSITIVE,
        REGEX,
        WHOLE_WORD,
        OS_MACOS,
        OS_WINDOWS,
        OS_LINUX,
        // Full-color OS
        OS_MACOS_DARK,
        OS_MACOS_LIGHT,
        OS_WINDOWS_COLOR,
        OS_KALI_COLOR,
        OS_UBUNTU_COLOR,
        OS_DEBIAN_COLOR,
        // Full-color Engines
        ENGINE_CLAUDE_DARK,
        ENGINE_CLAUDE_LIGHT,
        ENGINE_CODEX_DARK,
        ENGINE_CODEX_LIGHT,
        ENGINE_KILO_DARK,
        ENGINE_KILO_LIGHT,
        ENGINE_OPENCODE_DARK,
        ENGINE_OPENCODE_LIGHT,
        ENGINE_DSH_DARK,
        ENGINE_DSH_LIGHT,
        ENGINE_ANTIGRAVITY_DARK,
        ENGINE_ANTIGRAVITY_LIGHT,
        ENGINE_CLINE_DARK,
        ENGINE_CLINE_LIGHT,
        ENGINE_PI_DARK,
        ENGINE_PI_LIGHT,
    ];
}

// ============================================================================
// Inline Monochrome Codicon SVG Payloads (16x16, opaque black for alpha-mask)
// ============================================================================

const SVG_LAYOUT_SIDEBAR_LEFT: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 1L1 2V14L2 15H14L15 14V2L14 1H2ZM14 14H6V2H14V14Z"/></svg>"#;

const SVG_LAYOUT_SIDEBAR_LEFT_OFF: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 1L1 2V14L2 15H14L15 14V2L14 1H2ZM2 14V2H5V14H2ZM6 14V2H14V14H6Z"/></svg>"#;

const SVG_LAYOUT_PANEL: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 1L1 2V14L2 15H14L15 14V2L14 1H2ZM14 10H2V2H14V10Z"/></svg>"#;

const SVG_LAYOUT_PANEL_OFF: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 1L1 2V14L2 15H14L15 14V2L14 1H2ZM2 2H14V10H2V2ZM2 11H14V14H2V11Z"/></svg>"#;

const SVG_LAYOUT_SIDEBAR_RIGHT: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 1L1 2V14L2 15H14L15 14V2L14 1H2ZM2 14V2H10V14H2Z"/></svg>"#;

const SVG_LAYOUT_SIDEBAR_RIGHT_OFF: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 1L1 2V14L2 15H14L15 14V2L14 1H2ZM2 14V2H10V14H2ZM11 14V2H14V14H11Z"/></svg>"#;

const SVG_SUN: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="black" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="3.1"/><line x1="8" y1="1.6" x2="8" y2="3.1"/><line x1="8" y1="12.9" x2="8" y2="14.4"/><line x1="1.6" y1="8" x2="3.1" y2="8"/><line x1="12.9" y1="8" x2="14.4" y2="8"/><line x1="3.47" y1="3.47" x2="4.53" y2="4.53"/><line x1="11.47" y1="11.47" x2="12.53" y2="12.53"/><line x1="12.53" y1="3.47" x2="11.47" y2="4.53"/><line x1="4.53" y1="11.47" x2="3.47" y2="12.53"/></svg>"#;

const SVG_MOON: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="black" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M13.2 9.95A5.4 5.4 0 0 1 6.05 2.8a5.5 5.5 0 1 0 7.15 7.15Z"/></svg>"#;

const SVG_CLOUD: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="black" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M5.4 13.75h7.35a3.05 3.05 0 0 0 .45-6.06A4.55 4.55 0 0 0 4.4 6.55a2.95 2.95 0 0 0 1 7.2Z"/></svg>"#;

const SVG_FILES: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M13.71 4.29L10.71 1.29L10 1H4L3 2V4H2L1 5V14L2 15H10L11 14V12H13L14 11V5L13.71 4.29ZM10 14H2V5H5V8L6 9H10V14ZM6 8V5.41L8.59 8H6ZM13 11H11V8L10.71 7.29L7.71 4.29L7 4H4V2H9V5L10 6H13V11ZM10 5V2.41L12.59 5H10Z"/></svg>"#;

const SVG_SEARCH: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M15.25 14.19L11.44 10.38C12.11 9.48 12.5 8.38 12.5 7.18C12.5 4.25 10.12 1.87 7.19 1.87C4.26 1.87 1.88 4.25 1.88 7.18C1.88 10.11 4.26 12.49 7.19 12.49C8.39 12.49 9.49 12.1 10.39 11.43L14.2 15.24L15.25 14.19ZM3.38 7.18C3.38 5.08 5.09 3.37 7.19 3.37C9.29 3.37 11 5.08 11 7.18C11 9.28 9.29 10.99 7.19 10.99C5.09 10.99 3.38 9.28 3.38 7.18Z"/></svg>"#;

const SVG_GIT_COMPARE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M4.5 2C3.12 2 2 3.12 2 4.5C2 5.63 2.75 6.58 3.78 6.89V11.5C3.78 12.88 4.9 14 6.28 14H8.5V15.5L11.5 13.25L8.5 11V12.5H6.28C5.73 12.5 5.28 12.05 5.28 11.5V6.89C6.28 6.56 7 5.62 7 4.5C7 3.12 5.88 2 4.5 2ZM4.5 5.5C3.95 5.5 3.5 5.05 3.5 4.5C3.5 3.95 3.95 3.5 4.5 3.5C5.05 3.5 5.5 3.95 5.5 4.5C5.5 5.05 5.05 5.5 4.5 5.5ZM12.22 9.11V4.5C12.22 3.12 11.1 2 9.72 2H7.5V0.5L4.5 2.75L7.5 5V3.5H9.72C10.27 3.5 10.72 3.95 10.72 4.5V9.11C9.72 9.44 9 10.38 9 11.5C9 12.88 10.12 14 11.5 14C12.88 14 14 12.88 14 11.5C14 10.37 13.25 9.42 12.22 9.11ZM11.5 12.5C10.95 12.5 10.5 12.05 10.5 11.5C10.5 10.95 10.95 10.5 11.5 10.5C12.05 10.5 12.5 10.95 12.5 11.5C12.5 12.05 12.05 12.5 11.5 12.5Z"/></svg>"#;

const SVG_GIT_BRANCH: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M5 5.372V10.628C5.862 10.937 6.5 11.758 6.5 12.75C6.5 13.993 5.493 15 4.25 15C3.007 15 2 13.993 2 12.75C2 11.758 2.638 10.937 3.5 10.628V5.372C2.638 5.063 2 4.242 2 3.25C2 2.007 3.007 1 4.25 1C5.493 1 6.5 2.007 6.5 3.25C6.5 4.242 5.862 5.063 5 5.372ZM4.25 4.25C4.802 4.25 5.25 3.802 5.25 3.25C5.25 2.698 4.802 2.25 4.25 2.25C3.698 2.25 3.25 2.698 3.25 3.25C3.25 3.802 3.698 4.25 4.25 4.25ZM4.25 13.75C4.802 13.75 5.25 13.302 5.25 12.75C5.25 12.198 4.802 11.75 4.25 11.75C3.698 11.75 3.25 12.198 3.25 12.75C3.25 13.302 3.698 13.75 4.25 13.75ZM12.5 5.372V6.75C12.5 8.269 11.269 9.5 9.75 9.5H6.5V8H9.75C10.44 8 11 7.44 11 6.75V5.372C10.138 5.063 9.5 4.242 9.5 3.25C9.5 2.007 10.507 1 11.75 1C12.993 1 14 2.007 14 3.25C14 4.242 13.362 5.063 12.5 5.372ZM11.75 4.25C12.302 4.25 12.75 3.802 12.75 3.25C12.75 2.698 12.302 2.25 11.75 2.25C11.198 2.25 10.75 2.698 10.75 3.25C10.75 3.802 11.198 4.25 11.75 4.25Z"/></svg>"#;

const SVG_CHEVRON_RIGHT: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M10.072 8.024L5.715 3.667L6.185 3.197L10.777 7.789V8.259L6.185 12.851L5.715 12.381L10.072 8.024Z"/></svg>"#;

const SVG_CHEVRON_DOWN: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M7.976 10.072L12.333 5.715L12.803 6.185L8.211 10.777H7.741L3.149 6.185L3.619 5.715L7.976 10.072Z"/></svg>"#;

const SVG_FOLDER: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M14.5 3H7.71L6.86 2.15L6.5 2H1.5L1 2.5V13.5L1.5 14H14.5L15 13.5V3.5L14.5 3ZM14 13H2V3H6.29L7.15 3.85L7.5 4H14V13Z"/></svg>"#;

const SVG_FOLDER_OPENED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M1.5 14H14.5L15 13.5V5.5L14.5 5H7.71L6.86 4.15L6.5 4H1.5L1 4.5V13.5L1.5 14ZM2 5H6.29L7.15 5.85L7.5 6H14V7H3.5L3 7.5V13H2V5ZM4 8H14V13H4V8Z"/></svg>"#;

const SVG_FOLDER_OPENED_BLUE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M1.5 14H14.5L15 13.5V5.5L14.5 5H7.71L6.86 4.15L6.5 4H1.5L1 4.5V13.5L1.5 14ZM2 5H6.29L7.15 5.85L7.5 6H14V7H3.5L3 7.5V13H2V5ZM4 8H14V13H4V8Z"/></svg>"#;

const SVG_WORKSPACE_OPEN: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M1.5 3L1 3.5V13.5L1.5 14H13.5L14 13.5V11H13V13H2V4H6.29L7.15 4.85L7.5 5H13V7H14V4.5L13.5 4H7.71L6.86 3.15L6.5 3H1.5ZM10.5 7.5H14.5L15 8V12H14V9.21L10.35 12.85L9.65 12.15L13.29 8.5H10.5V7.5Z"/></svg>"#;

const SVG_FILE_CODE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M13.71 4.29L10.71 1.29L10 1H3L2 2V14L3 15H13L14 14V5L13.71 4.29ZM13 14H3V2H9V5L10 6H13V14ZM10 5V2.41L12.59 5H10ZM6.85 8.15L5.71 9.29L6.85 10.44L6.15 11.15L4.65 9.65V8.94L6.15 7.44L6.85 8.15ZM9.15 8.15L9.85 7.44L11.35 8.94V9.65L9.85 11.15L9.15 10.44L10.29 9.29L9.15 8.15Z"/></svg>"#;

const SVG_FILE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M13.71 4.29L10.71 1.29L10 1H3L2 2V14L3 15H13L14 14V5L13.71 4.29ZM13 14H3V2H9V5L10 6H13V14ZM10 5V2.41L12.59 5H10Z"/></svg>"#;

const SVG_COLLAPSE_ALL: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M9 9H4V10H9V9ZM14 2H5L4 3V5H2L1 6V14L2 15H10L11 14V12H14L15 11V3L14 2ZM10 14H2V6H10V14ZM14 11H11V6L10 5H5V3H14V11Z"/></svg>"#;

const SVG_TERMINAL: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M1.5 3L2 2.5H14L14.5 3V13L14 13.5H2L1.5 13V3ZM2.5 3.5V12.5H13.5V3.5H2.5ZM4.85 5.15L7.7 8L4.85 10.85L4.15 10.15L6.29 8L4.15 5.85L4.85 5.15ZM8 10H11.5V11H8V10Z"/></svg>"#;

const SVG_ADD: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M14 7V8H8V14H7V8H1V7H7V1H8V7H14Z"/></svg>"#;

const SVG_CLOSE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M8 8.707L11.646 12.354L12.354 11.646L8.707 8L12.354 4.354L11.646 3.646L8 7.293L4.354 3.646L3.646 4.354L7.293 8L3.646 11.646L4.354 12.354L8 8.707Z"/></svg>"#;

const SVG_TRASH: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M10 3H13V4H12V13L11 14H4L3 13V4H2V3H5V2L6 1H9L10 2V3ZM9 2H6V3H9V2ZM4 13H11V4H4V13ZM6 6H7V11H6V6ZM9 6H8V11H9V6Z"/></svg>"#;

const SVG_SPLIT_HORIZONTAL: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 2L1 3V13L2 14H14L15 13V3L14 2H2ZM7.5 13H2V3H7.5V13ZM14 13H8.5V3H14V13Z"/></svg>"#;

const SVG_SEND: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M8.5 13.5V4.207L12.146 7.854L12.854 7.146L8.354 2.646H7.646L3.146 7.146L3.854 7.854L7.5 4.207V13.5H8.5Z"/></svg>"#;

const SVG_STOP_CIRCLE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M8 1.5C4.41 1.5 1.5 4.41 1.5 8C1.5 11.59 4.41 14.5 8 14.5C11.59 14.5 14.5 11.59 14.5 8C14.5 4.41 11.59 1.5 8 1.5ZM2.5 8C2.5 4.96 4.96 2.5 8 2.5C11.04 2.5 13.5 4.96 13.5 8C13.5 11.04 11.04 13.5 8 13.5C4.96 13.5 2.5 11.04 2.5 8ZM5.5 5.5H10.5V10.5H5.5V5.5Z"/></svg>"#;

const SVG_COPY: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M4 4L5 3H13L14 4V12L13 13H11V14L10 15H2L1 14V6L2 5H4V4ZM5 5H10L11 6V12H13V4H5V5ZM2 6V14H10V6H2Z"/></svg>"#;

const SVG_CHECK: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M14.431 3.323L5.956 12.826L5.182 12.851L1.647 9.188L2.353 8.494L5.535 11.792L13.681 2.656L14.431 3.323Z"/></svg>"#;

const SVG_REFRESH: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M4.681 3H2V2H5.5L6 2.5V6H5V4.06A4.5 4.5 0 1 0 12.5 8H13.5A5.5 5.5 0 1 1 4.681 3Z"/></svg>"#;

const SVG_SPARK: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M8 1L9.6 5.9L14.5 7.5L9.6 9.1L8 14L6.4 9.1L1.5 7.5L6.4 5.9L8 1ZM12.5 1.5L13.1 3.4L15 4L13.1 4.6L12.5 6.5L11.9 4.6L10 4L11.9 3.4L12.5 1.5Z"/></svg>"#;

const SVG_EDIT: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M13.23 1H11.77L2 10.77V14H5.23L15 4.23V2.77L13.23 1ZM4.82 13H3V11.18L10.38 3.8L12.2 5.62L4.82 13ZM12.91 4.91L11.09 3.09L12.18 2H12.82L14 3.18V3.82L12.91 4.91Z"/></svg>"#;

const SVG_SERVER: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 2L3 1H13L14 2V6L13 7H3L2 6V2ZM3 2V6H13V2H3ZM4 3.5H5.5V4.5H4V3.5ZM2 10L3 9H13L14 10V14L13 15H3L2 14V10ZM3 10V14H13V10H3ZM4 11.5H5.5V12.5H4V11.5Z"/></svg>"#;

const SVG_BROADCAST: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M8 6.5C7.17 6.5 6.5 7.17 6.5 8C6.5 8.83 7.17 9.5 8 9.5C8.83 9.5 9.5 8.83 9.5 8C9.5 7.17 8.83 6.5 8 6.5ZM5.17 5.17L5.88 5.88C4.71 7.05 4.71 8.95 5.88 10.12L5.17 10.83C3.61 9.27 3.61 6.73 5.17 5.17ZM10.83 5.17C12.39 6.73 12.39 9.27 10.83 10.83L10.12 10.12C11.29 8.95 11.29 7.05 10.12 5.88L10.83 5.17ZM3.05 3.05L3.76 3.76C1.41 6.1 1.41 9.9 3.76 12.24L3.05 12.95C0.32 10.22 0.32 5.78 3.05 3.05ZM12.95 3.05C15.68 5.78 15.68 10.22 12.95 12.95L12.24 12.24C14.59 9.9 14.59 6.1 12.24 3.76L12.95 3.05Z"/></svg>"#;

const SVG_ELLIPSIS: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><circle cx="3.5" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.5" cy="8" r="1.25"/></svg>"#;

// --- Extended Codicons (Monochrome) ---

const SVG_GO_TO_FILE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M6 5.914L8.06 7.975L7.354 8.682L5 6.328V5.621L7.354 3.268L8.06 3.975L6 6.036V5.914Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M10.5 2H14L14.5 2.5V6H13.5V3.707L8.854 8.354L8.146 7.646L12.793 3H10.5V2ZM3 3H8.5V4H4V13H12V8.5H13V13.5L12.5 14H3.5L3 13.5V3.5L3 3Z"/></svg>"#;

const SVG_NEW_FILE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M9.5 1.1L12.9 4.5L13 5V13.5L12.5 14H3.5L3 13.5V9H4V13H12V6H8.5L8 5.5V2H4V4H3V1.5L3.5 1H9L9.5 1.1ZM9 2.2V5H11.8L9 2.2ZM4 5H3V7H1V8H3V10H4V8H6V7H4V5Z"/></svg>"#;

const SVG_NEW_FOLDER: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M14.5 3H7.71L6.86 2.15L6.5 2H1.5L1 2.5V6H2V3H6.29L7.15 3.85L7.5 4H14V13H7V14H14.5L15 13.5V3.5L14.5 3ZM4 8H3V10H1V11H3V13H4V11H6V10H4V8Z"/></svg>"#;

const SVG_HISTORY: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M13.507 12.324A7 7 0 0 0 8 1A7 7 0 0 0 2 4.4V2H1V5.5L1.5 6H5V5H2.81A6 6 0 1 1 2.09 9H1.08A7 7 0 0 0 13.507 12.324ZM8 4H7V8.5L7.29 8.85L10.29 10.85L10.85 10.02L8 8.12V4Z"/></svg>"#;

const SVG_ARROW_LEFT: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M7 3.093L2.293 7.8V8.507L7 13.214L7.707 12.507L3.854 8.654H14V7.654H3.854L7.707 3.8L7 3.093Z"/></svg>"#;

const SVG_PIN: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M9.828 1.172L14.828 6.172L14.121 6.879L12.707 6.172L9.879 9L10.586 11.828L9.879 12.536L6.697 9.354L2.454 13.596L1.747 12.889L5.99 8.646L2.808 5.464L3.515 4.757L6.343 5.464L9.172 2.636L8.464 1.222L9.828 1.172ZM9.879 3.343L6.697 6.525L4.576 5.995L9.348 10.768L8.818 8.646L12 5.464L9.879 3.343Z"/></svg>"#;

const SVG_PINNED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M9.828 1.172L14.828 6.172L14.121 6.879L12.707 6.172L9.879 9L10.586 11.828L9.879 12.536L6.697 9.354L2.454 13.596L1.747 12.889L5.99 8.646L2.808 5.464L3.515 4.757L6.343 5.464L9.172 2.636L8.464 1.222L9.828 1.172Z"/></svg>"#;

const SVG_DISCARD: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M3.5 2V5.5L4 6H7.5V5H4.979A4.5 4.5 0 1 1 4.1 10.6L3.18 11A5.5 5.5 0 1 0 4.5 4.12V2H3.5Z"/></svg>"#;

const SVG_PLUS: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M14 7V8H8V14H7V8H1V7H7V1H8V7H14Z"/></svg>"#;

const SVG_MINUS: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M14 7.5V8.5H2V7.5H14Z"/></svg>"#;

const SVG_CASE_SENSITIVE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M5.4 3.5H4.3L1.5 12H2.6L3.3 9.7H6.4L7.1 12H8.2L5.4 3.5ZM3.6 8.8L4.85 4.8L6.1 8.8H3.6ZM11.9 6.3C10.9 6.3 10.1 6.6 9.6 7.1L10.1 7.8C10.5 7.4 11.1 7.1 11.8 7.1C12.7 7.1 13.1 7.5 13.1 8.3V8.6H11.5C10.1 8.6 9.3 9.2 9.3 10.3C9.3 11.4 10.1 12.1 11.3 12.1C12.1 12.1 12.8 11.7 13.1 11.2V12H14.1V8.3C14.1 7 13.3 6.3 11.9 6.3ZM13.1 9.9C13.1 10.7 12.4 11.3 11.5 11.3C10.8 11.3 10.3 10.9 10.3 10.3C10.3 9.7 10.8 9.4 11.6 9.4H13.1V9.9Z"/></svg>"#;

const SVG_REGEX: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M3.5 10.5A1.5 1.5 0 1 0 3.5 13.5A1.5 1.5 0 1 0 3.5 10.5ZM10.5 2H9.5V5.63L6.36 3.81L5.86 4.68L9 6.5L5.86 8.32L6.36 9.19L9.5 7.37V11H10.5V7.37L13.64 9.19L14.14 8.32L11 6.5L14.14 4.68L13.64 3.81L10.5 5.63V2Z"/></svg>"#;

const SVG_WHOLE_WORD: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M1 10H2V12H14V10H15V12.5L14.5 13H1.5L1 12.5V10ZM4.8 4H5.9L7.6 9H6.5L6.1 7.7H4.4L4 9H2.9L4.8 4ZM4.7 6.8H5.8L5.25 5.1L4.7 6.8ZM8.7 4H9.7V5.9C10.1 5.5 10.6 5.3 11.2 5.3C12.4 5.3 13.2 6.2 13.2 7.2C13.2 8.3 12.4 9.1 11.2 9.1C10.5 9.1 10 8.8 9.7 8.4V9H8.7V4ZM11 8.3C11.7 8.3 12.2 7.8 12.2 7.2C12.2 6.5 11.7 6.1 11 6.1C10.2 6.1 9.7 6.5 9.7 7.2C9.7 7.8 10.2 8.3 11 8.3Z"/></svg>"#;

// --- Legacy Monochrome OS Silhouettes ---

const SVG_OS_MACOS: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M11.6 8.4C11.6 6.8 12.9 6 13 5.9C12.2 4.8 11 4.6 10.6 4.6C9.6 4.5 8.6 5.2 8.1 5.2C7.6 5.2 6.8 4.6 5.9 4.6C4.8 4.6 3.7 5.3 3.1 6.3C1.9 8.4 2.8 11.5 4 13.2C4.6 14 5.3 15 6.2 14.9C7.1 14.9 7.4 14.3 8.5 14.3C9.6 14.3 9.9 14.9 10.8 14.9C11.8 14.9 12.4 14 13 13.2C13.7 12.2 13.9 11.2 14 11.2C13.9 11.1 11.6 10.3 11.6 8.4ZM9.9 3.4C10.4 2.8 10.7 2 10.6 1.1C9.9 1.1 9 1.6 8.5 2.2C8 2.7 7.6 3.6 7.8 4.4C8.6 4.5 9.4 4 9.9 3.4Z"/></svg>"#;

const SVG_OS_WINDOWS: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M1.5 3.2L7.2 2.4V7.6H1.5V3.2ZM8 2.3L14.5 1.4V7.6H8V2.3ZM1.5 8.4H7.2V13.6L1.5 12.8V8.4ZM8 8.4H14.5V14.6L8 13.7V8.4Z"/></svg>"#;

const SVG_OS_LINUX: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M8 1.5C6.1 1.5 5 3.1 5 5.2C5 6.3 5.2 7.2 4.4 8.3C3.5 9.5 3 10.9 3.6 12.2C4.1 13.3 5.1 13.8 6.2 14H4.8C4.3 14 4 14.3 4 14.7C4 15 4.3 15.2 4.8 15.2H7.4C7.7 15.2 7.9 15 7.9 14.7V14.2H8.1V14.7C8.1 15 8.3 15.2 8.6 15.2H11.2C11.7 15.2 12 15 12 14.7C12 14.3 11.7 14 11.2 14H9.8C10.9 13.8 11.9 13.3 12.4 12.2C13 10.9 12.5 9.5 11.6 8.3C10.8 7.2 11 6.3 11 5.2C11 3.1 9.9 1.5 8 1.5ZM6.9 4.5C7.2 4.5 7.5 4.8 7.5 5.1C7.5 5.4 7.2 5.7 6.9 5.7C6.6 5.7 6.3 5.4 6.3 5.1C6.3 4.8 6.6 4.5 6.9 4.5ZM9.1 4.5C9.4 4.5 9.7 4.8 9.7 5.1C9.7 5.4 9.4 5.7 9.1 5.7C8.8 5.7 8.5 5.4 8.5 5.1C8.5 4.8 8.8 4.5 9.1 4.5ZM8 6.2L9.2 7L8 7.6L6.8 7L8 6.2Z"/></svg>"#;

// ============================================================================
// Full-Color OS Brand SVGs (verbatim from legacy-electron-v1.1.0, width="32" height="32")
// ============================================================================

const SVG_OS_MACOS_DARK: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><path fill="#F5F7FA" d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></svg>"##;

const SVG_OS_MACOS_LIGHT: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><path fill="#1D1D1F" d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></svg>"##;

const SVG_OS_WINDOWS_COLOR: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" fill="none"><rect x="3" y="3" width="12" height="12" rx="1.5" fill="#0078D4"/><rect x="17" y="3" width="12" height="12" rx="1.5" fill="#0078D4"/><rect x="3" y="17" width="12" height="12" rx="1.5" fill="#0078D4"/><rect x="17" y="17" width="12" height="12" rx="1.5" fill="#0078D4"/></svg>"##;

const SVG_OS_KALI_COLOR: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><defs><linearGradient id="kali-disc-g" x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38bdf8"/><stop offset="52%" stop-color="#2563eb"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient></defs><circle cx="12" cy="12" r="11.25" fill="#2563eb"/><circle cx="12" cy="12" r="11.25" fill="url(#kali-disc-g)"/><circle cx="12" cy="12" r="10.95" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="0.55"/><g transform="translate(2.45 2.45) scale(0.141)"><path fill="#ffffff" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round" d="m71.766572 36.353532s-10.212-.6795-27.602 4.7619c-17.722 5.5452-27.773 13.405-27.773 13.405s26.414-14.748 56.228-15.586zm38.089998 16.035 1.3276-.08664s-7.6062-9.2286-22.164998-13.724c8.1839 3.3267 15.306998 7.7345 20.836998 13.81zm2.1727 3.8344c.20411-.3539.86302 1.1243 1.3634 1.7453.0212.124.0564.19967-.23373.13998-.0244-.12747-.0665-.16444-.0665-.16444s-.70029-.41667-.91499-.71224c-.21487-.29556-.253-.81255-.14825-1.0086zm17.867 43.930008s1.6147-18.538008-27.511-22.812008c-3.691498-.54163-8.359898-.9585-13.081998-.97044-23.344.30865-24.195-26.924-6.6044-28.299 7.2901-.60152 15.995 3.3311 24.504998 7.2941-.0316 1.0569.0121 1.9961.70646 2.864.69414.86762 3.3607 1.8142 4.2128 2.3031.85203.48907 3.5816 2.2245 5.2543 4.4017.36275-.67854 3.3921-2.6504 3.3921-2.6504s-.72571.01579-2.414-.61519c-1.6885-.63098-3.6921-2.5401-3.7395-2.6504-.0473-.11052-.0788-.28401.31578-.36295.2996-.25224-.37893-1.0727-.67874-1.3723-.2996-.2998-2.3036-3.7073-2.3508-3.7863-.0473-.07894-.0632-.1577-.20507-.25243-.4419-.1421-2.3826.20506-2.3826.20506s-2.9847-1.4659-4.0135-4.6264c.015.55358-.5118 1.158 0 2.4298-1.5562-.65832-2.8929-1.7811-3.9472-4.5557-.62751 1.5781 0 2.5815 0 2.5815s-3.664598-1.024-4.250898-4.4036c-.6435 1.5171 0 2.4296 0 2.4296s-5.9742-3.1172-15.901-3.1624c-6.646-.60961-8.0296-12.301-7.4139-14.269 0 0-9.586-5.0521-28.456-7.2841-18.87-2.2322-34.346-.33638-34.346-.33638s33.421-1.6039 60.195 9.2356c.91018 4.0709 3.6482 10.851 5.1229 14.11-4.2197 2.9175-8.9781 5.6609-9.7191 15.391-.74074 9.7297 7.6245 18.288 17.998 18.552 9.8502.52469 16.655998.59921 24.904998 4.8759 7.8739 4.3537 14.33 17.620008 14.969 29.551008.69008-8.8524-2.632-27.889008-18.134-33.669008 21.667 3.7917 23.573 19.854008 23.573 19.854008zm-58.639998-65.253008-.77963-2.5147s-12.864-2.2844-30.16-1.055-34.759 7.2839-34.759 7.2839 35.732-8.991 65.698-3.7143"/></g></svg>"##;

const SVG_OS_UBUNTU_COLOR: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" fill="none"><circle cx="16" cy="16" r="15" fill="#E95420"/><circle cx="16" cy="16" r="6.3" fill="none" stroke="#fff" stroke-width="2"/><circle cx="16" cy="4.5" r="2.1" fill="#fff"/><circle cx="25.96" cy="21.75" r="2.1" fill="#fff"/><circle cx="6.04" cy="21.75" r="2.1" fill="#fff"/></svg>"##;

const SVG_OS_DEBIAN_COLOR: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32" fill="none"><circle cx="16" cy="16" r="15" fill="#D70A53"/><path d="M17.2 24.4C12.1 24.6 8.3 20.8 8.3 15.8C8.3 11.4 11.7 8 16.3 8C20.2 8 23.1 10.6 23.1 14.1C23.1 17.2 20.8 19.4 17.9 19.4C15.6 19.4 13.9 17.9 13.9 15.9C13.9 14.3 15.1 13.1 16.7 13.1C17.8 13.1 18.6 13.8 18.6 14.8C18.6 15.5 18.1 16 17.4 16" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round" fill="none"/></svg>"##;

// ============================================================================
// Full-Color 8-Engine Brand SVGs (verbatim from legacy-electron-v1.1.0, width="32" height="32")
// ============================================================================

const SVG_ENGINE_CLAUDE_DARK: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><path fill="#E07A5F" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>"##;

const SVG_ENGINE_CLAUDE_LIGHT: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>"##;

const SVG_ENGINE_CODEX_DARK: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><path fill="#19C37D" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.073zM13.26 22.4302a4.4755 4.4755 0 0 1-2.8764-1.04l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464h-.0001zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>"##;

const SVG_ENGINE_CODEX_LIGHT: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><path fill="#10A37F" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.073zM13.26 22.4302a4.4755 4.4755 0 0 1-2.8764-1.04l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464h-.0001zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>"##;

const SVG_ENGINE_KILO_DARK: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 512 512" fill="none"><rect width="512" height="512" rx="96" fill="#FFDD00"/><path d="M322.783 322.784H278.261V392.747L308.472 422.958H378.435V378.437H322.782L322.783 322.784ZM422.957 308.474L392.746 278.263H322.783V322.784H378.435L378.435 378.437H422.957L422.957 308.474ZM233.739 278.263H189.217V322.784H233.739V278.263ZM89.0435 392.747L119.254 422.958H233.739V378.437H133.565V278.263H89.043L89.0435 392.747ZM372.538 189.217V119.254L342.327 89.0435H278.261V133.565H328.017V189.217H278.261V233.739H422.957V189.217H372.538ZM133.565 89.0435H89.0435V233.739H133.565V183.652H189.218V233.739H233.74V183.652L189.218 139.13H133.565V89.0435ZM233.739 89.0435H189.217L189.218 139.13H233.739V89.0435Z" fill="#111111"/></svg>"##;

const SVG_ENGINE_KILO_LIGHT: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 512 512" fill="none"><rect width="512" height="512" rx="96" fill="#111111"/><path d="M322.783 322.784H278.261V392.747L308.472 422.958H378.435V378.437H322.782L322.783 322.784ZM422.957 308.474L392.746 278.263H322.783V322.784H378.435L378.435 378.437H422.957L422.957 308.474ZM233.739 278.263H189.217V322.784H233.739V278.263ZM89.0435 392.747L119.254 422.958H233.739V378.437H133.565V278.263H89.043L89.0435 392.747ZM372.538 189.217V119.254L342.327 89.0435H278.261V133.565H328.017V189.217H278.261V233.739H422.957V189.217H372.538ZM133.565 89.0435H89.0435V233.739H133.565V183.652H189.218V233.739H233.74V183.652L189.218 139.13H133.565V89.0435ZM233.739 89.0435H189.217L189.218 139.13H233.739V89.0435Z" fill="#FFDD00"/></svg>"##;

const SVG_ENGINE_OPENCODE_DARK: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 512 512" fill="none"><rect x="16" y="16" width="480" height="480" rx="96" fill="#18181B" stroke="#52525B" stroke-width="28"/><path d="M320 224V352H192V224H320Z" fill="#8B949E"/><path fill-rule="evenodd" clip-rule="evenodd" d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z" fill="#F8FAFC"/></svg>"##;

const SVG_ENGINE_OPENCODE_LIGHT: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 512 512" fill="none"><rect x="16" y="16" width="480" height="480" rx="96" fill="#131010" stroke="#27272A" stroke-width="28"/><path d="M320 224V352H192V224H320Z" fill="#71717A"/><path fill-rule="evenodd" clip-rule="evenodd" d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z" fill="#FFFFFF"/></svg>"##;

const SVG_ENGINE_DSH_DARK: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><path fill="#5B7BFF" d="M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45"/></svg>"##;

const SVG_ENGINE_DSH_LIGHT: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><path fill="#4D6BFE" d="M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45"/></svg>"##;

const SVG_ENGINE_ANTIGRAVITY_DARK: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><defs><linearGradient id="agy-dark-g" x1="3" y1="20" x2="21" y2="3" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#EA4335"/><stop offset="32%" stop-color="#FBBC04"/><stop offset="65%" stop-color="#34A853"/><stop offset="100%" stop-color="#4285F4"/></linearGradient></defs><path d="M12 2.4L20.4 18.6L12 15.1L3.6 18.6L12 2.4Z" fill="url(#agy-dark-g)" fill-opacity="0.22" stroke="url(#agy-dark-g)" stroke-width="2" stroke-linejoin="round"/><path d="M6.4 21.2H17.6" stroke="url(#agy-dark-g)" stroke-width="2" stroke-linecap="round"/></svg>"##;

const SVG_ENGINE_ANTIGRAVITY_LIGHT: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none"><defs><linearGradient id="agy-light-g" x1="3" y1="20" x2="21" y2="3" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#EA4335"/><stop offset="32%" stop-color="#F9AB00"/><stop offset="65%" stop-color="#1E8E3E"/><stop offset="100%" stop-color="#1A73E8"/></linearGradient></defs><path d="M12 2.4L20.4 18.6L12 15.1L3.6 18.6L12 2.4Z" fill="url(#agy-light-g)" fill-opacity="0.22" stroke="url(#agy-light-g)" stroke-width="2" stroke-linejoin="round"/><path d="M6.4 21.2H17.6" stroke="url(#agy-light-g)" stroke-width="2" stroke-linecap="round"/></svg>"##;

const SVG_ENGINE_CLINE_DARK: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 113 113" fill="none"><defs><linearGradient id="cline-dark-g" x1="8" y1="8" x2="105" y2="105" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8"/><stop offset="100%" stop-color="#818CF8"/></linearGradient></defs><path d="M56.4998 8.99805L56.4999 5.29805H56.4998V8.99805ZM68.4998 20.708L72.1998 20.7081V20.708H68.4998ZM67.9929 25L64.3662 24.2671L63.4704 28.7H67.9929V25ZM84.4998 25L84.4998 21.3H84.4998V25ZM95.7 49.7998H92V51.2066L92.9346 52.258L95.7 49.7998ZM108.027 63.667L110.793 61.2088L110.792 61.2088L108.027 63.667ZM108.027 64.7305L110.792 67.1887L110.793 67.1883L108.027 64.7305ZM95.7 78.5977L92.9346 76.1394L92 77.1909V78.5977H95.7ZM95.7 92.2002L99.3999 92.2002V92.2002H95.7ZM84.4998 103.4V107.1H84.4998L84.4998 103.4ZM17.2996 92.2002H13.5996V92.2002L17.2996 92.2002ZM17.2996 78.5986H20.9996V77.1918L20.0649 76.1404L17.2996 78.5986ZM4.97144 64.7305L2.20602 67.1886L2.20611 67.1887L4.97144 64.7305ZM4.97144 63.667L7.73685 66.1251L7.73685 66.1251L4.97144 63.667ZM17.2996 49.7979L20.065 52.256L20.9996 51.2046V49.7979H17.2996ZM45.0066 25V28.7H49.5292L48.6333 24.267L45.0066 25ZM44.4998 20.708H40.7998V20.7081L44.4998 20.708ZM56.4998 8.99805L56.4996 12.698C61.1812 12.6982 64.7998 16.3247 64.7998 20.708H68.4998H72.1998C72.1998 12.0452 65.0728 5.29829 56.4999 5.29805L56.4998 8.99805ZM68.4998 20.708L64.7998 20.7079C64.7997 21.6154 64.6614 22.8066 64.3662 24.2671L67.9929 25L71.6196 25.7329C71.969 24.004 72.1997 22.2864 72.1998 20.7081L68.4998 20.708ZM67.9929 25V28.7H84.4998V25V21.3H67.9929V25ZM84.4998 25L84.4997 28.7C88.6419 28.7001 92 32.0582 92 36.2002H95.7H99.3999C99.3999 27.9712 92.7287 21.3001 84.4998 21.3L84.4998 25ZM95.7 36.2002H92V49.7998H95.7H99.3999V36.2002H95.7ZM95.7 49.7998L92.9346 52.258L105.262 66.1252L108.027 63.667L110.792 61.2088L98.4653 47.3416L95.7 49.7998ZM108.027 63.667L105.262 66.1251C104.285 65.026 104.285 63.371 105.261 62.2727L108.027 64.7305L110.793 67.1883C112.308 65.4837 112.308 62.9141 110.793 61.2088L108.027 63.667ZM108.027 64.7305L105.262 62.2722L92.9346 76.1394L95.7 78.5977L98.4653 81.0559L110.792 67.1887L108.027 64.7305ZM95.7 78.5977H92V92.2002H95.7H99.3999V78.5977H95.7ZM95.7 92.2002L92 92.2002C91.9999 96.3422 88.6418 99.7003 84.4997 99.7004L84.4998 103.4L84.4998 107.1C92.7287 107.1 99.3999 100.429 99.3999 92.2002L95.7 92.2002ZM84.4998 103.4V99.7004H28.4998V103.4V107.1H84.4998V103.4ZM28.4998 103.4V99.7004C24.3577 99.7004 20.9996 96.3423 20.9996 92.2002L17.2996 92.2002L13.5996 92.2002C13.5996 100.429 20.2707 107.1 28.4998 107.1V103.4ZM17.2996 92.2002H20.9996V78.5986H17.2996H13.5996V92.2002H17.2996ZM17.2996 78.5986L20.0649 76.1404L7.73676 62.2722L4.97144 64.7305L2.20611 67.1887L14.5342 81.0569L17.2996 78.5986ZM4.97144 64.7305L7.73685 62.2723C8.71353 63.3711 8.71353 65.0264 7.73685 66.1251L4.97144 63.667L2.20602 61.2088C0.690476 62.9138 0.690476 65.4836 2.20602 67.1886L4.97144 64.7305ZM4.97144 63.667L7.73685 66.1251L20.065 52.256L17.2996 49.7979L14.5341 47.3397L2.20602 61.2088L4.97144 63.667ZM17.2996 49.7979H20.9996V36.2002H17.2996H13.5996V49.7979H17.2996ZM17.2996 36.2002H20.9996C20.9996 32.0581 24.3576 28.7 28.4998 28.7V25V21.3C20.2707 21.3 13.5996 27.9712 13.5996 36.2002H17.2996ZM28.4998 25V28.7H45.0066V25V21.3H28.4998V25ZM45.0066 25L48.6333 24.267C48.3381 22.8066 48.1998 21.6154 48.1998 20.7079L44.4998 20.708L40.7998 20.7081C40.7998 22.2864 41.0305 24.0039 41.3799 25.733L45.0066 25ZM44.4998 20.708H48.1998C48.1998 16.3244 51.8182 12.698 56.4998 12.698V8.99805V5.29805C47.9264 5.29805 40.7998 12.0451 40.7998 20.708H44.4998Z" fill="url(#cline-dark-g)"/><rect x="66.1001" y="49.8008" width="10.4" height="29.4" rx="5.2" fill="#7DD3FC"/><rect x="36.5" y="49.8008" width="10.4" height="29.4" rx="5.2" fill="#7DD3FC"/></svg>"##;

const SVG_ENGINE_CLINE_LIGHT: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 113 113" fill="none"><defs><linearGradient id="cline-light-g" x1="8" y1="8" x2="105" y2="105" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#0284C7"/><stop offset="100%" stop-color="#4F46E5"/></linearGradient></defs><path d="M56.4998 8.99805L56.4999 5.29805H56.4998V8.99805ZM68.4998 20.708L72.1998 20.7081V20.708H68.4998ZM67.9929 25L64.3662 24.2671L63.4704 28.7H67.9929V25ZM84.4998 25L84.4998 21.3H84.4998V25ZM95.7 49.7998H92V51.2066L92.9346 52.258L95.7 49.7998ZM108.027 63.667L110.793 61.2088L110.792 61.2088L108.027 63.667ZM108.027 64.7305L110.792 67.1887L110.793 67.1883L108.027 64.7305ZM95.7 78.5977L92.9346 76.1394L92 77.1909V78.5977H95.7ZM95.7 92.2002L99.3999 92.2002V92.2002H95.7ZM84.4998 103.4V107.1H84.4998L84.4998 103.4ZM17.2996 92.2002H13.5996V92.2002L17.2996 92.2002ZM17.2996 78.5986H20.9996V77.1918L20.0649 76.1404L17.2996 78.5986ZM4.97144 64.7305L2.20602 67.1886L2.20611 67.1887L4.97144 64.7305ZM4.97144 63.667L7.73685 66.1251L7.73685 66.1251L4.97144 63.667ZM17.2996 49.7979L20.065 52.256L20.9996 51.2046V49.7979H17.2996ZM45.0066 25V28.7H49.5292L48.6333 24.267L45.0066 25ZM44.4998 20.708H40.7998V20.7081L44.4998 20.708ZM56.4998 8.99805L56.4996 12.698C61.1812 12.6982 64.7998 16.3247 64.7998 20.708H68.4998H72.1998C72.1998 12.0452 65.0728 5.29829 56.4999 5.29805L56.4998 8.99805ZM68.4998 20.708L64.7998 20.7079C64.7997 21.6154 64.6614 22.8066 64.3662 24.2671L67.9929 25L71.6196 25.7329C71.969 24.004 72.1997 22.2864 72.1998 20.7081L68.4998 20.708ZM67.9929 25V28.7H84.4998V25V21.3H67.9929V25ZM84.4998 25L84.4997 28.7C88.6419 28.7001 92 32.0582 92 36.2002H95.7H99.3999C99.3999 27.9712 92.7287 21.3001 84.4998 21.3L84.4998 25ZM95.7 36.2002H92V49.7998H95.7H99.3999V36.2002H95.7ZM95.7 49.7998L92.9346 52.258L105.262 66.1252L108.027 63.667L110.792 61.2088L98.4653 47.3416L95.7 49.7998ZM108.027 63.667L105.262 66.1251C104.285 65.026 104.285 63.371 105.261 62.2727L108.027 64.7305L110.793 67.1883C112.308 65.4837 112.308 62.9141 110.793 61.2088L108.027 63.667ZM108.027 64.7305L105.262 62.2722L92.9346 76.1394L95.7 78.5977L98.4653 81.0559L110.792 67.1887L108.027 64.7305ZM95.7 78.5977H92V92.2002H95.7H99.3999V78.5977H95.7ZM95.7 92.2002L92 92.2002C91.9999 96.3422 88.6418 99.7003 84.4997 99.7004L84.4998 103.4L84.4998 107.1C92.7287 107.1 99.3999 100.429 99.3999 92.2002L95.7 92.2002ZM84.4998 103.4V99.7004H28.4998V103.4V107.1H84.4998V103.4ZM28.4998 103.4V99.7004C24.3577 99.7004 20.9996 96.3423 20.9996 92.2002L17.2996 92.2002L13.5996 92.2002C13.5996 100.429 20.2707 107.1 28.4998 107.1V103.4ZM17.2996 92.2002H20.9996V78.5986H17.2996H13.5996V92.2002H17.2996ZM17.2996 78.5986L20.0649 76.1404L7.73676 62.2722L4.97144 64.7305L2.20611 67.1887L14.5342 81.0569L17.2996 78.5986ZM4.97144 64.7305L7.73685 62.2723C8.71353 63.3711 8.71353 65.0264 7.73685 66.1251L4.97144 63.667L2.20602 61.2088C0.690476 62.9138 0.690476 65.4836 2.20602 67.1886L4.97144 64.7305ZM4.97144 63.667L7.73685 66.1251L20.065 52.256L17.2996 49.7979L14.5341 47.3397L2.20602 61.2088L4.97144 63.667ZM17.2996 49.7979H20.9996V36.2002H17.2996H13.5996V49.7979H17.2996ZM17.2996 36.2002H20.9996C20.9996 32.0581 24.3576 28.7 28.4998 28.7V25V21.3C20.2707 21.3 13.5996 27.9712 13.5996 36.2002H17.2996ZM28.4998 25V28.7H45.0066V25V21.3H28.4998V25ZM45.0066 25L48.6333 24.267C48.3381 22.8066 48.1998 21.6154 48.1998 20.7079L44.4998 20.708L40.7998 20.7081C40.7998 22.2864 41.0305 24.0039 41.3799 25.733L45.0066 25ZM44.4998 20.708H48.1998C48.1998 16.3244 51.8182 12.698 56.4998 12.698V8.99805V5.29805C47.9264 5.29805 40.7998 12.0451 40.7998 20.708H44.4998Z" fill="url(#cline-light-g)"/><rect x="66.1001" y="49.8008" width="10.4" height="29.4" rx="5.2" fill="#0284C7"/><rect x="36.5" y="49.8008" width="10.4" height="29.4" rx="5.2" fill="#0284C7"/></svg>"##;

const SVG_ENGINE_PI_DARK: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="130 130 540 540"><path fill="#F09082" d="M165.29 165.29H517.36V400H400V282.65H165.29Z"/><path fill="#4D9ABF" d="M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z"/><path fill="#F1BE58" d="M517.36 400H634.72V634.72H517.36Z"/></svg>"##;

const SVG_ENGINE_PI_LIGHT: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="130 130 540 540"><path fill="#E87A6B" d="M165.29 165.29H517.36V400H400V282.65H165.29Z"/><path fill="#3D89AE" d="M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z"/><path fill="#E5AE42" d="M517.36 400H634.72V634.72H517.36Z"/></svg>"##;

/// Embedded monochrome VS Code Codicon, full-color OS, and 8-Engine brand SVG asset source
/// (zero runtime disk I/O).
pub struct AexusAssets;

impl AssetSource for AexusAssets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        let bytes: Option<&'static [u8]> = match path {
            // Monochrome Codicons
            icon::LAYOUT_SIDEBAR_LEFT => Some(SVG_LAYOUT_SIDEBAR_LEFT),
            icon::LAYOUT_SIDEBAR_LEFT_OFF => Some(SVG_LAYOUT_SIDEBAR_LEFT_OFF),
            icon::LAYOUT_PANEL => Some(SVG_LAYOUT_PANEL),
            icon::LAYOUT_PANEL_OFF => Some(SVG_LAYOUT_PANEL_OFF),
            icon::LAYOUT_SIDEBAR_RIGHT => Some(SVG_LAYOUT_SIDEBAR_RIGHT),
            icon::LAYOUT_SIDEBAR_RIGHT_OFF => Some(SVG_LAYOUT_SIDEBAR_RIGHT_OFF),
            icon::SUN => Some(SVG_SUN),
            icon::MOON => Some(SVG_MOON),
            icon::CLOUD => Some(SVG_CLOUD),
            icon::FILES => Some(SVG_FILES),
            icon::SEARCH => Some(SVG_SEARCH),
            icon::GIT_COMPARE => Some(SVG_GIT_COMPARE),
            icon::GIT_BRANCH => Some(SVG_GIT_BRANCH),
            icon::CHEVRON_RIGHT => Some(SVG_CHEVRON_RIGHT),
            icon::CHEVRON_DOWN => Some(SVG_CHEVRON_DOWN),
            icon::FOLDER => Some(SVG_FOLDER),
            icon::FOLDER_OPENED => Some(SVG_FOLDER_OPENED),
            icon::FOLDER_OPENED_BLUE => Some(SVG_FOLDER_OPENED_BLUE),
            icon::WORKSPACE_OPEN => Some(SVG_WORKSPACE_OPEN),
            icon::FILE_CODE => Some(SVG_FILE_CODE),
            icon::FILE => Some(SVG_FILE),
            icon::COLLAPSE_ALL => Some(SVG_COLLAPSE_ALL),
            icon::TERMINAL => Some(SVG_TERMINAL),
            icon::ADD => Some(SVG_ADD),
            icon::CLOSE => Some(SVG_CLOSE),
            icon::TRASH => Some(SVG_TRASH),
            icon::SPLIT_HORIZONTAL => Some(SVG_SPLIT_HORIZONTAL),
            icon::SEND => Some(SVG_SEND),
            icon::STOP_CIRCLE => Some(SVG_STOP_CIRCLE),
            icon::COPY => Some(SVG_COPY),
            icon::CHECK => Some(SVG_CHECK),
            icon::REFRESH => Some(SVG_REFRESH),
            icon::SPARK => Some(SVG_SPARK),
            icon::EDIT => Some(SVG_EDIT),
            icon::SERVER => Some(SVG_SERVER),
            icon::BROADCAST => Some(SVG_BROADCAST),
            icon::ELLIPSIS => Some(SVG_ELLIPSIS),
            icon::GO_TO_FILE => Some(SVG_GO_TO_FILE),
            icon::NEW_FILE => Some(SVG_NEW_FILE),
            icon::NEW_FOLDER => Some(SVG_NEW_FOLDER),
            icon::HISTORY => Some(SVG_HISTORY),
            icon::ARROW_LEFT => Some(SVG_ARROW_LEFT),
            icon::PIN => Some(SVG_PIN),
            icon::PINNED => Some(SVG_PINNED),
            icon::DISCARD => Some(SVG_DISCARD),
            icon::PLUS => Some(SVG_PLUS),
            icon::MINUS => Some(SVG_MINUS),
            icon::CASE_SENSITIVE => Some(SVG_CASE_SENSITIVE),
            icon::REGEX => Some(SVG_REGEX),
            icon::WHOLE_WORD => Some(SVG_WHOLE_WORD),
            icon::OS_MACOS => Some(SVG_OS_MACOS),
            icon::OS_WINDOWS => Some(SVG_OS_WINDOWS),
            icon::OS_LINUX => Some(SVG_OS_LINUX),

            // Full-Color OS Brand SVGs
            icon::OS_MACOS_DARK => Some(SVG_OS_MACOS_DARK),
            icon::OS_MACOS_LIGHT => Some(SVG_OS_MACOS_LIGHT),
            icon::OS_WINDOWS_COLOR => Some(SVG_OS_WINDOWS_COLOR),
            icon::OS_KALI_COLOR => Some(SVG_OS_KALI_COLOR),
            icon::OS_UBUNTU_COLOR => Some(SVG_OS_UBUNTU_COLOR),
            icon::OS_DEBIAN_COLOR => Some(SVG_OS_DEBIAN_COLOR),

            // Full-Color 8-Engine Brand SVGs
            icon::ENGINE_CLAUDE_DARK => Some(SVG_ENGINE_CLAUDE_DARK),
            icon::ENGINE_CLAUDE_LIGHT => Some(SVG_ENGINE_CLAUDE_LIGHT),
            icon::ENGINE_CODEX_DARK => Some(SVG_ENGINE_CODEX_DARK),
            icon::ENGINE_CODEX_LIGHT => Some(SVG_ENGINE_CODEX_LIGHT),
            icon::ENGINE_KILO_DARK => Some(SVG_ENGINE_KILO_DARK),
            icon::ENGINE_KILO_LIGHT => Some(SVG_ENGINE_KILO_LIGHT),
            icon::ENGINE_OPENCODE_DARK => Some(SVG_ENGINE_OPENCODE_DARK),
            icon::ENGINE_OPENCODE_LIGHT => Some(SVG_ENGINE_OPENCODE_LIGHT),
            icon::ENGINE_DSH_DARK => Some(SVG_ENGINE_DSH_DARK),
            icon::ENGINE_DSH_LIGHT => Some(SVG_ENGINE_DSH_LIGHT),
            icon::ENGINE_ANTIGRAVITY_DARK => Some(SVG_ENGINE_ANTIGRAVITY_DARK),
            icon::ENGINE_ANTIGRAVITY_LIGHT => Some(SVG_ENGINE_ANTIGRAVITY_LIGHT),
            icon::ENGINE_CLINE_DARK => Some(SVG_ENGINE_CLINE_DARK),
            icon::ENGINE_CLINE_LIGHT => Some(SVG_ENGINE_CLINE_LIGHT),
            icon::ENGINE_PI_DARK => Some(SVG_ENGINE_PI_DARK),
            icon::ENGINE_PI_LIGHT => Some(SVG_ENGINE_PI_LIGHT),

            _ => None,
        };
        Ok(bytes.map(Cow::Borrowed))
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        Ok(icon::ALL
            .iter()
            .filter(|p| p.starts_with(path))
            .map(|p| SharedString::from(*p))
            .collect())
    }
}

/// Renders a crisp monochrome SVG Codicon in any GPUI view.
///
/// Always configures `.path(...)`, `.size(px(size_px))`, `.flex_shrink_0()`, and `.text_color(color)`
/// to satisfy GPUI 0.2.2's monochrome alpha-mask SVG renderer.
pub fn codicon(path: &'static str, size_px: f32, color: impl Into<Hsla>) -> Svg {
    svg()
        .path(path)
        .size(px(size_px))
        .flex_shrink_0()
        .text_color(color)
}

/// Renders a full-color embedded SVG (supporting multi-color fills, strokes, and gradients)
/// using GPUI 0.2.2's verified `ImageSource::Resource(Resource::Embedded(...))` pipeline.
pub fn color_svg_icon(path: &'static str, size_px: f32) -> impl IntoElement {
    img(ImageSource::Resource(Resource::Embedded(
        SharedString::from(path),
    )))
    .size(px(size_px))
    .flex_shrink_0()
}

/// Resolves the full-color OS brand SVG asset path for `kind` and theme polarity (`is_dark`),
/// matching `legacy-electron-v1.1.0` (`Ubuntu | Linux -> OS_UBUNTU_COLOR`).
pub const fn os_icon_path(kind: OsIconKind, is_dark: bool) -> &'static str {
    match kind {
        OsIconKind::MacOs => {
            if is_dark {
                icon::OS_MACOS_DARK
            } else {
                icon::OS_MACOS_LIGHT
            }
        }
        OsIconKind::Windows => icon::OS_WINDOWS_COLOR,
        OsIconKind::Kali => icon::OS_KALI_COLOR,
        OsIconKind::Debian => icon::OS_DEBIAN_COLOR,
        OsIconKind::Ubuntu | OsIconKind::Linux => icon::OS_UBUNTU_COLOR,
    }
}

/// Resolves the full-color 8-Engine brand SVG asset path for `engine` and theme polarity (`is_dark`).
pub const fn engine_icon_path(engine: EngineKind, is_dark: bool) -> &'static str {
    match (engine, is_dark) {
        (EngineKind::Claude, true) => icon::ENGINE_CLAUDE_DARK,
        (EngineKind::Claude, false) => icon::ENGINE_CLAUDE_LIGHT,
        (EngineKind::Codex, true) => icon::ENGINE_CODEX_DARK,
        (EngineKind::Codex, false) => icon::ENGINE_CODEX_LIGHT,
        (EngineKind::Kilo, true) => icon::ENGINE_KILO_DARK,
        (EngineKind::Kilo, false) => icon::ENGINE_KILO_LIGHT,
        (EngineKind::Opencode, true) => icon::ENGINE_OPENCODE_DARK,
        (EngineKind::Opencode, false) => icon::ENGINE_OPENCODE_LIGHT,
        (EngineKind::Dsh, true) => icon::ENGINE_DSH_DARK,
        (EngineKind::Dsh, false) => icon::ENGINE_DSH_LIGHT,
        (EngineKind::Antigravity, true) => icon::ENGINE_ANTIGRAVITY_DARK,
        (EngineKind::Antigravity, false) => icon::ENGINE_ANTIGRAVITY_LIGHT,
        (EngineKind::Cline, true) => icon::ENGINE_CLINE_DARK,
        (EngineKind::Cline, false) => icon::ENGINE_CLINE_LIGHT,
        (EngineKind::Pi, true) => icon::ENGINE_PI_DARK,
        (EngineKind::Pi, false) => icon::ENGINE_PI_LIGHT,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_embedded_codicon_loads_and_has_valid_svg_dimensions() {
        let assets = AexusAssets;
        assert_eq!(
            icon::ALL.len(),
            icon::MONOCHROME.len() + icon::COLOR_OS.len() + icon::COLOR_ENGINES.len()
        );
        assert_eq!(icon::COLOR_OS.len(), 6);
        assert_eq!(icon::COLOR_ENGINES.len(), 16);

        let listed = assets.list("icons/").expect("list icons/");
        assert_eq!(listed.len(), icon::ALL.len());

        for &path in icon::ALL {
            let bytes = assets
                .load(path)
                .unwrap_or_else(|e| panic!("failed loading {path}: {e}"))
                .unwrap_or_else(|| panic!("missing embedded icon: {path}"));
            assert!(!bytes.is_empty(), "empty SVG payload for {path}");

            let svg_str = std::str::from_utf8(&bytes)
                .unwrap_or_else(|e| panic!("invalid UTF-8 in {path}: {e}"));
            assert!(
                svg_str.starts_with("<svg ") && svg_str.ends_with("</svg>"),
                "{path} must be a well-formed <svg>...</svg> document"
            );
            assert!(
                svg_str.contains("xmlns=\"http://www.w3.org/2000/svg\""),
                "{path} missing xmlns"
            );
            assert!(svg_str.contains("width="), "{path} missing width=");
            assert!(svg_str.contains("height="), "{path} missing height=");
            assert!(svg_str.contains("viewBox="), "{path} missing viewBox=");
        }

        for &path in icon::MONOCHROME {
            let bytes = assets.load(path).unwrap().unwrap();
            let svg_str = std::str::from_utf8(&bytes).unwrap();
            assert!(
                svg_str.contains("fill=\"black\"") || svg_str.contains("stroke=\"black\""),
                "{path} must declare opaque black fill or stroke for resvg alpha masking"
            );
        }

        for &path in icon::COLOR_OS.iter().chain(icon::COLOR_ENGINES.iter()) {
            let bytes = assets.load(path).unwrap().unwrap();
            let svg_str = std::str::from_utf8(&bytes).unwrap();
            assert!(
                svg_str.contains("width=\"32\"") && svg_str.contains("height=\"32\""),
                "{path} full-color SVG must declare width=\"32\" height=\"32\" for sharp 2x Retina rendering"
            );
        }

        for kind in [
            OsIconKind::MacOs,
            OsIconKind::Windows,
            OsIconKind::Kali,
            OsIconKind::Ubuntu,
            OsIconKind::Debian,
            OsIconKind::Linux,
        ] {
            for is_dark in [true, false] {
                let p = os_icon_path(kind, is_dark);
                assert!(
                    assets.load(p).unwrap().is_some(),
                    "os_icon_path({kind:?}, {is_dark}) -> {p} failed to load"
                );
            }
        }
        assert_eq!(os_icon_path(OsIconKind::Linux, true), icon::OS_UBUNTU_COLOR);

        for engine in EngineKind::ALL {
            for is_dark in [true, false] {
                let p = engine_icon_path(engine, is_dark);
                assert!(
                    assets.load(p).unwrap().is_some(),
                    "engine_icon_path({engine:?}, {is_dark}) -> {p} failed to load"
                );
            }
        }

        assert!(
            assets
                .load("icons/does-not-exist.svg")
                .expect("load unknown")
                .is_none()
        );
    }
}
