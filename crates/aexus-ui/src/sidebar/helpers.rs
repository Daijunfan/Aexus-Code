//! Shared types, drag ghosts, bounds recording, Git decoration helpers, selected-row WCAG
//! contrast tokens, VS Code badge primitives, and safe local/remote path utilities for `sidebar/`.

use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use aexus_contract::{
    ActiveSessionActivity, FileEntry, GitFileStatus, HostId, SessionId, SessionSummary,
    WorkspaceId,
};
use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, Bounds, ClickEvent, Context, Div, FontWeight, MouseButton, Pixels, Render,
    SharedString, Stateful, Window, canvas, div, px,
};

use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::state::{UiBoundsRegistry, WorkbenchContext};
use crate::theme::{ICON_ROW_PX, hsla_color, rgba_color, sp, ui_font};
use crate::ui_utils::file_icon_spec;

/// Current epoch milliseconds used for 1Hz breathing indicator phase calculation.
#[inline]
pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Discrete ~900ms breathing phase (`true` / `false`) for live `Running` session indicators.
#[inline]
pub fn live_breathing_phase_on() -> bool {
    ((now_epoch_ms() / 900) & 1) == 0
}

/// Extracts a normalized external session identifier (either `summary.external_session_id` or the
/// trailing segment of `"ext:<engine>:<id>"` / `"ext:<host>:<engine>:<id>"`) for deduplication.
pub fn extract_external_key_from_id(
    session_id: &SessionId,
    explicit_ext: Option<&str>,
) -> Option<String> {
    if let Some(ext) = explicit_ext.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(ext.to_owned());
    }
    session_id.as_str().strip_prefix("ext:").and_then(|rest| {
        let mut parts = rest.splitn(3, ':');
        let _first = parts.next()?;
        let second = parts.next()?;
        let raw = match parts.next() {
            Some(third) => third,
            None => second,
        };
        let trimmed = raw.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    })
}

/// High-contrast foreground palette for selected sidebar rows (`#04395E` Dark / `#0060C0` Light),
/// guaranteeing >= 4.5:1 WCAG contrast across titles, subtitles, Git badges, status labels, CTX%, and icons.
#[derive(Copy, Clone, Debug)]
#[allow(dead_code)]
pub struct SidebarSelectedColors {
    pub primary_fg: ColorRgba,
    pub secondary_fg: ColorRgba,
    pub highlight_fg: ColorRgba,
    pub running_fg: ColorRgba,
    pub waiting_fg: ColorRgba,
    pub error_fg: ColorRgba,
    pub icon_fg: ColorRgba,
    pub use_dark_brand_icon: bool,
    pub on_deep_selection: bool,
}

impl SidebarSelectedColors {
    #[inline]
    pub fn resolve(selected: bool, panel_focused: bool, is_dark: bool) -> Option<Self> {
        if !selected {
            return None;
        }
        let tokens = if is_dark {
            ThemeTokens::dark()
        } else {
            ThemeTokens::light()
        };
        let raw_sel_bg = if panel_focused {
            tokens.list_active_selection_bg
        } else {
            tokens.list_inactive_selection_bg
        };
        let sel_bg = raw_sel_bg.blend_over(tokens.sidebar_bg);
        if sel_bg.relative_luminance() < 0.25 {
            let hl = if is_dark {
                ColorRgba::from_rgb(0x75BEFF).ensure_min_contrast(sel_bg, 4.6)
            } else {
                ColorRgba::from_rgb(0xFFFFFF)
            };
            Some(Self {
                primary_fg: ColorRgba::from_rgb(0xFFFFFF),
                secondary_fg: ColorRgba::from_rgba(255, 255, 255, 209), // rgba(255,255,255,0.82)
                highlight_fg: hl,
                running_fg: hl,
                waiting_fg: ColorRgba::from_rgb(0xFFCC66).ensure_min_contrast(sel_bg, 4.6),
                error_fg: ColorRgba::from_rgb(0xFF8E8E).ensure_min_contrast(sel_bg, 4.6),
                icon_fg: ColorRgba::from_rgb(0xFFFFFF),
                use_dark_brand_icon: true,
                on_deep_selection: true,
            })
        } else {
            let primary = if panel_focused {
                tokens.list_active_selection_fg.ensure_min_contrast(sel_bg, 7.0)
            } else {
                ColorRgba::from_rgb(0x1F1F1F).ensure_min_contrast(sel_bg, 7.0)
            };
            let accent_blue = ColorRgba::from_rgb(0x005FB8).ensure_min_contrast(sel_bg, 4.6);
            Some(Self {
                primary_fg: primary,
                secondary_fg: ColorRgba::from_rgb(0x454545).ensure_min_contrast(sel_bg, 4.8),
                highlight_fg: accent_blue,
                running_fg: accent_blue,
                waiting_fg: ColorRgba::from_rgb(0x8A5300).ensure_min_contrast(sel_bg, 4.6),
                error_fg: ColorRgba::from_rgb(0xA80000).ensure_min_contrast(sel_bg, 4.6),
                icon_fg: ColorRgba::from_rgb(0x1F1F1F).ensure_min_contrast(sel_bg, 7.0),
                use_dark_brand_icon: false,
                on_deep_selection: false,
            })
        }
    }
}

