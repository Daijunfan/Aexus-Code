//! Embedded monochrome VS Code Codicon & OS silhouette SVG asset source for GPUI 0.2.2.
//!
//! All SVGs are compiled directly into the binary as `&'static [u8]` (zero runtime disk I/O),
//! declare explicit `xmlns`, `width`, `height`, and `viewBox`, and use opaque `black` fill/stroke
//! so GPUI's `resvg`/`usvg` alpha-mask rasterizer tints them cleanly via `.text_color(...)`.

use std::borrow::Cow;

use gpui::prelude::*;
use gpui::{AssetSource, Hsla, Result, SharedString, Svg, px, svg};

/// String asset path constants for every embedded monochrome SVG icon.
pub mod icon {
    // --- Layout / Chrome ---
    pub const LAYOUT_SIDEBAR_LEFT: &str = "icons/layout-sidebar-left.svg";
    pub const LAYOUT_SIDEBAR_LEFT_OFF: &str = "icons/layout-sidebar-left-off.svg";
    pub const LAYOUT_PANEL: &str = "icons/layout-panel.svg";
    pub const LAYOUT_PANEL_OFF: &str = "icons/layout-panel-off.svg";
    pub const LAYOUT_SIDEBAR_RIGHT: &str = "icons/layout-sidebar-right.svg";
    pub const LAYOUT_SIDEBAR_RIGHT_OFF: &str = "icons/layout-sidebar-right-off.svg";
    pub const SUN: &str = "icons/sun.svg";
    pub const MOON: &str = "icons/moon.svg";
    pub const CLOUD: &str = "icons/cloud.svg";

    // --- Activity / Explorer / Git ---
    pub const FILES: &str = "icons/files.svg";
    pub const SEARCH: &str = "icons/search.svg";
    pub const GIT_COMPARE: &str = "icons/git-compare.svg";
    pub const GIT_BRANCH: &str = "icons/git-branch.svg";
    pub const CHEVRON_RIGHT: &str = "icons/chevron-right.svg";
    pub const CHEVRON_DOWN: &str = "icons/chevron-down.svg";
    pub const FOLDER: &str = "icons/folder.svg";
    pub const FOLDER_OPENED: &str = "icons/folder-opened.svg";
    pub const FILE_CODE: &str = "icons/file-code.svg";
    pub const FILE: &str = "icons/file.svg";
    pub const COLLAPSE_ALL: &str = "icons/collapse-all.svg";

    // --- Terminal / Chat / Actions ---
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

    // --- OS Vector Silhouettes ---
    pub const OS_MACOS: &str = "icons/os-macos.svg";
    pub const OS_WINDOWS: &str = "icons/os-windows.svg";
    pub const OS_LINUX: &str = "icons/os-linux.svg";

    /// Complete registry of all embedded icon paths.
    pub const ALL: &[&str] = &[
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
        OS_MACOS,
        OS_WINDOWS,
        OS_LINUX,
    ];
}

// --- Inline Monochrome SVG Payloads ---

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

const SVG_OS_MACOS: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M11.6 8.4C11.6 6.8 12.9 6 13 5.9C12.2 4.8 11 4.6 10.6 4.6C9.6 4.5 8.6 5.2 8.1 5.2C7.6 5.2 6.8 4.6 5.9 4.6C4.8 4.6 3.7 5.3 3.1 6.3C1.9 8.4 2.8 11.5 4 13.2C4.6 14 5.3 15 6.2 14.9C7.1 14.9 7.4 14.3 8.5 14.3C9.6 14.3 9.9 14.9 10.8 14.9C11.8 14.9 12.4 14 13 13.2C13.7 12.2 13.9 11.2 14 11.2C13.9 11.1 11.6 10.3 11.6 8.4ZM9.9 3.4C10.4 2.8 10.7 2 10.6 1.1C9.9 1.1 9 1.6 8.5 2.2C8 2.7 7.6 3.6 7.8 4.4C8.6 4.5 9.4 4 9.9 3.4Z"/></svg>"#;

const SVG_OS_WINDOWS: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path d="M1.5 3.2L7.2 2.4V7.6H1.5V3.2ZM8 2.3L14.5 1.4V7.6H8V2.3ZM1.5 8.4H7.2V13.6L1.5 12.8V8.4ZM8 8.4H14.5V14.6L8 13.7V8.4Z"/></svg>"#;

const SVG_OS_LINUX: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="black"><path fill-rule="evenodd" clip-rule="evenodd" d="M8 1.5C6.1 1.5 5 3.1 5 5.2C5 6.3 5.2 7.2 4.4 8.3C3.5 9.5 3 10.9 3.6 12.2C4.1 13.3 5.1 13.8 6.2 14H4.8C4.3 14 4 14.3 4 14.7C4 15 4.3 15.2 4.8 15.2H7.4C7.7 15.2 7.9 15 7.9 14.7V14.2H8.1V14.7C8.1 15 8.3 15.2 8.6 15.2H11.2C11.7 15.2 12 15 12 14.7C12 14.3 11.7 14 11.2 14H9.8C10.9 13.8 11.9 13.3 12.4 12.2C13 10.9 12.5 9.5 11.6 8.3C10.8 7.2 11 6.3 11 5.2C11 3.1 9.9 1.5 8 1.5ZM6.9 4.5C7.2 4.5 7.5 4.8 7.5 5.1C7.5 5.4 7.2 5.7 6.9 5.7C6.6 5.7 6.3 5.4 6.3 5.1C6.3 4.8 6.6 4.5 6.9 4.5ZM9.1 4.5C9.4 4.5 9.7 4.8 9.7 5.1C9.7 5.4 9.4 5.7 9.1 5.7C8.8 5.7 8.5 5.4 8.5 5.1C8.5 4.8 8.8 4.5 9.1 4.5ZM8 6.2L9.2 7L8 7.6L6.8 7L8 6.2Z"/></svg>"#;

/// Embedded monochrome VS Code Codicon SVG asset source (zero runtime disk I/O).
pub struct AexusAssets;

impl AssetSource for AexusAssets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        let bytes: Option<&'static [u8]> = match path {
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
            icon::OS_MACOS => Some(SVG_OS_MACOS),
            icon::OS_WINDOWS => Some(SVG_OS_WINDOWS),
            icon::OS_LINUX => Some(SVG_OS_LINUX),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_embedded_codicon_loads_and_has_valid_svg_dimensions() {
        let assets = AexusAssets;
        assert_eq!(icon::ALL.len(), 38);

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
                svg_str.contains("xmlns=\"http://www.w3.org/2000/svg\""),
                "{path} missing xmlns"
            );
            assert!(svg_str.contains("width="), "{path} missing width=");
            assert!(svg_str.contains("height="), "{path} missing height=");
            assert!(svg_str.contains("viewBox="), "{path} missing viewBox=");
            assert!(
                svg_str.contains("fill=\"black\"") || svg_str.contains("stroke=\"black\""),
                "{path} must declare opaque black fill or stroke for resvg alpha masking"
            );
        }

        assert!(
            assets
                .load("icons/does-not-exist.svg")
                .expect("load unknown")
                .is_none()
        );
    }
}
