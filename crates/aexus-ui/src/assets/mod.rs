//! Embedded monochrome VS Code Codicon, full-color OS brand, 8-Engine brand, and LLM Vendor
//! SVG asset source for GPUI 0.2.2, plus shared VS Code hover tooltip chrome.
//!
//! All SVGs are compiled directly into the binary as `&'static [u8]` (zero runtime disk I/O):
//! - Monochrome Codicons declare explicit `xmlns`, `width="16"`, `height="16"`, `viewBox="0 0 16 16"`,
//!   and uniform filled `fill="black"` geometry so GPUI's `resvg`/`usvg` alpha-mask rasterizer tints
//!   them cleanly via [`codicon`].
//! - Full-color OS, 8-Engine, and LLM Vendor brand SVGs declare explicit `width="32" height="32"` so
//!   GPUI's `ImageAssetLoader` (`ScaleFactor(2.0)` -> 64×64 RGBA) caches sharp Retina multi-color
//!   logos and gradients once via [`color_svg_icon`] with zero per-frame allocation or re-parsing.

mod codicons;
mod engine_icons;
mod os_icons;
mod vendor_icons;

use std::borrow::Cow;
use std::sync::Arc;

use aexus_contract::EngineKind;
use aexus_design::{LlmVendorKind, OsIconKind, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyView, App, AssetSource, BoxShadow, Context, Hsla, ImageSource, Resource, Result,
    SharedString, Svg, Window, div, hsla, img, point, px, svg,
};

use crate::state::WorkbenchContext;
use crate::theme::{rgba_color, sp, ui_font};