/// Official VS Code solid count/tag badge (`>= 11.0px`, integer geometry, >= 5.5:1 contrast:
/// Dark `#616161` + `#F8F8F8`, Light `#C4C4C4` + `#3B3B3B`).
pub fn render_vscode_badge(
    label: impl Into<SharedString>,
    is_dark: bool,
    on_deep_selection: bool,
) -> Div {
    let (bg, fg) = if on_deep_selection {
        if is_dark {
            (ColorRgba::from_rgb(0x4A6A8A), ColorRgba::from_rgb(0xFFFFFF))
        } else {
            (ColorRgba::from_rgb(0xFFFFFF), ColorRgba::from_rgb(0x005FB8))
        }
    } else if is_dark {
        (ColorRgba::from_rgb(0x616161), ColorRgba::from_rgb(0xF8F8F8))
    } else {
        (ColorRgba::from_rgb(0xC4C4C4), ColorRgba::from_rgb(0x3B3B3B))
    };

    div()
        .flex_shrink_0()
        .h(sp(18.0))
        .min_w(sp(18.0))
        .px(sp(6.0))
        .rounded(px(9.0))
        .bg(rgba_color(bg))
        .flex()
        .items_center()
        .justify_center()
        .whitespace_nowrap()
        .text_size(sp(11.0))
        .font_weight(FontWeight::MEDIUM)
        .text_color(rgba_color(fg))
        .child(label.into())
}

/// Crisp integer-pixel status indicator with a 1Hz breathing halo when `is_running` is `true`
/// and automatic high-contrast color adaptation on deep blue selected rows.
pub fn render_live_status_indicator(
    base_color: ColorRgba,
    is_running: bool,
    pulse_on: bool,
    sel_colors: Option<SidebarSelectedColors>,
    is_dark: bool,
) -> AnyElement {
    let core_col = if let Some(sel) = sel_colors
        && sel.on_deep_selection
    {
        if is_running {
            ColorRgba::from_rgb(0xFFFFFF)
        } else {
            ColorRgba::from_rgba(255, 255, 255, 230)
        }
    } else {
        base_color
    };
    let _ = is_dark;

    if is_running {
        let halo_alpha = if pulse_on { 76 } else { 28 };
        let halo_col = ColorRgba::from_rgba(core_col.r(), core_col.g(), core_col.b(), halo_alpha);
        div()
            .size(sp(10.0))
            .rounded_full()
            .flex_shrink_0()
            .bg(rgba_color(halo_col))
            .flex()
            .items_center()
            .justify_center()
            .child(
                div()
                    .size(sp(6.0))
                    .rounded_full()
                    .bg(rgba_color(core_col)),
            )
            .into_any_element()
    } else {
        div()
            .size(sp(6.0))
            .rounded_full()
            .flex_shrink_0()
            .bg(rgba_color(core_col))
            .into_any_element()
    }
}

/// Anchored popover state for the prominent `+ Add Project` button (Local Folder / Remote SSH).
#[derive(Clone, Debug)]
pub struct AddProjectMenuState {
    pub anchor_y: f32,
}

/// 8-engine chooser popover for launching a new Native Coding Agent PTY Tab in a project/worktree.
#[derive(Clone, Debug)]
pub struct EnginePickerPopoverState {
    pub workspace_id: Option<WorkspaceId>,
    pub host: HostId,
    pub cwd: String,
    pub title: String,
    pub anchor_x: f32,
    pub anchor_y: f32,
}

/// Active context menu target rendered via unified `components::render_context_menu`.
#[derive(Clone, Debug)]
pub struct SidebarContextMenu {
    pub anchor_x: f32,
    pub anchor_y: f32,
    pub target: SidebarMenuTarget,
}

#[derive(Clone, Debug)]
pub enum SidebarMenuTarget {
    ExplorerEntry {
        ws_id: WorkspaceId,
        ws_root: PathBuf,
        rel_path: String,
        full_path: PathBuf,
        name: String,
        is_dir: bool,
        is_remote: bool,
    },
    ExplorerWorkspace {
        ws_id: WorkspaceId,
        ws_name: String,
        ws_root: PathBuf,
        is_remote: bool,
    },
    ExplorerHeaderMore,
    OpenEditor {
        doc_id: aexus_contract::DocumentId,
        path: String,
        is_local: bool,
        is_preview: bool,
    },
    ScmHeaderMore,
    ScmFile {
        repo_root: PathBuf,
        rel_path: String,
        staged: bool,
        untracked: bool,
    },
    AdeHeaderMore,
    AdeProject {
        ws_id: WorkspaceId,
        ws_name: String,
        host: HostId,
        root_path: String,
        hidden_wt_count: usize,
    },
    AdeSession {
        session: Box<SessionSummary>,
        workspace_id: WorkspaceId,
        is_active: bool,
    },
    AdeSessionsBatch {
        session_ids: Vec<SessionId>,
        workspace_id: Option<WorkspaceId>,
    },
    AdeWorktree {
        ws_id: WorkspaceId,
        repo_root: PathBuf,
        wt_path: String,
        branch_label: String,
    },
}

/// Active confirmation dialog rendered via unified `components::render_confirm_modal`.
#[derive(Clone, Debug)]
pub enum SidebarConfirmModal {
    DeleteExplorerPath {
        ws_id: WorkspaceId,
        full_path: PathBuf,
        name: String,
        is_dir: bool,
    },
    DeleteWorktree {
        repo_root: PathBuf,
        wt_path: String,
        label: String,
    },
    DiscardScmSingle {
        repo_root: PathBuf,
        rel_path: String,
        untracked: bool,
    },
    DiscardScmAll {
        repo_root: PathBuf,
        change_count: usize,
        has_untracked: bool,
    },
    DeleteSessionsBatch {
        session_ids: Vec<SessionId>,
    },
}

/// Drag payload for reordering workspace folders in Explorer or ADE Projects.
#[derive(Clone, Debug)]
pub struct DragWorkspaceItem {
    pub ws_id: WorkspaceId,
    pub label: String,
}

/// Drag payload for reordering or moving one or more ADE sessions.
#[derive(Clone, Debug)]
pub struct DragAdeSessionItem {
    pub session_ids: Vec<SessionId>,
    pub source_workspace_id: Option<WorkspaceId>,
    pub label: String,
}

/// Compact drag ghost rendered while dragging an Explorer file or folder.
pub struct DragFileGhost {
    pub label: SharedString,
    pub is_dir: bool,
    pub theme: ThemeTokens,
}