/// String asset path constants for every embedded monochrome Codicon, full-color OS, Engine, and LLM SVG.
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
    pub const SETTINGS_GEAR: &str = "icons/settings-gear.svg";

    // --- Activity Bar / Explorer / Git (Monochrome) ---
    pub const FILES: &str = "icons/files.svg";
    pub const SEARCH: &str = "icons/search.svg";
    pub const SOURCE_CONTROL: &str = "icons/source-control.svg";
    pub const FOLDER_LIBRARY: &str = "icons/folder-library.svg";
    pub const GIT_COMPARE: &str = "icons/git-compare.svg";
    pub const GIT_BRANCH: &str = "icons/git-branch.svg";
    pub const CHEVRON_RIGHT: &str = "icons/chevron-right.svg";
    pub const CHEVRON_DOWN: &str = "icons/chevron-down.svg";
    pub const CHEVRON_UP: &str = "icons/chevron-up.svg";
    pub const FOLDER: &str = "icons/folder.svg";
    pub const FOLDER_OPENED: &str = "icons/folder-opened.svg";
    pub const WORKSPACE_OPEN: &str = "icons/workspace-open.svg";
    pub const FILE_CODE: &str = "icons/file-code.svg";
    pub const FILE: &str = "icons/file.svg";
    pub const FILE_GIT: &str = "icons/file-git.svg";
    pub const FILE_MARKDOWN: &str = "icons/file-markdown.svg";
    pub const FILE_IMAGE: &str = "icons/file-image.svg";
    pub const FILE_JSON: &str = "icons/file-json.svg";
    pub const FILE_CONFIG: &str = "icons/file-config.svg";
    pub const FILE_SHELL: &str = "icons/file-shell.svg";
    pub const FILE_RUST: &str = "icons/file-rust.svg";
    pub const FILE_SWIFT: &str = "icons/file-swift.svg";
    pub const FILE_TS: &str = "icons/file-ts.svg";
    pub const FILE_JS: &str = "icons/file-js.svg";
    pub const FILE_PYTHON: &str = "icons/file-python.svg";
    pub const FILE_GO: &str = "icons/file-go.svg";
    pub const FILE_C: &str = "icons/file-c.svg";
    pub const FILE_HTML: &str = "icons/file-html.svg";
    pub const FILE_CSS: &str = "icons/file-css.svg";
    pub const FILE_DOCKER: &str = "icons/file-docker.svg";
    pub const FILE_YAML: &str = "icons/file-yaml.svg";
    pub const FILE_SVG: &str = "icons/file-svg.svg";
    pub const FILE_LOCK: &str = "icons/file-lock.svg";
    pub const FILE_DEFAULT: &str = "icons/file-default.svg";
    pub const COLLAPSE_ALL: &str = "icons/collapse-all.svg";

    // --- Terminal / Session / Actions (Monochrome) ---
    pub const TERMINAL: &str = "icons/terminal.svg";
    pub const ADD: &str = "icons/add.svg";
    pub const CLOSE: &str = "icons/close.svg";
    pub const TRASH: &str = "icons/trash.svg";
    pub const SPLIT_HORIZONTAL: &str = "icons/split-horizontal.svg";
    pub const SPLIT_VERTICAL: &str = "icons/split-vertical.svg";
    pub const CLEAR_ALL: &str = "icons/clear-all.svg";
    pub const SEND: &str = "icons/send.svg";
    pub const COPY: &str = "icons/copy.svg";
    pub const CHECK: &str = "icons/check.svg";
    pub const REFRESH: &str = "icons/refresh.svg";
    pub const SPARK: &str = "icons/spark.svg";
    pub const SPARKLE: &str = "icons/sparkle.svg";
    pub const EDIT: &str = "icons/edit.svg";
    pub const SERVER: &str = "icons/server.svg";
    pub const BROADCAST: &str = "icons/broadcast.svg";
    pub const ELLIPSIS: &str = "icons/ellipsis.svg";
    pub const EYE: &str = "icons/eye.svg";
    pub const EYE_CLOSED: &str = "icons/eye-closed.svg";
    pub const HISTORY: &str = "icons/history.svg";
    pub const DEBUG_STOP: &str = "icons/debug-stop.svg";
    pub const DEBUG_RESTART: &str = "icons/debug-restart.svg";
    pub const INFO: &str = "icons/info.svg";
    pub const LIST_TREE: &str = "icons/list-tree.svg";
    pub const ARROW_SWAP: &str = "icons/arrow-swap.svg";
    pub const LINK_EXTERNAL: &str = "icons/link-external.svg";

    // --- Extended Codicons (Monochrome) ---
    pub const GO_TO_FILE: &str = "icons/go-to-file.svg";
    pub const NEW_FILE: &str = "icons/new-file.svg";
    pub const NEW_FOLDER: &str = "icons/new-folder.svg";
    pub const ARROW_LEFT: &str = "icons/arrow-left.svg";
    pub const ARROW_RIGHT: &str = "icons/arrow-right.svg";
    pub const ARROW_UP: &str = "icons/arrow-up.svg";
    pub const ARROW_DOWN: &str = "icons/arrow-down.svg";
    pub const COLOR_MODE: &str = "icons/color-mode.svg";
    pub const PIN: &str = "icons/pin.svg";
    pub const PINNED: &str = "icons/pinned.svg";
    pub const DISCARD: &str = "icons/discard.svg";
    pub const PLUS: &str = "icons/plus.svg";
    pub const MINUS: &str = "icons/minus.svg";
    pub const CASE_SENSITIVE: &str = "icons/case-sensitive.svg";
    pub const REGEX: &str = "icons/regex.svg";
    pub const WHOLE_WORD: &str = "icons/whole-word.svg";
    pub const REPLACE: &str = "icons/replace.svg";
    pub const REPLACE_ALL: &str = "icons/replace-all.svg";
    pub const ZOOM_IN: &str = "icons/zoom-in.svg";
    pub const ZOOM_OUT: &str = "icons/zoom-out.svg";
    pub const WARNING: &str = "icons/warning.svg";
    pub const ERROR: &str = "icons/error.svg";
    pub const BELL: &str = "icons/bell.svg";
    pub const LIST_FLAT: &str = "icons/list-flat.svg";
    pub const GRID_VIEW: &str = "icons/grid-view.svg";
    pub const REMOTE: &str = "icons/remote.svg";
    pub const FILTER: &str = "icons/filter.svg";
    pub const PULSE: &str = "icons/pulse.svg";
    pub const KEY: &str = "icons/key.svg";
    pub const PLUG: &str = "icons/plug.svg";
    pub const HOME: &str = "icons/home.svg";
    pub const TARGET: &str = "icons/target.svg";

    // --- Full-Color OS Brand SVGs (32x32) ---
    pub const OS_MACOS_DARK: &str = "icons/os-macos-dark.svg";
    pub const OS_MACOS_LIGHT: &str = "icons/os-macos-light.svg";
    pub const OS_WINDOWS_COLOR: &str = "icons/os-windows-color.svg";
    pub const OS_KALI_COLOR: &str = "icons/os-kali-color.svg";
    pub const OS_UBUNTU_COLOR: &str = "icons/os-ubuntu-color.svg";
    pub const OS_DEBIAN_COLOR: &str = "icons/os-debian-color.svg";
    pub const OS_ROCKY_COLOR: &str = "icons/os-rocky-color.svg";
    pub const OS_ARCH_COLOR: &str = "icons/os-arch-color.svg";
    pub const OS_ALPINE_COLOR: &str = "icons/os-alpine-color.svg";
    pub const OS_LINUX_COLOR: &str = "icons/os-linux-color.svg";

    // --- Full-Color 8-Engine Brand SVGs (Dark & Light, 32x32) ---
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

    // --- Empty Editor Watermark Letterpress SVGs (Dark & Light, 260x260) ---
    pub const LETTERPRESS_DARK: &str = "icons/letterpress-dark.svg";
    pub const LETTERPRESS_LIGHT: &str = "icons/letterpress-light.svg";

    // --- Full-Color LLM Vendor SVGs (32x32) ---
    pub const LLM_GEMINI_COLOR: &str = "icons/llm-gemini-color.svg";
    pub const LLM_QWEN_COLOR: &str = "icons/llm-qwen-color.svg";
    pub const LLM_KIMI_DARK: &str = "icons/llm-kimi-dark.svg";
    pub const LLM_KIMI_LIGHT: &str = "icons/llm-kimi-light.svg";
    pub const LLM_GLM_COLOR: &str = "icons/llm-glm-color.svg";
    pub const LLM_GROK_DARK: &str = "icons/llm-grok-dark.svg";
    pub const LLM_GROK_LIGHT: &str = "icons/llm-grok-light.svg";
    pub const LLM_META_COLOR: &str = "icons/llm-meta-color.svg";
    pub const LLM_MISTRAL_COLOR: &str = "icons/llm-mistral-color.svg";
    pub const LLM_MINIMAX_COLOR: &str = "icons/llm-minimax-color.svg";
    pub const LLM_GENERIC_COLOR: &str = "icons/llm-generic-color.svg";

    /// Registry of all monochrome alpha-mask Codicon SVGs.
    pub const MONOCHROME: &[&str] = &[
        LAYOUT_SIDEBAR_LEFT, LAYOUT_SIDEBAR_LEFT_OFF, LAYOUT_PANEL, LAYOUT_PANEL_OFF,
        LAYOUT_SIDEBAR_RIGHT, LAYOUT_SIDEBAR_RIGHT_OFF, SUN, MOON, CLOUD, SETTINGS_GEAR,
        FILES, SEARCH, SOURCE_CONTROL, FOLDER_LIBRARY, GIT_COMPARE, GIT_BRANCH,
        CHEVRON_RIGHT, CHEVRON_DOWN, CHEVRON_UP, FOLDER, FOLDER_OPENED, WORKSPACE_OPEN,
        FILE_CODE, FILE, FILE_GIT, FILE_MARKDOWN, FILE_IMAGE, FILE_JSON, FILE_CONFIG,
        FILE_SHELL, FILE_RUST, FILE_SWIFT, FILE_TS, FILE_JS, FILE_PYTHON, FILE_GO,
        FILE_C, FILE_HTML, FILE_CSS, FILE_DOCKER, FILE_YAML, FILE_SVG, FILE_LOCK,
        FILE_DEFAULT, COLLAPSE_ALL, TERMINAL, ADD, CLOSE, TRASH, SPLIT_HORIZONTAL,
        SPLIT_VERTICAL, CLEAR_ALL, SEND, COPY, CHECK, REFRESH, SPARK, SPARKLE, EDIT,
        SERVER, BROADCAST, ELLIPSIS, EYE, EYE_CLOSED, HISTORY, DEBUG_STOP, DEBUG_RESTART,
        INFO, LIST_TREE, ARROW_SWAP, LINK_EXTERNAL, GO_TO_FILE, NEW_FILE, NEW_FOLDER,
        ARROW_LEFT, ARROW_RIGHT, ARROW_UP, ARROW_DOWN, COLOR_MODE, PIN, PINNED, DISCARD,
        PLUS, MINUS, CASE_SENSITIVE, REGEX, WHOLE_WORD, REPLACE, REPLACE_ALL, ZOOM_IN,
        ZOOM_OUT, WARNING, ERROR, BELL, LIST_FLAT, GRID_VIEW, REMOTE, FILTER, PULSE,
        KEY, PLUG, HOME, TARGET,
    ];

    /// Registry of all full-color OS brand SVGs.
    pub const COLOR_OS: &[&str] = &[
        OS_MACOS_DARK, OS_MACOS_LIGHT, OS_WINDOWS_COLOR, OS_KALI_COLOR, OS_UBUNTU_COLOR,
        OS_DEBIAN_COLOR, OS_ROCKY_COLOR, OS_ARCH_COLOR, OS_ALPINE_COLOR, OS_LINUX_COLOR,
    ];

    /// Registry of all engine brand images (including theme variants).
    pub const COLOR_ENGINES: &[&str] = &[
        ENGINE_CLAUDE_DARK, ENGINE_CLAUDE_LIGHT, ENGINE_CODEX_DARK, ENGINE_CODEX_LIGHT,
        ENGINE_KILO_DARK, ENGINE_KILO_LIGHT, ENGINE_OPENCODE_DARK, ENGINE_OPENCODE_LIGHT,
        ENGINE_DSH_DARK, ENGINE_DSH_LIGHT, ENGINE_ANTIGRAVITY_DARK, ENGINE_ANTIGRAVITY_LIGHT,
        ENGINE_CLINE_DARK, ENGINE_CLINE_LIGHT, ENGINE_PI_DARK, ENGINE_PI_LIGHT,
    ];

    /// Registry of empty-editor watermark letterpress SVGs (260x260).
    pub const LETTERPRESS: &[&str] = &[LETTERPRESS_DARK, LETTERPRESS_LIGHT];

    /// Registry of full-color LLM Vendor SVGs.
    pub const COLOR_VENDORS: &[&str] = &[
        LLM_GEMINI_COLOR, LLM_QWEN_COLOR, LLM_KIMI_DARK, LLM_KIMI_LIGHT, LLM_GLM_COLOR,
        LLM_GROK_DARK, LLM_GROK_LIGHT, LLM_META_COLOR, LLM_MISTRAL_COLOR, LLM_MINIMAX_COLOR,
        LLM_GENERIC_COLOR,
    ];

    /// Complete registry of all embedded icon paths.
    pub const ALL: &[&str] = &[
        LAYOUT_SIDEBAR_LEFT, LAYOUT_SIDEBAR_LEFT_OFF, LAYOUT_PANEL, LAYOUT_PANEL_OFF,
        LAYOUT_SIDEBAR_RIGHT, LAYOUT_SIDEBAR_RIGHT_OFF, SUN, MOON, CLOUD, SETTINGS_GEAR,
        FILES, SEARCH, SOURCE_CONTROL, FOLDER_LIBRARY, GIT_COMPARE, GIT_BRANCH,
        CHEVRON_RIGHT, CHEVRON_DOWN, CHEVRON_UP, FOLDER, FOLDER_OPENED, WORKSPACE_OPEN,
        FILE_CODE, FILE, FILE_GIT, FILE_MARKDOWN, FILE_IMAGE, FILE_JSON, FILE_CONFIG,
        FILE_SHELL, FILE_RUST, FILE_SWIFT, FILE_TS, FILE_JS, FILE_PYTHON, FILE_GO,
        FILE_C, FILE_HTML, FILE_CSS, FILE_DOCKER, FILE_YAML, FILE_SVG, FILE_LOCK,
        FILE_DEFAULT, COLLAPSE_ALL, TERMINAL, ADD, CLOSE, TRASH, SPLIT_HORIZONTAL,
        SPLIT_VERTICAL, CLEAR_ALL, SEND, COPY, CHECK, REFRESH, SPARK, SPARKLE, EDIT,
        SERVER, BROADCAST, ELLIPSIS, EYE, EYE_CLOSED, HISTORY, DEBUG_STOP, DEBUG_RESTART,
        INFO, LIST_TREE, ARROW_SWAP, LINK_EXTERNAL, GO_TO_FILE, NEW_FILE, NEW_FOLDER,
        ARROW_LEFT, ARROW_RIGHT, ARROW_UP, ARROW_DOWN, COLOR_MODE, PIN, PINNED, DISCARD,
        PLUS, MINUS, CASE_SENSITIVE, REGEX, WHOLE_WORD, REPLACE, REPLACE_ALL, ZOOM_IN,
        ZOOM_OUT, WARNING, ERROR, BELL, LIST_FLAT, GRID_VIEW, REMOTE, FILTER, PULSE,
        KEY, PLUG, HOME, TARGET,
        OS_MACOS_DARK, OS_MACOS_LIGHT, OS_WINDOWS_COLOR, OS_KALI_COLOR, OS_UBUNTU_COLOR,
        OS_DEBIAN_COLOR, OS_ROCKY_COLOR, OS_ARCH_COLOR, OS_ALPINE_COLOR, OS_LINUX_COLOR,
        ENGINE_CLAUDE_DARK, ENGINE_CLAUDE_LIGHT, ENGINE_CODEX_DARK, ENGINE_CODEX_LIGHT,
        ENGINE_KILO_DARK, ENGINE_KILO_LIGHT, ENGINE_OPENCODE_DARK, ENGINE_OPENCODE_LIGHT,
        ENGINE_DSH_DARK, ENGINE_DSH_LIGHT, ENGINE_ANTIGRAVITY_DARK, ENGINE_ANTIGRAVITY_LIGHT,
        ENGINE_CLINE_DARK, ENGINE_CLINE_LIGHT, ENGINE_PI_DARK, ENGINE_PI_LIGHT,
        LETTERPRESS_DARK, LETTERPRESS_LIGHT, LLM_GEMINI_COLOR, LLM_QWEN_COLOR,
        LLM_KIMI_DARK, LLM_KIMI_LIGHT, LLM_GLM_COLOR, LLM_GROK_DARK, LLM_GROK_LIGHT,
        LLM_META_COLOR, LLM_MISTRAL_COLOR, LLM_MINIMAX_COLOR, LLM_GENERIC_COLOR,
    ];
}