impl Render for DragFileGhost {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        let is_dark = t.appearance.is_dark();
        let (ic_path, ic_col) = if self.is_dir {
            (icon::FOLDER, t.text_muted)
        } else {
            file_icon_spec(self.label.as_ref(), is_dark)
        };
        div()
            .px(sp(8.0))
            .py(sp(4.0))
            .rounded(px(4.0))
            .bg(rgba_color(t.menu_bg))
            .border_1()
            .border_color(rgba_color(t.border_focus))
            .font(ui_font())
            .flex()
            .items_center()
            .gap(sp(6.0))
            .text_size(sp(12.0))
            .font_weight(FontWeight::MEDIUM)
            .text_color(rgba_color(t.text_strong))
            .child(codicon(ic_path, ICON_ROW_PX, hsla_color(ic_col)))
            .child(self.label.clone())
    }
}

/// Compact drag ghost for workspace or session drag-and-drop.
pub struct DragReorderGhost {
    pub label: SharedString,
    pub icon_path: &'static str,
    pub theme: ThemeTokens,
}

impl Render for DragReorderGhost {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        div()
            .px(sp(8.0))
            .py(sp(4.0))
            .rounded(px(4.0))
            .bg(rgba_color(t.menu_bg))
            .border_1()
            .border_color(rgba_color(t.border_focus))
            .font(ui_font())
            .flex()
            .items_center()
            .gap(sp(6.0))
            .text_size(sp(12.0))
            .font_weight(FontWeight::MEDIUM)
            .text_color(rgba_color(t.text_strong))
            .child(codicon(
                self.icon_path,
                ICON_ROW_PX,
                hsla_color(t.text_muted),
            ))
            .child(self.label.clone())
    }
}

/// Non-interactive transparent `canvas` overlay that records exact GPUI logical bounds
/// into `UiBoundsRegistry` for `--visual-harness` inspection without intercepting mouse events.
pub fn bounds_canvas(registry: UiBoundsRegistry, selector: impl Into<String>) -> AnyElement {
    let key = selector.into();
    canvas(
        move |bounds: Bounds<Pixels>, _, _| {
            registry.record_bounds(key.clone(), bounds);
        },
        |_, _, _, _| {},
    )
    .absolute()
    .inset_0()
    .into_any_element()
}

/// Crisp `4px`-rounded monochrome Codicon button using live-themed `chrome_tooltip_live`
/// (suppressed while any menu/popover/overlay is open) and stopping propagation on BOTH
/// `on_mouse_down` and `on_click` so row click handlers never misfire (`C-4`, `C-9`).
#[allow(clippy::too_many_arguments)]
pub fn live_icon_button(
    id: impl Into<SharedString>,
    icon_path: &'static str,
    icon_size_px: f32,
    box_size_px: f32,
    color: ColorRgba,
    tooltip_label: impl Into<String>,
    shortcut: Option<String>,
    theme: &ThemeTokens,
    ctx: &Arc<WorkbenchContext>,
    suppress_tooltip: bool,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let id_str: SharedString = id.into();
    let selector = id_str.to_string();
    let hover_bg = rgba_color(theme.toolbar_hover_bg);
    let active_bg = rgba_color(theme.toolbar_active_bg);
    let tip_text: String = tooltip_label.into();
    let ctx_tip = Arc::clone(ctx);

    div()
        .id(id_str)
        .debug_selector(move || selector.clone())
        .size(sp(box_size_px))
        .rounded(px(4.0))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .when(!suppress_tooltip, move |el| {
            el.tooltip(chrome_tooltip_live(tip_text, shortcut, ctx_tip))
        })
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |ev, window, cx| {
            cx.stop_propagation();
            on_click(ev, window, cx);
        })
        .child(codicon(icon_path, icon_size_px, hsla_color(color)))
}

/// Maps live `(ActiveSessionActivity, Option<i32>)` to VS Code / ADE status dot color token.
/// Clean exits (`Exited` with `exit_code.unwrap_or(0) == 0`) return `None` (no red dot, `C-12`).
pub fn activity_dot_color(
    activity: ActiveSessionActivity,
    exit_code: Option<i32>,
    theme: &ThemeTokens,
) -> Option<ColorRgba> {
    match activity {
        ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming => {
            Some(theme.status_running)
        }
        ActiveSessionActivity::NeedsAttention => Some(theme.status_waiting),
        ActiveSessionActivity::WaitingInput => Some(theme.status_idle),
        ActiveSessionActivity::Exited => (exit_code.unwrap_or(0) != 0).then_some(theme.status_error),
    }
}