/// Zero-I/O embedded GPUI `AssetSource` serving all monochrome Codicons, full-color OS icons,
/// full-color 8-Engine icons, Letterpress watermarks, and LLM Vendor icons.
#[derive(Default, Clone, Copy, Debug)]
pub struct AexusAssets;

impl AssetSource for AexusAssets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        let bytes = codicons::load(path)
            .or_else(|| os_icons::load(path))
            .or_else(|| engine_icons::load(path))
            .or_else(|| vendor_icons::load(path));
        Ok(bytes.map(Cow::Borrowed))
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        Ok(icon::ALL
            .iter()
            .filter(|p| p.starts_with(path))
            .map(|p| SharedString::new_static(p))
            .collect())
    }
}

/// Renders a crisp monochrome SVG Codicon in any GPUI view, scaling smoothly with UI zoom (`sp`).
#[inline]
pub fn codicon(path: &'static str, size_px: f32, color: impl Into<Hsla>) -> Svg {
    svg()
        .path(path)
        .size(sp(size_px))
        .flex_shrink_0()
        .text_color(color)
}

/// Renders a full-color embedded SVG using GPUI 0.2.2's cached `Resource::Embedded` pipeline
/// with zero heap allocation (`SharedString::new_static`) and automatic Retina scaling.
#[inline]
pub fn color_svg_icon(path: &'static str, size_px: f32) -> impl IntoElement {
    img(ImageSource::Resource(Resource::Embedded(
        SharedString::new_static(path),
    )))
    .size(sp(size_px))
    .flex_shrink_0()
}