/// Returns authentic VS Code Dark/Light Modern Git decoration color for tree & SCM rows.
pub fn git_decoration_color(
    status: GitFileStatus,
    is_dark: bool,
    theme: &ThemeTokens,
) -> ColorRgba {
    match status {
        GitFileStatus::Modified => {
            if is_dark {
                ColorRgba::from_rgb(0xE2C08D)
            } else {
                ColorRgba::from_rgb(0x895503)
            }
        }
        GitFileStatus::Added | GitFileStatus::Untracked => {
            if is_dark {
                ColorRgba::from_rgb(0x73C991)
            } else {
                ColorRgba::from_rgb(0x007100)
            }
        }
        GitFileStatus::Deleted => {
            if is_dark {
                ColorRgba::from_rgb(0xC74E39)
            } else {
                ColorRgba::from_rgb(0xAD0707)
            }
        }
        GitFileStatus::Renamed => {
            if is_dark {
                ColorRgba::from_rgb(0x73C991)
            } else {
                ColorRgba::from_rgb(0x007100)
            }
        }
        GitFileStatus::Conflicted => theme.status_error,
        GitFileStatus::Ignored => theme.text_muted,
    }
}

/// Single-letter VS Code Git status badge (`M`, `A`, `D`, `R`, `U`, `!`).
pub fn git_badge_letter(status: GitFileStatus) -> Option<&'static str> {
    match status {
        GitFileStatus::Modified => Some("M"),
        GitFileStatus::Added => Some("A"),
        GitFileStatus::Deleted => Some("D"),
        GitFileStatus::Renamed => Some("R"),
        GitFileStatus::Untracked => Some("U"),
        GitFileStatus::Conflicted => Some("!"),
        GitFileStatus::Ignored => None,
    }
}

/// Fast path normalizer for cross-platform workspace / worktree / CWD comparison.
/// Normalizes macOS `/private/tmp` <-> `/tmp` and `/private/var` <-> `/var` symlinks (`C-11`).
pub fn normalize_path_fast(raw: &str) -> String {
    let trimmed = raw.trim().replace('\\', "/");
    let stripped = trimmed.trim_end_matches('/');
    if stripped.is_empty() && trimmed.starts_with('/') {
        return "/".to_owned();
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(rest) = stripped.strip_prefix("/private/tmp")
            && (rest.is_empty() || rest.starts_with('/'))
        {
            return format!("/tmp{rest}");
        }
        if let Some(rest) = stripped.strip_prefix("/private/var")
            && (rest.is_empty() || rest.starts_with('/'))
        {
            return format!("/var{rest}");
        }
    }
    stripped.to_owned()
}

/// Joins a remote workspace root and relative subdirectory using POSIX `/` rules.
pub fn join_remote_dir_path(root: &str, rel: &str) -> String {
    let clean_rel = rel.trim().trim_matches('/');
    if clean_rel.is_empty() {
        return root.trim().to_owned();
    }
    let clean_root = root.trim().trim_end_matches('/');
    if clean_root.is_empty() {
        format!("/{clean_rel}")
    } else {
        format!("{clean_root}/{clean_rel}")
    }
}

/// Normalizes remote SFTP `ls` entries so `entry.path` is always relative to the workspace root
/// and sorted folders-first case-insensitively.
pub fn normalize_remote_entries(parent_rel: &str, entries: Vec<FileEntry>) -> Vec<FileEntry> {
    let prefix = parent_rel.trim().trim_matches('/');
    let mut out: Vec<FileEntry> = entries
        .into_iter()
        .filter(|e| e.name != "." && e.name != ".." && !e.name.is_empty())
        .map(|mut e| {
            e.path = if prefix.is_empty() {
                e.name.clone()
            } else {
                format!("{prefix}/{}", e.name)
            };
            e
        })
        .collect();
    aexus_fs::sort_entries(&mut out);
    out
}

/// Selects only the filename stem (excluding extension) when renaming a file, matching VS Code.
pub fn initial_rename_selection(name: &str, is_dir: bool) -> Range<usize> {
    if is_dir {
        return 0..name.len();
    }
    match name.rfind('.') {
        Some(dot) if dot > 0 => 0..dot,
        _ => 0..name.len(),
    }
}

/// Safely moves `full_path` into macOS `~/.Trash` (with collision suffixing) unless `permanent` is true.
pub fn move_path_to_trash_or_delete(
    full_path: &Path,
    is_dir: bool,
    permanent: bool,
) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    if !permanent
        && let Some(home) = dirs::home_dir()
    {
        let trash_dir = home.join(".Trash");
        if trash_dir.is_dir()
            && let Some(raw_name) = full_path.file_name().and_then(|n| n.to_str())
        {
            let mut candidate = trash_dir.join(raw_name);
            if candidate.exists() {
                let (stem, ext) = match raw_name.rfind('.') {
                    Some(dot) if dot > 0 && !is_dir => (&raw_name[..dot], &raw_name[dot..]),
                    _ => (raw_name, ""),
                };
                for n in 2..10_000usize {
                    let next = trash_dir.join(format!("{stem} {n}{ext}"));
                    if !next.exists() {
                        candidate = next;
                        break;
                    }
                }
            }
            if std::fs::rename(full_path, &candidate).is_ok() {
                return Ok(());
            }
        }
    }
    let _ = permanent;
    if is_dir {
        std::fs::remove_dir_all(full_path)
    } else {
        std::fs::remove_file(full_path)
    }
}

/// Recursively copies a local file or directory to `dst`.
pub fn copy_path_recursively(src: &Path, dst: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(src)?;
    if meta.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_path_recursively(&entry.path(), &dst.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(src, dst)?;
        Ok(())
    }
}

/// Picks a non-colliding paste target path (`foo copy.rs`, `foo copy 2.rs`) inside `dst_dir`.
pub fn unique_paste_target_path(dst_dir: &Path, file_name: &str, is_dir: bool) -> PathBuf {
    let direct = dst_dir.join(file_name);
    if !direct.exists() {
        return direct;
    }
    let (stem, ext) = match file_name.rfind('.') {
        Some(dot) if dot > 0 && !is_dir => (&file_name[..dot], &file_name[dot..]),
        _ => (file_name, ""),
    };
    let first_copy = dst_dir.join(format!("{stem} copy{ext}"));
    if !first_copy.exists() {
        return first_copy;
    }
    for n in 2..10_000usize {
        let cand = dst_dir.join(format!("{stem} copy {n}{ext}"));
        if !cand.exists() {
            return cand;
        }
    }
    direct
}

/// Checks if a relative/full path matches a comma-separated VS Code glob include/exclude list.
pub fn parse_search_path_patterns(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

pub fn search_path_matches_pattern(rel_or_full: &str, pattern: &str) -> bool {
    let norm_path = rel_or_full.replace('\\', "/").to_ascii_lowercase();
    let norm_pat = pattern.trim().replace('\\', "/").to_ascii_lowercase();
    if norm_pat.is_empty() {
        return true;
    }
    if norm_pat.contains('*') || norm_pat.contains('?') {
        let stripped = norm_pat.trim_start_matches("**/");
        wildcard_match_ci(&norm_pat, &norm_path)
            || wildcard_match_ci(stripped, &norm_path)
            || norm_path
                .rsplit('/')
                .next()
                .is_some_and(|base| wildcard_match_ci(stripped, base))
    } else {
        norm_path.contains(&norm_pat)
    }
}

fn wildcard_match_ci(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_pi, mut star_ti) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if let Some(sp_idx) = star_pi {
            pi = sp_idx + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}