/// Resolves the full-color OS brand SVG asset path for `kind` and theme polarity (`is_dark`).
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
        OsIconKind::Rocky => icon::OS_ROCKY_COLOR,
        OsIconKind::Arch => icon::OS_ARCH_COLOR,
        OsIconKind::Alpine => icon::OS_ALPINE_COLOR,
        OsIconKind::Ubuntu => icon::OS_UBUNTU_COLOR,
        OsIconKind::Linux => icon::OS_LINUX_COLOR,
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

/// Resolves the full-color LLM Vendor SVG asset path for `vendor` and theme polarity (`is_dark`).
pub const fn llm_vendor_icon_path(vendor: LlmVendorKind, is_dark: bool) -> &'static str {
    match (vendor, is_dark) {
        (LlmVendorKind::OpenAi, _) => engine_icon_path(EngineKind::Codex, is_dark),
        (LlmVendorKind::Anthropic, true) => icon::ENGINE_CLAUDE_DARK,
        (LlmVendorKind::Anthropic, false) => icon::ENGINE_CLAUDE_LIGHT,
        (LlmVendorKind::DeepSeek, true) => icon::ENGINE_DSH_DARK,
        (LlmVendorKind::DeepSeek, false) => icon::ENGINE_DSH_LIGHT,
        (LlmVendorKind::Gemini, _) => icon::LLM_GEMINI_COLOR,
        (LlmVendorKind::Qwen, _) => icon::LLM_QWEN_COLOR,
        (LlmVendorKind::Kimi, true) => icon::LLM_KIMI_DARK,
        (LlmVendorKind::Kimi, false) => icon::LLM_KIMI_LIGHT,
        (LlmVendorKind::Glm, _) => icon::LLM_GLM_COLOR,
        (LlmVendorKind::Grok, true) => icon::LLM_GROK_DARK,
        (LlmVendorKind::Grok, false) => icon::LLM_GROK_LIGHT,
        (LlmVendorKind::Meta, _) => icon::LLM_META_COLOR,
        (LlmVendorKind::Mistral, _) => icon::LLM_MISTRAL_COLOR,
        (LlmVendorKind::MiniMax, _) => icon::LLM_MINIMAX_COLOR,
        (LlmVendorKind::Generic, _) => icon::LLM_GENERIC_COLOR,
    }
}

/// Unified native VS Code hover tooltip view (`menu_bg`, `1px menu_border`, `4px` radius,
/// `12px` text, optional shortcut keycap badge).
///
/// Offsets slightly below the cursor so tooltips never cover tab labels or trigger text, and
/// reads live `ctx.theme()` on every render when created via [`chrome_tooltip_live`].
pub struct ChromeTooltipView {
    label: SharedString,
    shortcut: Option<SharedString>,
    theme: ThemeTokens,
    ctx: Option<Arc<WorkbenchContext>>,
}

impl ChromeTooltipView {
    pub fn new(
        label: impl Into<SharedString>,
        shortcut: Option<SharedString>,
        theme: ThemeTokens,
    ) -> Self {
        Self {
            label: label.into(),
            shortcut,
            theme,
            ctx: None,
        }
    }

    pub fn new_live(
        label: impl Into<SharedString>,
        shortcut: Option<SharedString>,
        ctx: Arc<WorkbenchContext>,
    ) -> Self {
        let theme = ctx.theme();
        Self {
            label: label.into(),
            shortcut,
            theme,
            ctx: Some(ctx),
        }
    }
}

impl Render for ChromeTooltipView {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(ref ctx) = self.ctx
            && (ctx.occlusion.is_occluded() || ctx.workbench_overlay().is_some())
        {
            return div().into_any_element();
        }
        let t = self.ctx.as_ref().map(|c| c.theme()).unwrap_or(self.theme);
        let is_dark = t.appearance.is_dark();
        let mut row = div()
            .font(ui_font())
            .px(sp(8.0))
            .py(sp(4.0))
            .rounded(px(4.0))
            .bg(rgba_color(t.menu_bg))
            .border_1()
            .border_color(rgba_color(t.menu_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.36 } else { 0.16 }),
                offset: point(px(0.0), px(2.0)),
                blur_radius: px(8.0),
                spread_radius: px(0.0),
            }])
            .flex()
            .items_center()
            .gap(sp(6.0))
            .text_size(sp(12.0))
            .text_color(rgba_color(t.text_primary))
            .child(self.label.clone());

        if let Some(kbd) = &self.shortcut
            && !kbd.is_empty()
        {
            row = row.child(
                div()
                    .px(sp(4.0))
                    .py(sp(0.5))
                    .rounded(px(2.0))
                    .bg(rgba_color(t.kbd_bg))
                    .border_1()
                    .border_color(rgba_color(t.kbd_border))
                    .text_size(sp(10.5))
                    .text_color(rgba_color(t.text_muted))
                    .child(kbd.clone()),
            );
        }

        // Offset tooltip cleanly below the cursor so tab titles and toolbar controls remain readable.
        div()
            .pt(px(18.0))
            .pl(px(10.0))
            .pr(px(4.0))
            .pb(px(4.0))
            .child(row)
            .into_any_element()
    }
}

/// Builds a GPUI `.tooltip(...)` closure rendering the single unified native VS Code hover tooltip.
pub fn chrome_tooltip(
    label: impl Into<SharedString>,
    shortcut: Option<String>,
    theme: ThemeTokens,
) -> impl Fn(&mut Window, &mut App) -> AnyView + 'static {
    let label_shared: SharedString = label.into();
    let shortcut_shared: Option<SharedString> = shortcut.map(SharedString::from);
    move |_window, cx| {
        cx.new(|_cx| ChromeTooltipView::new(label_shared.clone(), shortcut_shared.clone(), theme))
            .into()
    }
}

/// Builds a live-themed GPUI `.tooltip(...)` closure that reads `ctx.theme()` dynamically at
/// render time (never caching stale Dark/Light theme tokens across theme switches).
pub fn chrome_tooltip_live(
    label: impl Into<String>,
    shortcut: Option<String>,
    ctx: Arc<WorkbenchContext>,
) -> impl Fn(&mut Window, &mut App) -> AnyView + 'static {
    let label_shared: SharedString = label.into().into();
    let shortcut_shared: Option<SharedString> = shortcut.map(SharedString::from);
    move |_window, cx| {
        let ctx_ref = Arc::clone(&ctx);
        cx.new(|_cx| {
            ChromeTooltipView::new_live(label_shared.clone(), shortcut_shared.clone(), ctx_ref)
        })
        .into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_embedded_codicon_and_brand_svg_loads_and_validates() {
        let assets = AexusAssets;
        assert_eq!(
            icon::ALL.len(),
            icon::MONOCHROME.len()
                + icon::COLOR_OS.len()
                + icon::COLOR_ENGINES.len()
                + icon::LETTERPRESS.len()
                + icon::COLOR_VENDORS.len()
        );
        assert_eq!(icon::COLOR_OS.len(), 10);
        assert_eq!(icon::COLOR_ENGINES.len(), 16);

        let listed = assets.list("icons/").expect("list icons/");
        assert_eq!(listed.len(), icon::ALL.len());

        for &path in icon::ALL {
            let bytes = assets
                .load(path)
                .unwrap_or_else(|e| panic!("failed loading {path}: {e}"))
                .unwrap_or_else(|| panic!("missing embedded icon: {path}"));
            assert!(!bytes.is_empty(), "empty icon payload for {path}");
            let svg_str = std::str::from_utf8(&bytes)
                .unwrap_or_else(|e| panic!("invalid UTF-8 in {path}: {e}"));
            let svg_str = svg_str.trim();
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
                svg_str.contains("fill=\"black\"") && !svg_str.contains("stroke="),
                "{path} must use uniform filled black paths (VIS-11, zero strokes)"
            );
        }

        for &path in icon::LETTERPRESS {
            let bytes = assets.load(path).unwrap().unwrap();
            let svg_str = std::str::from_utf8(&bytes).unwrap();
            assert!(
                svg_str.contains("width=\"260\"") && svg_str.contains("height=\"260\""),
                "{path} letterpress SVG must declare width=\"260\" height=\"260\""
            );
        }

        for &path in icon::COLOR_OS
            .iter()
            .chain(icon::COLOR_ENGINES.iter())
            .chain(icon::COLOR_VENDORS.iter())
        {
            let bytes = assets.load(path).unwrap().unwrap();
            let svg_str = std::str::from_utf8(&bytes).unwrap();
            assert!(
                svg_str.contains("width=\"32\"") && svg_str.contains("height=\"32\""),
                "{path} full-color SVG must declare width=\"32\" height=\"32\" for sharp 2x Retina rendering"
            );
        }

        for kind in OsIconKind::ALL {
            for is_dark in [true, false] {
                let p = os_icon_path(kind, is_dark);
                assert!(
                    assets.load(p).unwrap().is_some(),
                    "os_icon_path({kind:?}, {is_dark}) -> {p} failed to load"
                );
            }
        }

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
