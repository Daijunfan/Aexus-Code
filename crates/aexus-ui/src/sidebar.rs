//! Left Primary Side Bar (`260px` IDE / `280px` ADE, `sideBar.background`).
//!
//! - **IDE Mode**: Switches cleanly by `ctx.active_activity`:
//!   - `Explorer`: Multi-workspace collapsible sections, native macOS `Open Folder...` picker,
//!     authentic VS Code colored file-type icons, full keyboard navigation (`Up/Down/Left/Right/
//!     Enter/F2/Cmd+Backspace`), right-click context menu (`New File`, `New Folder`, `Rename`,
//!     `Delete`, `Copy Path`, `Copy Relative Path`, `Reveal in Finder`), inline create/rename
//!     input right inside the tree, and drag-to-chat (`DraggedWorkspaceFile`).
//!   - `Search`: Interactive query box with caret, `Cmd+A/C/V/X`, `Esc`/clear `×`, Case-Sensitive /
//!     Whole Word / Regex toggles, live ripgrep search, and click-to-jump-to-line.
//!   - `SourceControl`: `STAGED CHANGES` and `CHANGES` sections with count pills, per-file Stage
//!     (`+`), Unstage (`-`), Discard (`↩`), and click-to-open Diff tab.
//! - **ADE Mode (`WORKSPACES` Deck — `legacy-electron-v1.1.0` Parity)**:
//!   - Top controls row (`+ Add Folder`, Cloud Hosts, Refresh).
//!   - Expandable Workspace -> Git Worktrees & Real Discovered/Active AI Sessions tree with
//!     verbatim full-color OS icons, 15×15 full-color Engine Brand SVGs, relative timestamps,
//!     hover `+` New Session button, and click-to-open Session in Center Tab.
//!   - `CLOUD HOSTS` section with verbatim full-color OS icons, status dot, and SSH terminal button.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

use aexus_contract::{
    DiffScope, EngineKind, FileEntry, GitFileStatus, HostId, OsKind, SearchMatch, SessionSummary,
    ThemeKind, WorkbenchMode, WorkspaceFolder, WorkspaceId, WorktreeInfo,
};
use aexus_design::geometry::{
    ACTIVITY_BAR_WIDTH_PX, PANEL_HEADER_HEIGHT_PX, TITLEBAR_HEIGHT_PX, TREE_ROW_HEIGHT_PX,
};
use aexus_design::{ColorRgba, OsIconKind, Radii, ThemeTokens};
use aexus_fs::{
    SearchOptions, WorktreeManager, list_directory_with_git, search_workspace_with_options,
};
use aexus_review::{FileChangeKind, FileDiff, collect_git_diff};
use aexus_session::CreateSessionParams;
use aexus_terminal::SpawnTerminalRequest;
use gpui::prelude::*;
use gpui::{
    AsyncApp, ClipboardItem, Context, FocusHandle, Focusable, KeyDownEvent, MouseButton,
    MouseDownEvent, PathPromptOptions, Pixels, Point, ScrollHandle, SharedString, Window, div, px,
};

use crate::assets::{codicon, color_svg_icon, engine_icon_path, icon, os_icon_path};
use crate::context::{DraggedWorkspaceFile, IdeActivityView, UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, rgba_color, ui_font};

type MouseDownCallback = Box<dyn Fn(&MouseDownEvent, &mut Window, &mut gpui::App)>;

/// Drag ghost rendered when dragging a workspace file into AI Chat.
struct DragFileGhost {
    label: SharedString,
}

impl Render for DragFileGhost {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .px(px(8.0))
            .py(px(4.0))
            .rounded(px(6.0))
            .bg(gpui::rgb(0x252526))
            .border_1()
            .border_color(gpui::rgb(0x0078D4))
            .text_size(px(12.0))
            .text_color(gpui::rgb(0xFFFFFF))
            .child(self.label.clone())
    }
}

/// Returns authentic VS Code file-type icon path and color for a filename.
pub(crate) fn file_icon_spec(name: &str, is_dark: bool) -> (&'static str, ColorRgba) {
    let lower = name.to_ascii_lowercase();
    if lower == ".gitignore" || lower == ".gitattributes" || lower == ".gitmodules" {
        return (icon::FILE, ColorRgba::from_rgb(0xF14E32));
    }
    if lower.ends_with(".rs") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0xDEA584));
    }
    if lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".mts") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0x3178C6));
    }
    if lower.ends_with(".js") || lower.ends_with(".jsx") || lower.ends_with(".mjs") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0xF1E05A));
    }
    if lower.ends_with(".swift") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0xF05138));
    }
    if lower.ends_with(".py") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0x3776AB));
    }
    if lower.ends_with(".json") || lower.ends_with(".jsonc") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0xCBCB41));
    }
    if lower.ends_with(".toml") || lower.ends_with(".yaml") || lower.ends_with(".yml") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0xA074C4));
    }
    if lower.ends_with(".md") || lower.ends_with(".mdx") {
        return (icon::FILE, ColorRgba::from_rgb(0x519ABA));
    }
    if lower.ends_with(".sh") || lower.ends_with(".bash") || lower.ends_with(".zsh") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0x89E051));
    }
    if lower.ends_with(".css") || lower.ends_with(".scss") || lower.ends_with(".less") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0x563D7C));
    }
    if lower.ends_with(".html") || lower.ends_with(".htm") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0xE34C26));
    }
    if lower.ends_with(".go") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0x00ADD8));
    }
    if lower.ends_with(".c") || lower.ends_with(".cpp") || lower.ends_with(".h") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0x659AD2));
    }
    if lower.ends_with(".java") || lower.ends_with(".kt") {
        return (icon::FILE_CODE, ColorRgba::from_rgb(0xB07219));
    }
    let muted = if is_dark {
        ColorRgba::from_rgb(0x9D9D9D)
    } else {
        ColorRgba::from_rgb(0x616161)
    };
    (icon::FILE, muted)
}

fn folder_icon_color() -> ColorRgba {
    ColorRgba::from_rgb(0x90A4AE)
}

fn contract_os_to_icon_kind(os: OsKind, hint: &str) -> OsIconKind {
    match os {
        OsKind::MacOs => OsIconKind::MacOs,
        OsKind::Windows => OsIconKind::Windows,
        OsKind::Kali => OsIconKind::Kali,
        OsKind::Debian => OsIconKind::Debian,
        OsKind::Ubuntu => OsIconKind::Ubuntu,
        OsKind::Linux | OsKind::Unknown => OsIconKind::resolve("linux", Some(hint)),
    }
}

fn local_os_icon_kind() -> OsIconKind {
    if cfg!(target_os = "macos") {
        OsIconKind::MacOs
    } else if cfg!(target_os = "windows") {
        OsIconKind::Windows
    } else {
        OsIconKind::Ubuntu
    }
}

fn format_relative_time(updated_at_ms: i64) -> String {
    if updated_at_ms <= 0 {
        return String::new();
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    let diff_secs = ((now_ms - updated_at_ms) / 1000).max(0);
    if diff_secs < 60 {
        "just now".to_owned()
    } else if diff_secs < 3600 {
        format!("{}m", diff_secs / 60)
    } else if diff_secs < 86_400 {
        format!("{}h", diff_secs / 3600)
    } else if diff_secs < 86_400 * 30 {
        format!("{}d", diff_secs / 86_400)
    } else {
        format!("{}mo", diff_secs / (86_400 * 30))
    }
}

fn canonical_path_str(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    std::fs::canonicalize(trimmed)
        .map(|p| p.to_string_lossy().trim_end_matches('/').to_owned())
        .unwrap_or_else(|_| trimmed.to_owned())
}

fn session_belongs_to_workspace(session_cwd: &str, ws_root: &str) -> bool {
    let s = canonical_path_str(session_cwd);
    let w = canonical_path_str(ws_root);
    if s.is_empty() || w.is_empty() {
        return false;
    }
    s == w || s.starts_with(&format!("{w}/"))
}

fn prev_char_boundary(text: &str, byte_idx: usize) -> usize {
    let clamped = byte_idx.min(text.len());
    text[..clamped]
        .char_indices()
        .last()
        .map(|(i, _)| i)
        .unwrap_or(0)
}

fn next_char_boundary(text: &str, byte_idx: usize) -> usize {
    let clamped = byte_idx.min(text.len());
    if clamped >= text.len() {
        return text.len();
    }
    text[clamped..]
        .chars()
        .next()
        .map(|c| clamped + c.len_utf8())
        .unwrap_or(text.len())
}

#[derive(Clone, Debug)]
struct TreeRow {
    ws_id: WorkspaceId,
    ws_root: PathBuf,
    entry: FileEntry,
    depth: usize,
    expanded: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InlineEditKind {
    NewFile,
    NewFolder,
    Rename,
}

#[derive(Clone, Debug)]
struct InlineEditState {
    ws_id: WorkspaceId,
    ws_root: PathBuf,
    parent_rel: String,
    target_rel: Option<String>,
    kind: InlineEditKind,
    text: String,
    cursor: usize,
    all_selected: bool,
}

#[derive(Clone, Debug)]
struct ContextMenuState {
    pos: Point<Pixels>,
    ws_id: WorkspaceId,
    ws_root: PathBuf,
    rel_path: String,
    full_path: PathBuf,
    is_dir: bool,
}

pub struct SidebarView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    search_focus_handle: FocusHandle,
    inline_focus_handle: FocusHandle,
    tree_scroll_handle: ScrollHandle,

    // Multi-workspace Explorer state
    collapsed_workspaces: HashSet<WorkspaceId>,
    expanded_dirs: HashSet<(WorkspaceId, String)>,
    dir_cache: HashMap<(WorkspaceId, String), Vec<FileEntry>>,
    selected_row_key: Option<(WorkspaceId, String)>,
    context_menu: Option<ContextMenuState>,
    inline_edit: Option<InlineEditState>,
    pending_focus_inline: bool,

    // Search state
    search_query: String,
    search_cursor: usize,
    search_all_selected: bool,
    search_case_sensitive: bool,
    search_whole_word: bool,
    search_regex: bool,
    search_results: Vec<SearchMatch>,
    search_generation: u64,

    // Source Control state
    staged_section_expanded: bool,
    changes_section_expanded: bool,
    scm_staged_diffs: Vec<FileDiff>,
    scm_working_diffs: Vec<FileDiff>,

    // ADE Deck state
    ade_collapsed_workspaces: HashSet<WorkspaceId>,
    ade_worktrees: HashMap<WorkspaceId, Vec<WorktreeInfo>>,
    ade_sessions: Vec<SessionSummary>,
}

impl Focusable for SidebarView {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl SidebarView {
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        let mut view = Self {
            ctx,
            focus_handle: cx.focus_handle(),
            search_focus_handle: cx.focus_handle(),
            inline_focus_handle: cx.focus_handle(),
            tree_scroll_handle: ScrollHandle::new(),
            collapsed_workspaces: HashSet::new(),
            expanded_dirs: HashSet::new(),
            dir_cache: HashMap::new(),
            selected_row_key: None,
            context_menu: None,
            inline_edit: None,
            pending_focus_inline: false,
            search_query: String::new(),
            search_cursor: 0,
            search_all_selected: false,
            search_case_sensitive: false,
            search_whole_word: false,
            search_regex: false,
            search_results: Vec::new(),
            search_generation: 0,
            staged_section_expanded: true,
            changes_section_expanded: true,
            scm_staged_diffs: Vec::new(),
            scm_working_diffs: Vec::new(),
            ade_collapsed_workspaces: HashSet::new(),
            ade_worktrees: HashMap::new(),
            ade_sessions: Vec::new(),
        };
        view.refresh_tree();
        view.refresh_scm();
        view.refresh_ade_sessions(cx);
        view
    }

    /// Re-scans all open workspace roots, expanded directories, and Git worktrees.
    pub fn refresh_tree(&mut self) {
        let workspaces = self
            .ctx
            .workspaces
            .read()
            .map(|w| w.clone())
            .unwrap_or_default();

        let valid_ids: HashSet<WorkspaceId> = workspaces.iter().map(|w| w.id.clone()).collect();
        self.dir_cache.retain(|(ws_id, _), _| valid_ids.contains(ws_id));
        self.expanded_dirs.retain(|(ws_id, _)| valid_ids.contains(ws_id));
        self.ade_worktrees.retain(|ws_id, _| valid_ids.contains(ws_id));

        for ws in &workspaces {
            if !ws.root.is_local() {
                continue;
            }
            let root_str = &ws.root.path;
            if let Ok(entries) = list_directory_with_git(root_str, None, 1, true) {
                self.dir_cache
                    .insert((ws.id.clone(), String::new()), entries);
            }
            let expanded_for_ws: Vec<String> = self
                .expanded_dirs
                .iter()
                .filter(|(id, _)| id == &ws.id)
                .map(|(_, rel)| rel.clone())
                .collect();
            for rel in expanded_for_ws {
                if let Ok(entries) = list_directory_with_git(root_str, Some(&rel), 1, true) {
                    self.dir_cache.insert((ws.id.clone(), rel), entries);
                }
            }
            let wts = WorktreeManager::new(root_str)
                .list_worktrees()
                .unwrap_or_default();
            self.ade_worktrees.insert(ws.id.clone(), wts);
        }
    }

    /// Refreshes cached Source Control staged & unstaged diffs.
    pub fn refresh_scm(&mut self) {
        let Some(ws) = self.ctx.current_workspace() else {
            self.scm_staged_diffs.clear();
            self.scm_working_diffs.clear();
            return;
        };
        if ws.root.is_local() {
            self.scm_staged_diffs =
                collect_git_diff(&ws.root.path, DiffScope::Staged).unwrap_or_default();
            self.scm_working_diffs =
                collect_git_diff(&ws.root.path, DiffScope::Working).unwrap_or_default();
        } else {
            self.scm_staged_diffs.clear();
            self.scm_working_diffs.clear();
        }
    }

    /// Asynchronously refreshes the list of discovered & active AI sessions for the ADE Deck.
    pub fn refresh_ade_sessions(&self, cx: &mut Context<Self>) {
        let sessions = self.ctx.sessions.clone();
        let tokio = self.ctx.tokio.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let list = tokio
                .spawn(async move { sessions.list(None, None).await })
                .await
                .unwrap_or_default();
            let _ = this.update(cx, |view, cx| {
                view.ade_sessions = list;
                cx.notify();
            });
        })
        .detach();
    }

    fn open_folder_picker(&mut self, cx: &mut Context<Self>) {
        let rx = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(SharedString::from("Open Workspace Folder")),
        });
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            if let Ok(Ok(Some(paths))) = rx.await
                && let Some(folder) = paths.into_iter().next()
            {
                let _ = this.update(cx, |view, cx| {
                    let _ = view.ctx.open_workspace_folder(&folder);
                    view.refresh_tree();
                    view.refresh_scm();
                    view.refresh_ade_sessions(cx);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn collapse_all_dirs(&mut self, ws_id: &WorkspaceId, cx: &mut Context<Self>) {
        self.expanded_dirs.retain(|(id, _)| id != ws_id);
        cx.notify();
    }

    fn toggle_dir(
        &mut self,
        ws_id: &WorkspaceId,
        ws_root: &Path,
        rel_path: &str,
        cx: &mut Context<Self>,
    ) {
        let key = (ws_id.clone(), rel_path.to_owned());
        if self.expanded_dirs.contains(&key) {
            self.expanded_dirs.remove(&key);
        } else {
            self.expanded_dirs.insert(key.clone());
            if let Ok(entries) =
                list_directory_with_git(ws_root, Some(rel_path), 1, true)
            {
                self.dir_cache.insert(key, entries);
            }
        }
        cx.notify();
    }

    fn ensure_dir_expanded(&mut self, ws_id: &WorkspaceId, ws_root: &Path, rel_path: &str) {
        if rel_path.is_empty() {
            return;
        }
        let key = (ws_id.clone(), rel_path.to_owned());
        if !self.expanded_dirs.contains(&key) {
            self.expanded_dirs.insert(key.clone());
            if let Ok(entries) = list_directory_with_git(ws_root, Some(rel_path), 1, true) {
                self.dir_cache.insert(key, entries);
            }
        }
    }

    fn flatten_workspace_tree(&self, ws: &WorkspaceFolder) -> Vec<TreeRow> {
        let mut out = Vec::new();
        if self.collapsed_workspaces.contains(&ws.id) {
            return out;
        }
        let ws_root = PathBuf::from(&ws.root.path);
        self.collect_rows(&ws.id, &ws_root, "", 0, &mut out);
        out
    }

    fn flatten_all_visible_rows(&self, workspaces: &[WorkspaceFolder]) -> Vec<TreeRow> {
        let mut out = Vec::new();
        for ws in workspaces {
            if !self.collapsed_workspaces.contains(&ws.id) {
                let ws_root = PathBuf::from(&ws.root.path);
                self.collect_rows(&ws.id, &ws_root, "", 0, &mut out);
            }
        }
        out
    }

    fn collect_rows(
        &self,
        ws_id: &WorkspaceId,
        ws_root: &Path,
        rel_dir: &str,
        depth: usize,
        out: &mut Vec<TreeRow>,
    ) {
        let Some(entries) = self.dir_cache.get(&(ws_id.clone(), rel_dir.to_owned())) else {
            return;
        };
        for entry in entries {
            let expanded = entry.is_dir
                && self
                    .expanded_dirs
                    .contains(&(ws_id.clone(), entry.path.clone()));
            out.push(TreeRow {
                ws_id: ws_id.clone(),
                ws_root: ws_root.to_path_buf(),
                entry: entry.clone(),
                depth,
                expanded,
            });
            if expanded {
                self.collect_rows(ws_id, ws_root, &entry.path, depth + 1, out);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn start_inline_edit(
        &mut self,
        ws_id: WorkspaceId,
        ws_root: PathBuf,
        parent_rel: String,
        target_rel: Option<String>,
        kind: InlineEditKind,
        initial_text: String,
        cx: &mut Context<Self>,
    ) {
        self.collapsed_workspaces.remove(&ws_id);
        if !parent_rel.is_empty() {
            self.ensure_dir_expanded(&ws_id, &ws_root, &parent_rel);
        }
        let cursor = initial_text.len();
        let all_selected = !initial_text.is_empty();
        self.inline_edit = Some(InlineEditState {
            ws_id,
            ws_root,
            parent_rel,
            target_rel,
            kind,
            text: initial_text,
            cursor,
            all_selected,
        });
        self.context_menu = None;
        self.pending_focus_inline = true;
        cx.notify();
    }

    fn commit_inline_edit(&mut self, cx: &mut Context<Self>) {
        let Some(edit) = self.inline_edit.take() else {
            return;
        };
        let name = edit.text.trim();
        if name.is_empty() || name == "." || name == ".." {
            cx.notify();
            return;
        }
        let parent_dir = if edit.parent_rel.is_empty() {
            edit.ws_root.clone()
        } else {
            edit.ws_root.join(&edit.parent_rel)
        };
        match edit.kind {
            InlineEditKind::NewFile => {
                let target = parent_dir.join(name);
                if let Some(p) = target.parent() {
                    let _ = std::fs::create_dir_all(p);
                }
                if !target.exists() {
                    let _ = std::fs::write(&target, "");
                }
                self.refresh_tree();
                self.refresh_scm();
                let _ = self.ctx.open_file(&target);
            }
            InlineEditKind::NewFolder => {
                let target = parent_dir.join(name);
                let _ = std::fs::create_dir_all(&target);
                self.refresh_tree();
            }
            InlineEditKind::Rename => {
                if let Some(old_rel) = edit.target_rel {
                    let old_path = edit.ws_root.join(&old_rel);
                    let new_path = parent_dir.join(name);
                    if old_path != new_path {
                        let _ = std::fs::rename(&old_path, &new_path);
                    }
                    let new_rel = if edit.parent_rel.is_empty() {
                        name.to_owned()
                    } else {
                        format!("{}/{}", edit.parent_rel, name)
                    };
                    self.selected_row_key = Some((edit.ws_id, new_rel));
                    self.refresh_tree();
                    self.refresh_scm();
                }
            }
        }
        self.ctx.notify_ui(UiRefreshEvent::WorkspaceChanged);
        cx.notify();
    }

    fn delete_path(&mut self, full_path: &Path, is_dir: bool, cx: &mut Context<Self>) {
        let res = if is_dir {
            std::fs::remove_dir_all(full_path)
        } else {
            std::fs::remove_file(full_path)
        };
        if res.is_ok() {
            self.context_menu = None;
            self.refresh_tree();
            self.refresh_scm();
            self.ctx.notify_ui(UiRefreshEvent::WorkspaceChanged);
        }
        cx.notify();
    }

    fn handle_inline_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        cx.stop_propagation();
        let key = ev.keystroke.key.as_str();
        let cmd = ev.keystroke.modifiers.platform || ev.keystroke.modifiers.control;

        if key == "escape" {
            self.inline_edit = None;
            window.focus(&self.focus_handle);
            cx.notify();
            return;
        }
        if key == "enter" {
            self.commit_inline_edit(cx);
            window.focus(&self.focus_handle);
            return;
        }

        let Some(edit) = self.inline_edit.as_mut() else {
            return;
        };

        if cmd {
            match key {
                "a" => {
                    edit.all_selected = true;
                    edit.cursor = edit.text.len();
                    cx.notify();
                    return;
                }
                "c" => {
                    cx.write_to_clipboard(ClipboardItem::new_string(edit.text.clone()));
                    return;
                }
                "x" => {
                    cx.write_to_clipboard(ClipboardItem::new_string(edit.text.clone()));
                    edit.text.clear();
                    edit.cursor = 0;
                    edit.all_selected = false;
                    cx.notify();
                    return;
                }
                "v" => {
                    if let Some(item) = cx.read_from_clipboard()
                        && let Some(pasted) = item.text()
                    {
                        let clean = pasted.replace(['\r', '\n'], "");
                        if edit.all_selected {
                            edit.text.clear();
                            edit.cursor = 0;
                            edit.all_selected = false;
                        }
                        edit.text.insert_str(edit.cursor, &clean);
                        edit.cursor += clean.len();
                        cx.notify();
                    }
                    return;
                }
                _ => return,
            }
        }

        match key {
            "backspace" => {
                if edit.all_selected {
                    edit.text.clear();
                    edit.cursor = 0;
                    edit.all_selected = false;
                } else if edit.cursor > 0 {
                    let prev = prev_char_boundary(&edit.text, edit.cursor);
                    edit.text.replace_range(prev..edit.cursor, "");
                    edit.cursor = prev;
                }
                cx.notify();
            }
            "left" => {
                edit.all_selected = false;
                edit.cursor = prev_char_boundary(&edit.text, edit.cursor);
                cx.notify();
            }
            "right" => {
                edit.all_selected = false;
                edit.cursor = next_char_boundary(&edit.text, edit.cursor);
                cx.notify();
            }
            "home" => {
                edit.all_selected = false;
                edit.cursor = 0;
                cx.notify();
            }
            "end" => {
                edit.all_selected = false;
                edit.cursor = edit.text.len();
                cx.notify();
            }
            _ => {
                if let Some(ch) = &ev.keystroke.key_char
                    && !ch.chars().any(char::is_control)
                {
                    if edit.all_selected {
                        edit.text.clear();
                        edit.cursor = 0;
                        edit.all_selected = false;
                    }
                    edit.text.insert_str(edit.cursor, ch);
                    edit.cursor += ch.len();
                    cx.notify();
                }
            }
        }
    }

    fn handle_explorer_key_down(
        &mut self,
        ev: &KeyDownEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.inline_edit.is_some() {
            return;
        }
        let workspaces = self
            .ctx
            .workspaces
            .read()
            .map(|w| w.clone())
            .unwrap_or_default();
        let rows = self.flatten_all_visible_rows(&workspaces);
        if rows.is_empty() {
            return;
        }

        let current_idx = self
            .selected_row_key
            .as_ref()
            .and_then(|(ws_id, rel)| {
                rows.iter()
                    .position(|r| &r.ws_id == ws_id && &r.entry.path == rel)
            });

        let key = ev.keystroke.key.as_str();
        let cmd = ev.keystroke.modifiers.platform || ev.keystroke.modifiers.control;

        match key {
            "down" => {
                let next = match current_idx {
                    Some(i) => (i + 1).min(rows.len() - 1),
                    None => 0,
                };
                self.selected_row_key =
                    Some((rows[next].ws_id.clone(), rows[next].entry.path.clone()));
                self.tree_scroll_handle.scroll_to_item(next);
                cx.notify();
            }
            "up" => {
                let prev = match current_idx {
                    Some(i) => i.saturating_sub(1),
                    None => 0,
                };
                self.selected_row_key =
                    Some((rows[prev].ws_id.clone(), rows[prev].entry.path.clone()));
                self.tree_scroll_handle.scroll_to_item(prev);
                cx.notify();
            }
            "right" => {
                if let Some(i) = current_idx {
                    let row = &rows[i];
                    if row.entry.is_dir {
                        if !row.expanded {
                            let ws_id = row.ws_id.clone();
                            let ws_root = row.ws_root.clone();
                            let rel = row.entry.path.clone();
                            self.toggle_dir(&ws_id, &ws_root, &rel, cx);
                        } else if i + 1 < rows.len() && rows[i + 1].depth > row.depth {
                            self.selected_row_key = Some((
                                rows[i + 1].ws_id.clone(),
                                rows[i + 1].entry.path.clone(),
                            ));
                            self.tree_scroll_handle.scroll_to_item(i + 1);
                            cx.notify();
                        }
                    }
                }
            }
            "left" => {
                if let Some(i) = current_idx {
                    let row = &rows[i];
                    if row.entry.is_dir && row.expanded {
                        let ws_id = row.ws_id.clone();
                        let ws_root = row.ws_root.clone();
                        let rel = row.entry.path.clone();
                        self.toggle_dir(&ws_id, &ws_root, &rel, cx);
                    } else if let Some((parent_rel, _)) = row.entry.path.rsplit_once('/')
                        && let Some(parent_idx) = rows
                            .iter()
                            .position(|r| r.ws_id == row.ws_id && r.entry.path == parent_rel)
                    {
                        self.selected_row_key = Some((
                            rows[parent_idx].ws_id.clone(),
                            rows[parent_idx].entry.path.clone(),
                        ));
                        self.tree_scroll_handle.scroll_to_item(parent_idx);
                        cx.notify();
                    }
                }
            }
            "enter" => {
                if let Some(i) = current_idx {
                    let row = &rows[i];
                    if row.entry.is_dir {
                        let ws_id = row.ws_id.clone();
                        let ws_root = row.ws_root.clone();
                        let rel = row.entry.path.clone();
                        self.toggle_dir(&ws_id, &ws_root, &rel, cx);
                    } else {
                        let full = row.ws_root.join(&row.entry.path);
                        let _ = self.ctx.open_file(&full);
                        cx.notify();
                    }
                }
            }
            "f2" => {
                if let Some(i) = current_idx {
                    let row = &rows[i];
                    let parent_rel = row
                        .entry
                        .path
                        .rsplit_once('/')
                        .map(|(p, _)| p.to_owned())
                        .unwrap_or_default();
                    self.start_inline_edit(
                        row.ws_id.clone(),
                        row.ws_root.clone(),
                        parent_rel,
                        Some(row.entry.path.clone()),
                        InlineEditKind::Rename,
                        row.entry.name.clone(),
                        cx,
                    );
                }
            }
            "backspace" if cmd => {
                if let Some(i) = current_idx {
                    let row = &rows[i];
                    let full = row.ws_root.join(&row.entry.path);
                    self.delete_path(&full, row.entry.is_dir, cx);
                }
            }
            "delete" => {
                if let Some(i) = current_idx {
                    let row = &rows[i];
                    let full = row.ws_root.join(&row.entry.path);
                    self.delete_path(&full, row.entry.is_dir, cx);
                }
            }
            "escape" if self.context_menu.take().is_some() => {
                cx.notify();
            }
            _ => {}
        }
    }

    fn select_workspace(&mut self, ws_id: WorkspaceId, cx: &mut Context<Self>) {
        if let Ok(mut active) = self.ctx.active_workspace.write() {
            *active = Some(ws_id.clone());
        }
        if let Ok(mut list) = self.ctx.workspaces.write() {
            for w in list.iter_mut() {
                w.active = w.id == ws_id;
            }
        }
        self.refresh_tree();
        self.refresh_scm();
        self.ctx.refresh_git_branch();
        cx.notify();
    }

    fn run_git_action(&mut self, args: &[&str], cx: &mut Context<Self>) {
        let Some(ws) = self.ctx.current_workspace() else {
            return;
        };
        if !ws.root.is_local() {
            return;
        }
        let _ = Command::new("git")
            .arg("-C")
            .arg(&ws.root.path)
            .args(args)
            .output();
        self.refresh_scm();
        self.refresh_tree();
        self.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
        cx.notify();
    }

    fn trigger_search(&mut self, cx: &mut Context<Self>) {
        self.search_generation = self.search_generation.wrapping_add(1);
        let search_gen = self.search_generation;
        let raw_query = self.search_query.trim().to_owned();
        if raw_query.is_empty() {
            self.search_results.clear();
            cx.notify();
            return;
        }
        let Some(ws) = self.ctx.current_workspace() else {
            self.search_results.clear();
            cx.notify();
            return;
        };
        if !ws.root.is_local() {
            self.search_results.clear();
            cx.notify();
            return;
        }

        let (effective_query, is_regex) = if self.search_whole_word {
            if self.search_regex {
                (format!(r"\b(?:{raw_query})\b"), true)
            } else {
                let escaped = escape_regex_literal(&raw_query);
                (format!(r"\b{escaped}\b"), true)
            }
        } else {
            (raw_query, self.search_regex)
        };

        let mut opts = SearchOptions::new(effective_query, is_regex, 150);
        opts.case_sensitive = Some(self.search_case_sensitive);

        let root = PathBuf::from(&ws.root.path);
        let tokio = self.ctx.tokio.clone();
        cx.spawn(async move |this, cx| {
            let res = tokio
                .spawn_blocking(move || search_workspace_with_options(root, &opts))
                .await;
            if let Ok(Ok(matches)) = res {
                let _ = this.update(cx, |view, cx| {
                    if view.search_generation == search_gen {
                        view.search_results = matches;
                        cx.notify();
                    }
                });
            }
        })
        .detach();
    }

    fn handle_search_key_down(
        &mut self,
        ev: &KeyDownEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = ev.keystroke.key.as_str();
        let cmd = ev.keystroke.modifiers.platform || ev.keystroke.modifiers.control;

        if cmd {
            match key {
                "a" => {
                    self.search_all_selected = true;
                    self.search_cursor = self.search_query.len();
                    cx.notify();
                    return;
                }
                "c" => {
                    cx.write_to_clipboard(ClipboardItem::new_string(self.search_query.clone()));
                    return;
                }
                "x" => {
                    cx.write_to_clipboard(ClipboardItem::new_string(self.search_query.clone()));
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.search_all_selected = false;
                    self.search_results.clear();
                    cx.notify();
                    return;
                }
                "v" => {
                    if let Some(item) = cx.read_from_clipboard()
                        && let Some(pasted) = item.text()
                    {
                        let clean = pasted.replace(['\r', '\n'], "");
                        if self.search_all_selected {
                            self.search_query.clear();
                            self.search_cursor = 0;
                            self.search_all_selected = false;
                        }
                        self.search_query.insert_str(self.search_cursor, &clean);
                        self.search_cursor += clean.len();
                        self.trigger_search(cx);
                    }
                    return;
                }
                _ => return,
            }
        }

        match key {
            "backspace" => {
                if self.search_all_selected {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.search_all_selected = false;
                } else if self.search_cursor > 0 {
                    let prev = prev_char_boundary(&self.search_query, self.search_cursor);
                    self.search_query.replace_range(prev..self.search_cursor, "");
                    self.search_cursor = prev;
                }
                self.trigger_search(cx);
            }
            "delete" => {
                if self.search_all_selected {
                    self.search_query.clear();
                    self.search_cursor = 0;
                    self.search_all_selected = false;
                } else if self.search_cursor < self.search_query.len() {
                    let next = next_char_boundary(&self.search_query, self.search_cursor);
                    self.search_query.replace_range(self.search_cursor..next, "");
                }
                self.trigger_search(cx);
            }
            "left" => {
                self.search_all_selected = false;
                self.search_cursor = prev_char_boundary(&self.search_query, self.search_cursor);
                cx.notify();
            }
            "right" => {
                self.search_all_selected = false;
                self.search_cursor = next_char_boundary(&self.search_query, self.search_cursor);
                cx.notify();
            }
            "home" => {
                self.search_all_selected = false;
                self.search_cursor = 0;
                cx.notify();
            }
            "end" => {
                self.search_all_selected = false;
                self.search_cursor = self.search_query.len();
                cx.notify();
            }
            "escape" => {
                self.search_query.clear();
                self.search_cursor = 0;
                self.search_all_selected = false;
                self.search_results.clear();
                cx.notify();
            }
            "enter" => {
                self.trigger_search(cx);
            }
            _ => {
                if let Some(ch) = &ev.keystroke.key_char
                    && !ch.chars().any(char::is_control)
                {
                    if self.search_all_selected {
                        self.search_query.clear();
                        self.search_cursor = 0;
                        self.search_all_selected = false;
                    }
                    self.search_query.insert_str(self.search_cursor, ch);
                    self.search_cursor += ch.len();
                    self.trigger_search(cx);
                }
            }
        }
    }

    fn create_new_session_in_workspace(&self, cwd: String, host: HostId, cx: &mut Context<Self>) {
        let sessions = self.ctx.sessions.clone();
        let ctx = self.ctx.clone();
        let tokio = self.ctx.tokio.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let params = CreateSessionParams {
                engine: EngineKind::Claude,
                model: None,
                effort: None,
                host,
                cwd,
                title: None,
            };
            let created = tokio
                .spawn(async move { sessions.create(params).await })
                .await;
            if let Ok(summary) = created {
                let _ = this.update(cx, |view, cx| {
                    ctx.open_session_in_center(summary.id);
                    view.refresh_ade_sessions(cx);
                    cx.notify();
                });
            }
        })
        .detach();
    }
}

fn escape_regex_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for ch in s.chars() {
        if matches!(
            ch,
            '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn git_badge(status: GitFileStatus, theme: &ThemeTokens) -> (&'static str, ColorRgba) {
    match status {
        GitFileStatus::Modified => ("M", theme.warn),
        GitFileStatus::Added => ("A", theme.success),
        GitFileStatus::Deleted => ("D", theme.danger),
        GitFileStatus::Renamed => ("R", theme.info),
        GitFileStatus::Untracked => ("U", theme.success),
        GitFileStatus::Conflicted => ("!", theme.danger),
        GitFileStatus::Ignored => ("I", theme.text_muted),
    }
}

fn diff_kind_badge(kind: FileChangeKind, theme: &ThemeTokens) -> (&'static str, ColorRgba) {
    match kind {
        FileChangeKind::Modified => ("M", theme.warn),
        FileChangeKind::Added => ("A", theme.success),
        FileChangeKind::Deleted => ("D", theme.danger),
        FileChangeKind::Renamed => ("R", theme.info),
        FileChangeKind::Untracked => ("U", theme.success),
    }
}

impl Render for SidebarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.pending_focus_inline {
            self.pending_focus_inline = false;
            window.focus(&self.inline_focus_handle);
        }

        let theme = self.ctx.theme();
        let layout = self
            .ctx
            .layout
            .read()
            .map(|l| l.clone())
            .unwrap_or_default();
        let mode = layout.mode;
        let is_dark = layout.theme == ThemeKind::Dark;
        let sidebar_width = layout.active_memory().left_width;

        let content = match mode {
            WorkbenchMode::Ide => {
                let activity = self
                    .ctx
                    .active_activity
                    .read()
                    .map(|a| *a)
                    .unwrap_or(IdeActivityView::Explorer);
                match activity {
                    IdeActivityView::Explorer => self
                        .render_explorer(&theme, is_dark, sidebar_width, window, cx)
                        .into_any_element(),
                    IdeActivityView::Search => {
                        self.render_search(&theme, is_dark, window, cx).into_any_element()
                    }
                    IdeActivityView::SourceControl => {
                        self.render_source_control(&theme, is_dark, cx).into_any_element()
                    }
                }
            }
            WorkbenchMode::Ade => self
                .render_ade_sidebar(&theme, is_dark, cx)
                .into_any_element(),
        };

        div()
            .id("aexus-left-sidebar")
            .relative()
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_explorer_key_down))
            .font(ui_font())
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(theme.left_sidebar_bg))
            .text_color(rgba_color(theme.text_primary))
            .child(content)
    }
}

impl SidebarView {
    fn render_inline_edit_row(
        &self,
        edit: &InlineEditState,
        depth: usize,
        theme: &ThemeTokens,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let indent = 8.0 + (depth as f32) * 16.0;
        let focused = self.inline_focus_handle.is_focused(window);
        let before = &edit.text[..edit.cursor.min(edit.text.len())];
        let after = &edit.text[edit.cursor.min(edit.text.len())..];
        let lead_icon = match edit.kind {
            InlineEditKind::NewFolder => icon::FOLDER,
            InlineEditKind::NewFile | InlineEditKind::Rename => icon::FILE_CODE,
        };

        div()
            .id("explorer-inline-edit-row")
            .w_full()
            .h(px(TREE_ROW_HEIGHT_PX + 2.0))
            .flex_shrink_0()
            .pl(px(indent))
            .pr(px(8.0))
            .flex()
            .items_center()
            .gap(px(4.0))
            .child(div().w(px(16.0)).flex_shrink_0())
            .child(codicon(lead_icon, 15.0, hsla_color(folder_icon_color())))
            .child(
                div()
                    .id("explorer-inline-input")
                    .track_focus(&self.inline_focus_handle)
                    .on_key_down(cx.listener(Self::handle_inline_key_down))
                    .on_mouse_down_out(cx.listener(|this, _ev, _window, cx| {
                        this.commit_inline_edit(cx);
                    }))
                    .flex_1()
                    .min_w_0()
                    .h(px(20.0))
                    .px(px(5.0))
                    .rounded(px(2.0))
                    .bg(rgba_color(theme.input_bg))
                    .border_1()
                    .border_color(rgba_color(theme.border_focus))
                    .flex()
                    .items_center()
                    .overflow_hidden()
                    .text_size(px(12.5))
                    .text_color(rgba_color(theme.text_primary))
                    .child(if edit.all_selected && !edit.text.is_empty() {
                        div()
                            .px(px(2.0))
                            .rounded(px(2.0))
                            .bg(rgba_color(theme.list_active_selection_bg))
                            .text_color(rgba_color(theme.list_active_selection_fg))
                            .child(SharedString::from(edit.text.clone()))
                            .into_any_element()
                    } else {
                        div()
                            .flex()
                            .items_center()
                            .child(SharedString::from(before.to_owned()))
                            .when(focused, |el| {
                                el.child(
                                    div()
                                        .w(px(1.5))
                                        .h(px(13.0))
                                        .bg(rgba_color(theme.text_strong)),
                                )
                            })
                            .child(SharedString::from(after.to_owned()))
                            .into_any_element()
                    }),
            )
            .into_any_element()
    }

    fn render_context_menu(
        &self,
        menu: &ContextMenuState,
        theme: &ThemeTokens,
        is_dark: bool,
        sidebar_width: f32,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let menu_w = 196.0_f32;
        let raw_x: f32 = menu.pos.x.into();
        let raw_y: f32 = menu.pos.y.into();
        let local_x = (raw_x - ACTIVITY_BAR_WIDTH_PX).clamp(6.0, (sidebar_width - menu_w - 6.0).max(6.0));
        let local_y = (raw_y - TITLEBAR_HEIGHT_PX).max(6.0);

        let bg = if is_dark {
            ColorRgba::from_rgb(0x252526)
        } else {
            ColorRgba::from_rgb(0xFFFFFF)
        };
        let border = if is_dark {
            ColorRgba::from_rgb(0x454545)
        } else {
            ColorRgba::from_rgb(0xCECECE)
        };

        let parent_for_new = if menu.is_dir {
            menu.rel_path.clone()
        } else {
            menu.rel_path
                .rsplit_once('/')
                .map(|(p, _)| p.to_owned())
                .unwrap_or_default()
        };
        let parent_for_rename = menu
            .rel_path
            .rsplit_once('/')
            .map(|(p, _)| p.to_owned())
            .unwrap_or_default();
        let current_name = menu
            .full_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_owned();

        let ws_id_nf = menu.ws_id.clone();
        let ws_root_nf = menu.ws_root.clone();
        let parent_nf = parent_for_new.clone();

        let ws_id_nd = menu.ws_id.clone();
        let ws_root_nd = menu.ws_root.clone();
        let parent_nd = parent_for_new;

        let ws_id_rn = menu.ws_id.clone();
        let ws_root_rn = menu.ws_root.clone();
        let rel_rn = menu.rel_path.clone();

        let full_del = menu.full_path.clone();
        let is_dir_del = menu.is_dir;

        let full_copy = menu.full_path.to_string_lossy().into_owned();
        let rel_copy = menu.rel_path.clone();
        let full_reveal = menu.full_path.clone();

        let menu_item = |id: &'static str,
                         label: &'static str,
                         shortcut: &'static str,
                         on_click: MouseDownCallback| {
            div()
                .id(id)
                .cursor_pointer()
                .w_full()
                .h(px(24.0))
                .px(px(10.0))
                .rounded(px(4.0))
                .flex()
                .items_center()
                .justify_between()
                .text_size(px(12.0))
                .text_color(rgba_color(theme.text_primary))
                .hover(|s| {
                    s.bg(rgba_color(theme.list_active_selection_bg))
                        .text_color(rgba_color(theme.list_active_selection_fg))
                })
                .on_mouse_down(MouseButton::Left, move |ev, window, app| {
                    on_click(ev, window, app);
                })
                .child(label)
                .when(!shortcut.is_empty(), |el| {
                    el.child(
                        div()
                            .text_size(px(10.5))
                            .text_color(rgba_color(theme.text_muted))
                            .child(shortcut),
                    )
                })
        };

        div()
            .id("explorer-context-menu")
            .occlude()
            .absolute()
            .left(px(local_x))
            .top(px(local_y))
            .w(px(menu_w))
            .p(px(4.0))
            .rounded(px(6.0))
            .bg(rgba_color(bg))
            .border_1()
            .border_color(rgba_color(border))
            .flex()
            .flex_col()
            .gap(px(1.0))
            .on_mouse_down_out(cx.listener(|this, _ev, _window, cx| {
                this.context_menu = None;
                cx.notify();
            }))
            .child(menu_item(
                "ctx-new-file",
                "New File...",
                "",
                Box::new(cx.listener(move |this, _ev, _window, cx| {
                    cx.stop_propagation();
                    this.start_inline_edit(
                        ws_id_nf.clone(),
                        ws_root_nf.clone(),
                        parent_nf.clone(),
                        None,
                        InlineEditKind::NewFile,
                        String::new(),
                        cx,
                    );
                })),
            ))
            .child(menu_item(
                "ctx-new-folder",
                "New Folder...",
                "",
                Box::new(cx.listener(move |this, _ev, _window, cx| {
                    cx.stop_propagation();
                    this.start_inline_edit(
                        ws_id_nd.clone(),
                        ws_root_nd.clone(),
                        parent_nd.clone(),
                        None,
                        InlineEditKind::NewFolder,
                        String::new(),
                        cx,
                    );
                })),
            ))
            .child(menu_item(
                "ctx-rename",
                "Rename",
                "F2",
                Box::new(cx.listener(move |this, _ev, _window, cx| {
                    cx.stop_propagation();
                    this.start_inline_edit(
                        ws_id_rn.clone(),
                        ws_root_rn.clone(),
                        parent_for_rename.clone(),
                        Some(rel_rn.clone()),
                        InlineEditKind::Rename,
                        current_name.clone(),
                        cx,
                    );
                })),
            ))
            .child(menu_item(
                "ctx-delete",
                "Delete",
                "⌘⌫",
                Box::new(cx.listener(move |this, _ev, _window, cx| {
                    cx.stop_propagation();
                    this.delete_path(&full_del, is_dir_del, cx);
                })),
            ))
            .child(
                div()
                    .w_full()
                    .h(px(1.0))
                    .my(px(3.0))
                    .bg(rgba_color(theme.border_subtle)),
            )
            .child(menu_item(
                "ctx-copy-path",
                "Copy Path",
                "",
                Box::new(cx.listener(move |this, _ev, _window, cx| {
                    cx.stop_propagation();
                    cx.write_to_clipboard(ClipboardItem::new_string(full_copy.clone()));
                    this.context_menu = None;
                    cx.notify();
                })),
            ))
            .child(menu_item(
                "ctx-copy-rel-path",
                "Copy Relative Path",
                "",
                Box::new(cx.listener(move |this, _ev, _window, cx| {
                    cx.stop_propagation();
                    cx.write_to_clipboard(ClipboardItem::new_string(rel_copy.clone()));
                    this.context_menu = None;
                    cx.notify();
                })),
            ))
            .child(menu_item(
                "ctx-reveal-finder",
                "Reveal in Finder",
                "",
                Box::new(cx.listener(move |this, _ev, _window, cx| {
                    cx.stop_propagation();
                    cx.reveal_path(&full_reveal);
                    this.context_menu = None;
                    cx.notify();
                })),
            ))
            .into_any_element()
    }

    fn render_explorer(
        &self,
        theme: &ThemeTokens,
        is_dark: bool,
        sidebar_width: f32,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let workspaces = self
            .ctx
            .workspaces
            .read()
            .map(|w| w.clone())
            .unwrap_or_default();
        let active_doc_path = self.ctx.docs.active_document().and_then(|id| {
            self.ctx
                .docs
                .list_tabs()
                .into_iter()
                .find(|t| t.document_id == id)
                .map(|t| t.resource.path)
        });

        // 1. Borderless 35px VS Code part title header
        let part_header = div()
            .w_full()
            .h(px(PANEL_HEADER_HEIGHT_PX))
            .flex_shrink_0()
            .pl(px(20.0))
            .pr(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(px(11.0))
                    .font_weight(gpui::FontWeight::NORMAL)
                    .text_color(rgba_color(theme.text_primary))
                    .child("EXPLORER"),
            )
            .child(
                div()
                    .id("explorer-open-folder-top")
                    .cursor_pointer()
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.open_folder_picker(cx);
                        }),
                    )
                    .child(codicon(
                        icon::WORKSPACE_OPEN,
                        14.0,
                        hsla_color(theme.text_muted),
                    )),
            );

        // 2. Empty workspace CTA ("No Folder Opened" + native Open Folder...)
        if workspaces.is_empty() {
            let empty_body = div()
                .flex_1()
                .px(px(16.0))
                .py(px(14.0))
                .flex()
                .flex_col()
                .gap(px(10.0))
                .child(
                    div()
                        .text_size(px(12.0))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(rgba_color(theme.text_primary))
                        .child("No Folder Opened"),
                )
                .child(
                    div()
                        .text_size(px(12.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child("You have not yet opened a workspace folder."),
                )
                .child(
                    div()
                        .id("explorer-empty-open-folder")
                        .cursor_pointer()
                        .w_full()
                        .h(px(28.0))
                        .rounded(px(4.0))
                        .bg(rgba_color(theme.accent_primary_button))
                        .hover(|s| s.opacity(0.9))
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(12.0))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(gpui::rgb(0xFFFFFF))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _ev, _window, cx| {
                                this.open_folder_picker(cx);
                            }),
                        )
                        .child("Open Folder..."),
                );

            return div()
                .relative()
                .size_full()
                .flex()
                .flex_col()
                .child(part_header)
                .child(empty_body);
        }

        // 3. Multi-workspace collapsible sections + dense 22px tree
        let mut tree = div()
            .id("sidebar-file-tree")
            .track_scroll(&self.tree_scroll_handle)
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col();

        let mut global_row_idx: usize = 0;

        for (ws_idx, ws) in workspaces.iter().enumerate() {
            let expanded = !self.collapsed_workspaces.contains(&ws.id);
            let ws_id_toggle = ws.id.clone();
            let ws_id_new_file = ws.id.clone();
            let ws_root_new_file = PathBuf::from(&ws.root.path);
            let ws_id_new_folder = ws.id.clone();
            let ws_root_new_folder = PathBuf::from(&ws.root.path);
            let ws_id_collapse = ws.id.clone();

            let header_icon_btn = |id: String,
                                   svg_path: &'static str,
                                   on_click: MouseDownCallback| {
                div()
                    .id(SharedString::from(id))
                    .cursor_pointer()
                    .w(px(20.0))
                    .h(px(20.0))
                    .rounded(px(3.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                    .on_mouse_down(MouseButton::Left, move |ev, window, app| {
                        on_click(ev, window, app);
                    })
                    .child(codicon(svg_path, 14.0, hsla_color(theme.text_muted)))
            };

            let section_header = div()
                .id(SharedString::from(format!("explorer-ws-section-{ws_idx}")))
                .cursor_pointer()
                .w_full()
                .h(px(TREE_ROW_HEIGHT_PX))
                .flex_shrink_0()
                .pl(px(4.0))
                .pr(px(4.0))
                .when(ws_idx > 0, |el| {
                    el.border_t_1().border_color(rgba_color(theme.border_subtle))
                })
                .flex()
                .items_center()
                .justify_between()
                .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _ev, _window, cx| {
                        if this.collapsed_workspaces.contains(&ws_id_toggle) {
                            this.collapsed_workspaces.remove(&ws_id_toggle);
                        } else {
                            this.collapsed_workspaces.insert(ws_id_toggle.clone());
                        }
                        cx.notify();
                    }),
                )
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .flex()
                        .items_center()
                        .gap(px(2.0))
                        .overflow_hidden()
                        .child(codicon(
                            if expanded {
                                icon::CHEVRON_DOWN
                            } else {
                                icon::CHEVRON_RIGHT
                            },
                            16.0,
                            hsla_color(theme.text_primary),
                        ))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .text_size(px(11.0))
                                .font_weight(gpui::FontWeight::BOLD)
                                .text_color(rgba_color(theme.text_primary))
                                .overflow_hidden()
                                .child(SharedString::from(ws.name.to_uppercase())),
                        ),
                )
                .child(
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(1.0))
                        .child(header_icon_btn(
                            format!("sidebar-new-file-{ws_idx}"),
                            icon::NEW_FILE,
                            Box::new(cx.listener(move |this, _ev, _window, cx| {
                                cx.stop_propagation();
                                this.start_inline_edit(
                                    ws_id_new_file.clone(),
                                    ws_root_new_file.clone(),
                                    String::new(),
                                    None,
                                    InlineEditKind::NewFile,
                                    String::new(),
                                    cx,
                                );
                            })),
                        ))
                        .child(header_icon_btn(
                            format!("sidebar-new-folder-{ws_idx}"),
                            icon::NEW_FOLDER,
                            Box::new(cx.listener(move |this, _ev, _window, cx| {
                                cx.stop_propagation();
                                this.start_inline_edit(
                                    ws_id_new_folder.clone(),
                                    ws_root_new_folder.clone(),
                                    String::new(),
                                    None,
                                    InlineEditKind::NewFolder,
                                    String::new(),
                                    cx,
                                );
                            })),
                        ))
                        .child(header_icon_btn(
                            format!("sidebar-refresh-tree-{ws_idx}"),
                            icon::REFRESH,
                            Box::new(cx.listener(|this, _ev, _window, cx| {
                                cx.stop_propagation();
                                this.refresh_tree();
                                this.refresh_scm();
                                cx.notify();
                            })),
                        ))
                        .child(header_icon_btn(
                            format!("sidebar-collapse-all-{ws_idx}"),
                            icon::COLLAPSE_ALL,
                            Box::new(cx.listener(move |this, _ev, _window, cx| {
                                cx.stop_propagation();
                                this.collapse_all_dirs(&ws_id_collapse, cx);
                            })),
                        ))
                        .child(header_icon_btn(
                            format!("sidebar-open-folder-{ws_idx}"),
                            icon::WORKSPACE_OPEN,
                            Box::new(cx.listener(|this, _ev, _window, cx| {
                                cx.stop_propagation();
                                this.open_folder_picker(cx);
                            })),
                        )),
                );

            tree = tree.child(section_header);

            if !expanded {
                continue;
            }

            // Root-level inline create input (New File / New Folder at workspace root)
            if let Some(edit) = &self.inline_edit
                && edit.ws_id == ws.id
                && edit.parent_rel.is_empty()
                && !matches!(edit.kind, InlineEditKind::Rename)
            {
                tree = tree.child(self.render_inline_edit_row(edit, 0, theme, window, cx));
            }

            let rows = self.flatten_workspace_tree(ws);
            if rows.is_empty() {
                tree = tree.child(
                    div()
                        .px(px(20.0))
                        .py(px(6.0))
                        .text_size(px(12.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child("No files in workspace."),
                );
            } else {
                for row in rows {
                    let row_idx = global_row_idx;
                    global_row_idx += 1;

                    // If this row is currently being renamed inline, render the inline input instead
                    if let Some(edit) = &self.inline_edit
                        && edit.ws_id == row.ws_id
                        && matches!(edit.kind, InlineEditKind::Rename)
                        && edit.target_rel.as_deref() == Some(row.entry.path.as_str())
                    {
                        tree = tree.child(self.render_inline_edit_row(
                            edit, row.depth, theme, window, cx,
                        ));
                        continue;
                    }

                    let indent = 8.0 + (row.depth as f32) * 16.0;
                    let rel_path = row.entry.path.clone();
                    let name = row.entry.name.clone();
                    let is_dir = row.entry.is_dir;
                    let full_path = row.ws_root.join(&rel_path);
                    let full_path_str = full_path.to_string_lossy().into_owned();

                    let is_kbd_selected = self
                        .selected_row_key
                        .as_ref()
                        .is_some_and(|(id, p)| id == &row.ws_id && p == &rel_path);
                    let is_active_file = !is_dir
                        && active_doc_path.as_deref() == Some(full_path_str.as_str());
                    let is_selected = is_kbd_selected || is_active_file;

                    let text_color = if is_selected {
                        rgba_color(theme.list_active_selection_fg)
                    } else {
                        rgba_color(theme.text_primary)
                    };
                    let chevron_color = if is_selected {
                        hsla_color(theme.list_active_selection_fg)
                    } else {
                        hsla_color(theme.text_muted)
                    };

                    let mut left_group = div()
                        .min_w_0()
                        .flex_1()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .overflow_hidden();

                    if is_dir {
                        left_group = left_group
                            .child(codicon(
                                if row.expanded {
                                    icon::CHEVRON_DOWN
                                } else {
                                    icon::CHEVRON_RIGHT
                                },
                                15.0,
                                chevron_color,
                            ))
                            .child(codicon(
                                if row.expanded {
                                    icon::FOLDER_OPENED
                                } else {
                                    icon::FOLDER
                                },
                                15.0,
                                hsla_color(folder_icon_color()),
                            ));
                    } else {
                        let (file_svg, file_col) = file_icon_spec(&name, is_dark);
                        left_group = left_group
                            .child(div().w(px(15.0)).flex_shrink_0())
                            .child(codicon(file_svg, 15.0, hsla_color(file_col)));
                    }

                    left_group = left_group.child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .text_size(px(13.0))
                            .text_color(text_color)
                            .overflow_hidden()
                            .child(SharedString::from(name.clone())),
                    );

                    let ws_id_click = row.ws_id.clone();
                    let ws_root_click = row.ws_root.clone();
                    let rel_click = rel_path.clone();
                    let full_click = full_path.clone();

                    let ws_id_ctx = row.ws_id.clone();
                    let ws_root_ctx = row.ws_root.clone();
                    let rel_ctx = rel_path.clone();
                    let full_ctx = full_path.clone();

                    let drag_payload = DraggedWorkspaceFile {
                        full_path: full_path_str,
                        label: name,
                    };

                    let mut item = div()
                        .id(SharedString::from(format!("tree-row-{row_idx}")))
                        .cursor_pointer()
                        .w_full()
                        .h(px(TREE_ROW_HEIGHT_PX))
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .justify_between()
                        .pl(px(indent))
                        .pr(px(8.0))
                        .bg(if is_selected {
                            rgba_color(theme.list_active_selection_bg)
                        } else {
                            gpui::rgba(0x0000_0000)
                        })
                        .hover(|s| {
                            if is_selected {
                                s.bg(rgba_color(theme.list_active_selection_bg))
                            } else {
                                s.bg(rgba_color(theme.list_hover_bg))
                            }
                        })
                        .on_drag(drag_payload, |drag: &DraggedWorkspaceFile, _offset, _window, cx| {
                            let label = SharedString::from(drag.label.clone());
                            cx.new(|_| DragFileGhost { label })
                        })
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, window, cx| {
                                this.context_menu = None;
                                this.selected_row_key =
                                    Some((ws_id_click.clone(), rel_click.clone()));
                                if is_dir {
                                    window.focus(&this.focus_handle);
                                    this.toggle_dir(&ws_id_click, &ws_root_click, &rel_click, cx);
                                } else {
                                    let _ = this.ctx.open_file(&full_click);
                                    cx.notify();
                                }
                            }),
                        )
                        .on_mouse_down(
                            MouseButton::Right,
                            cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                                cx.stop_propagation();
                                window.focus(&this.focus_handle);
                                this.selected_row_key =
                                    Some((ws_id_ctx.clone(), rel_ctx.clone()));
                                this.context_menu = Some(ContextMenuState {
                                    pos: ev.position,
                                    ws_id: ws_id_ctx.clone(),
                                    ws_root: ws_root_ctx.clone(),
                                    rel_path: rel_ctx.clone(),
                                    full_path: full_ctx.clone(),
                                    is_dir,
                                });
                                cx.notify();
                            }),
                        )
                        .child(left_group);

                    if let Some(gs) = row.entry.git_status {
                        let (ch, col) = git_badge(gs, theme);
                        item = item.child(
                            div()
                                .flex_shrink_0()
                                .pl(px(6.0))
                                .text_size(px(11.0))
                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                .text_color(rgba_color(col))
                                .child(ch),
                        );
                    }

                    tree = tree.child(item);

                    // Inline create row nested right below an expanded folder
                    if is_dir
                        && row.expanded
                        && let Some(edit) = &self.inline_edit
                        && edit.ws_id == row.ws_id
                        && edit.parent_rel == rel_path
                        && !matches!(edit.kind, InlineEditKind::Rename)
                    {
                        tree = tree.child(self.render_inline_edit_row(
                            edit,
                            row.depth + 1,
                            theme,
                            window,
                            cx,
                        ));
                    }
                }
            }
        }

        let mut container = div()
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .child(part_header)
            .child(tree);

        if let Some(menu) = &self.context_menu {
            container = container.child(self.render_context_menu(
                menu,
                theme,
                is_dark,
                sidebar_width,
                cx,
            ));
        }

        container
    }

    fn render_search(
        &self,
        theme: &ThemeTokens,
        is_dark: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let search_focused = self.search_focus_handle.is_focused(window);
        let root_path = self
            .ctx
            .current_workspace()
            .map(|w| w.root.path)
            .unwrap_or_default();

        let header = div()
            .w_full()
            .h(px(PANEL_HEADER_HEIGHT_PX))
            .flex_shrink_0()
            .pl(px(20.0))
            .pr(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(px(11.0))
                    .text_color(rgba_color(theme.text_primary))
                    .child("SEARCH"),
            );

        let cursor_pos = self.search_cursor.min(self.search_query.len());
        let before = &self.search_query[..cursor_pos];
        let after = &self.search_query[cursor_pos..];

        let toggle_btn = |id: &'static str,
                          svg_path: &'static str,
                          active: bool,
                          on_click: MouseDownCallback| {
            div()
                .id(id)
                .cursor_pointer()
                .w(px(20.0))
                .h(px(20.0))
                .rounded(px(3.0))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .bg(if active {
                    rgba_color(theme.accent_primary_button)
                } else {
                    gpui::rgba(0x0000_0000)
                })
                .hover(|s| {
                    if active {
                        s.bg(rgba_color(theme.accent_primary_button))
                    } else {
                        s.bg(rgba_color(theme.command_center_hover_bg))
                    }
                })
                .on_mouse_down(MouseButton::Left, move |ev, window, app| {
                    on_click(ev, window, app);
                })
                .child(codicon(
                    svg_path,
                    14.0,
                    if active {
                        hsla_color(ColorRgba::from_rgb(0xFFFFFF))
                    } else {
                        hsla_color(theme.text_muted)
                    },
                ))
        };

        let mut search_input = div()
            .id("sidebar-search-input")
            .track_focus(&self.search_focus_handle)
            .on_key_down(cx.listener(Self::handle_search_key_down))
            .cursor_text()
            .mx(px(10.0))
            .mb(px(6.0))
            .h(px(26.0))
            .px(px(6.0))
            .rounded(px(3.0))
            .bg(rgba_color(theme.input_bg))
            .border_1()
            .border_color(if search_focused {
                rgba_color(theme.border_focus)
            } else {
                rgba_color(theme.input_border)
            })
            .flex()
            .items_center()
            .gap(px(4.0))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, window, cx| {
                    window.focus(&this.search_focus_handle);
                    cx.notify();
                }),
            )
            .child(codicon(icon::SEARCH, 14.0, hsla_color(theme.text_muted)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    .flex()
                    .items_center()
                    .text_size(px(12.5))
                    .child(if self.search_query.is_empty() {
                        div()
                            .flex()
                            .items_center()
                            .when(search_focused, |el| {
                                el.child(
                                    div()
                                        .w(px(1.5))
                                        .h(px(14.0))
                                        .mr(px(1.0))
                                        .bg(rgba_color(theme.text_strong)),
                                )
                            })
                            .child(
                                div()
                                    .text_color(rgba_color(theme.input_placeholder))
                                    .child("Search"),
                            )
                            .into_any_element()
                    } else if self.search_all_selected {
                        div()
                            .px(px(2.0))
                            .rounded(px(2.0))
                            .bg(rgba_color(theme.list_active_selection_bg))
                            .text_color(rgba_color(theme.list_active_selection_fg))
                            .child(SharedString::from(self.search_query.clone()))
                            .into_any_element()
                    } else {
                        div()
                            .flex()
                            .items_center()
                            .text_color(rgba_color(theme.text_primary))
                            .child(SharedString::from(before.to_owned()))
                            .when(search_focused, |el| {
                                el.child(
                                    div()
                                        .w(px(1.5))
                                        .h(px(14.0))
                                        .bg(rgba_color(theme.text_strong)),
                                )
                            })
                            .child(SharedString::from(after.to_owned()))
                            .into_any_element()
                    }),
            );

        if !self.search_query.is_empty() {
            search_input = search_input.child(
                div()
                    .id("sidebar-search-clear")
                    .cursor_pointer()
                    .w(px(18.0))
                    .h(px(18.0))
                    .rounded(px(3.0))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, window, cx| {
                            cx.stop_propagation();
                            this.search_query.clear();
                            this.search_cursor = 0;
                            this.search_all_selected = false;
                            this.search_results.clear();
                            window.focus(&this.search_focus_handle);
                            cx.notify();
                        }),
                    )
                    .child(codicon(icon::CLOSE, 13.0, hsla_color(theme.text_muted))),
            );
        }

        // Case-Sensitive, Whole Word, Regex toggle row
        let toggles_row = div()
            .mx(px(10.0))
            .mb(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(px(10.5))
                    .text_color(rgba_color(theme.text_muted))
                    .child(if self.search_query.is_empty() {
                        SharedString::from("Options")
                    } else {
                        SharedString::from(format!("{} results", self.search_results.len()))
                    }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(3.0))
                    .child(toggle_btn(
                        "search-toggle-case",
                        icon::CASE_SENSITIVE,
                        self.search_case_sensitive,
                        Box::new(cx.listener(|this, _ev, _window, cx| {
                            this.search_case_sensitive = !this.search_case_sensitive;
                            this.trigger_search(cx);
                        })),
                    ))
                    .child(toggle_btn(
                        "search-toggle-word",
                        icon::WHOLE_WORD,
                        self.search_whole_word,
                        Box::new(cx.listener(|this, _ev, _window, cx| {
                            this.search_whole_word = !this.search_whole_word;
                            this.trigger_search(cx);
                        })),
                    ))
                    .child(toggle_btn(
                        "search-toggle-regex",
                        icon::REGEX,
                        self.search_regex,
                        Box::new(cx.listener(|this, _ev, _window, cx| {
                            this.search_regex = !this.search_regex;
                            this.trigger_search(cx);
                        })),
                    )),
            );

        let mut results_list = div()
            .id("sidebar-search-results")
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col();

        if self.search_query.is_empty() {
            results_list = results_list.child(
                div()
                    .px(px(14.0))
                    .py(px(6.0))
                    .text_size(px(12.0))
                    .text_color(rgba_color(theme.text_muted))
                    .child("Type to search across workspace files."),
            );
        } else if self.search_results.is_empty() {
            results_list = results_list.child(
                div()
                    .px(px(14.0))
                    .py(px(6.0))
                    .text_size(px(12.0))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No results found."),
            );
        } else {
            for (idx, m) in self.search_results.iter().enumerate() {
                let path = PathBuf::from(&m.resource.path);
                let rel_label = m
                    .resource
                    .path
                    .strip_prefix(&root_path)
                    .map(|s| s.trim_start_matches('/'))
                    .unwrap_or(&m.resource.path)
                    .to_owned();
                let file_name = rel_label.rsplit('/').next().unwrap_or(&rel_label);
                let (file_svg, file_col) = file_icon_spec(file_name, is_dark);
                let line_num = m.line;
                let snippet = m.line_text.trim().to_owned();

                results_list = results_list.child(
                    div()
                        .id(SharedString::from(format!("search-match-{idx}")))
                        .cursor_pointer()
                        .w_full()
                        .h(px(TREE_ROW_HEIGHT_PX))
                        .flex_shrink_0()
                        .px(px(10.0))
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _window, cx| {
                                let _ = this.ctx.open_file_at_line(&path, Some(line_num));
                                cx.notify();
                            }),
                        )
                        .child(codicon(file_svg, 14.0, hsla_color(file_col)))
                        .child(
                            div()
                                .flex_shrink_0()
                                .text_size(px(12.0))
                                .text_color(rgba_color(theme.text_primary))
                                .overflow_hidden()
                                .child(SharedString::from(format!("{rel_label}:{line_num}"))),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(11.0))
                                .text_color(rgba_color(theme.text_muted))
                                .overflow_hidden()
                                .child(SharedString::from(snippet)),
                        ),
                );
            }
        }

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(header)
            .child(search_input)
            .child(toggles_row)
            .child(results_list)
    }

    fn render_source_control(
        &self,
        theme: &ThemeTokens,
        is_dark: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let header = div()
            .w_full()
            .h(px(PANEL_HEADER_HEIGHT_PX))
            .flex_shrink_0()
            .pl(px(20.0))
            .pr(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(px(11.0))
                    .text_color(rgba_color(theme.text_primary))
                    .child("SOURCE CONTROL"),
            )
            .child(
                div()
                    .id("scm-refresh-btn")
                    .cursor_pointer()
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.refresh_scm();
                            cx.notify();
                        }),
                    )
                    .child(codicon(icon::REFRESH, 14.0, hsla_color(theme.text_muted))),
            );

        let mut list = div()
            .id("scm-changes-list")
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col();

        // 1. STAGED CHANGES section
        let staged_header = div()
            .id("scm-staged-header")
            .cursor_pointer()
            .w_full()
            .h(px(TREE_ROW_HEIGHT_PX))
            .flex_shrink_0()
            .pl(px(4.0))
            .pr(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, _window, cx| {
                    this.staged_section_expanded = !this.staged_section_expanded;
                    cx.notify();
                }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .child(codicon(
                        if self.staged_section_expanded {
                            icon::CHEVRON_DOWN
                        } else {
                            icon::CHEVRON_RIGHT
                        },
                        16.0,
                        hsla_color(theme.text_primary),
                    ))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .font_weight(gpui::FontWeight::BOLD)
                            .text_color(rgba_color(theme.text_primary))
                            .child("STAGED CHANGES"),
                    ),
            )
            .child(
                div()
                    .h(px(16.0))
                    .min_w(px(18.0))
                    .px(px(5.0))
                    .rounded(px(Radii::PILL))
                    .bg(rgba_color(theme.surface_2))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(10.0))
                    .text_color(rgba_color(theme.text_primary))
                    .child(SharedString::from(self.scm_staged_diffs.len().to_string())),
            );

        if !self.scm_staged_diffs.is_empty() {
            list = list.child(staged_header);
            if self.staged_section_expanded {
                for (idx, diff) in self.scm_staged_diffs.iter().enumerate() {
                    let rel_path = diff.resource.path.clone();
                    let file_name = rel_path.rsplit('/').next().unwrap_or(&rel_path).to_owned();
                    let (file_svg, file_col) = file_icon_spec(&file_name, is_dark);
                    let (badge, col) = diff_kind_badge(diff.change_kind, theme);
                    let unstage_path = rel_path.clone();

                    list = list.child(
                        div()
                            .id(SharedString::from(format!("scm-staged-file-{idx}")))
                            .cursor_pointer()
                            .w_full()
                            .h(px(TREE_ROW_HEIGHT_PX))
                            .flex_shrink_0()
                            .pl(px(18.0))
                            .pr(px(6.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(4.0))
                            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    this.ctx.open_diff_tab();
                                    this.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                                    cx.notify();
                                }),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .overflow_hidden()
                                    .child(codicon(file_svg, 15.0, hsla_color(file_col)))
                                    .child(
                                        div()
                                            .min_w_0()
                                            .flex_1()
                                            .text_size(px(13.0))
                                            .text_color(rgba_color(theme.text_primary))
                                            .overflow_hidden()
                                            .child(SharedString::from(file_name)),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(3.0))
                                    .child(
                                        div()
                                            .id(SharedString::from(format!("scm-unstage-{idx}")))
                                            .cursor_pointer()
                                            .w(px(18.0))
                                            .h(px(18.0))
                                            .rounded(px(3.0))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .hover(|s| {
                                                s.bg(rgba_color(theme.command_center_hover_bg))
                                            })
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(move |this, _ev, _window, cx| {
                                                    cx.stop_propagation();
                                                    this.run_git_action(
                                                        &["reset", "HEAD", "--", &unstage_path],
                                                        cx,
                                                    );
                                                }),
                                            )
                                            .child(codicon(
                                                icon::MINUS,
                                                13.0,
                                                hsla_color(theme.text_muted),
                                            )),
                                    )
                                    .child(
                                        div()
                                            .w(px(12.0))
                                            .text_size(px(11.0))
                                            .font_weight(gpui::FontWeight::SEMIBOLD)
                                            .text_color(rgba_color(col))
                                            .child(badge),
                                    ),
                            ),
                    );
                }
            }
        }

        // 2. CHANGES (unstaged / working tree) section
        let changes_header = div()
            .id("scm-changes-header")
            .cursor_pointer()
            .w_full()
            .h(px(TREE_ROW_HEIGHT_PX))
            .flex_shrink_0()
            .pl(px(4.0))
            .pr(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, _window, cx| {
                    this.changes_section_expanded = !this.changes_section_expanded;
                    cx.notify();
                }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .child(codicon(
                        if self.changes_section_expanded {
                            icon::CHEVRON_DOWN
                        } else {
                            icon::CHEVRON_RIGHT
                        },
                        16.0,
                        hsla_color(theme.text_primary),
                    ))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .font_weight(gpui::FontWeight::BOLD)
                            .text_color(rgba_color(theme.text_primary))
                            .child("CHANGES"),
                    ),
            )
            .child(
                div()
                    .h(px(16.0))
                    .min_w(px(18.0))
                    .px(px(5.0))
                    .rounded(px(Radii::PILL))
                    .bg(rgba_color(theme.surface_2))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(10.0))
                    .text_color(rgba_color(theme.text_primary))
                    .child(SharedString::from(self.scm_working_diffs.len().to_string())),
            );

        list = list.child(changes_header);

        if self.changes_section_expanded {
            if self.scm_working_diffs.is_empty() && self.scm_staged_diffs.is_empty() {
                list = list.child(
                    div()
                        .px(px(20.0))
                        .py(px(8.0))
                        .text_size(px(12.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child("No pending changes."),
                );
            } else {
                for (idx, diff) in self.scm_working_diffs.iter().enumerate() {
                    let rel_path = diff.resource.path.clone();
                    let file_name = rel_path.rsplit('/').next().unwrap_or(&rel_path).to_owned();
                    let (file_svg, file_col) = file_icon_spec(&file_name, is_dark);
                    let (badge, col) = diff_kind_badge(diff.change_kind, theme);
                    let stage_path = rel_path.clone();
                    let discard_path = rel_path.clone();

                    list = list.child(
                        div()
                            .id(SharedString::from(format!("scm-file-{idx}")))
                            .cursor_pointer()
                            .w_full()
                            .h(px(TREE_ROW_HEIGHT_PX))
                            .flex_shrink_0()
                            .pl(px(18.0))
                            .pr(px(6.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(4.0))
                            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    this.ctx.open_diff_tab();
                                    this.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                                    cx.notify();
                                }),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .overflow_hidden()
                                    .child(codicon(file_svg, 15.0, hsla_color(file_col)))
                                    .child(
                                        div()
                                            .min_w_0()
                                            .flex_1()
                                            .text_size(px(13.0))
                                            .text_color(rgba_color(theme.text_primary))
                                            .overflow_hidden()
                                            .child(SharedString::from(file_name)),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(2.0))
                                    .child(
                                        div()
                                            .id(SharedString::from(format!("scm-discard-{idx}")))
                                            .cursor_pointer()
                                            .w(px(18.0))
                                            .h(px(18.0))
                                            .rounded(px(3.0))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .hover(|s| {
                                                s.bg(rgba_color(theme.command_center_hover_bg))
                                            })
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(move |this, _ev, _window, cx| {
                                                    cx.stop_propagation();
                                                    this.run_git_action(
                                                        &["checkout", "--", &discard_path],
                                                        cx,
                                                    );
                                                }),
                                            )
                                            .child(codicon(
                                                icon::DISCARD,
                                                13.0,
                                                hsla_color(theme.text_muted),
                                            )),
                                    )
                                    .child(
                                        div()
                                            .id(SharedString::from(format!("scm-stage-{idx}")))
                                            .cursor_pointer()
                                            .w(px(18.0))
                                            .h(px(18.0))
                                            .rounded(px(3.0))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .hover(|s| {
                                                s.bg(rgba_color(theme.command_center_hover_bg))
                                            })
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(move |this, _ev, _window, cx| {
                                                    cx.stop_propagation();
                                                    this.run_git_action(
                                                        &["add", "--", &stage_path],
                                                        cx,
                                                    );
                                                }),
                                            )
                                            .child(codicon(
                                                icon::PLUS,
                                                13.0,
                                                hsla_color(theme.text_muted),
                                            )),
                                    )
                                    .child(
                                        div()
                                            .w(px(12.0))
                                            .text_size(px(11.0))
                                            .font_weight(gpui::FontWeight::SEMIBOLD)
                                            .text_color(rgba_color(col))
                                            .child(badge),
                                    ),
                            ),
                    );
                }
            }
        }

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(header)
            .child(list)
    }

    fn render_ade_sidebar(
        &self,
        theme: &ThemeTokens,
        is_dark: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let workspaces = self
            .ctx
            .workspaces
            .read()
            .map(|w| w.clone())
            .unwrap_or_default();
        let active_ws_id = self
            .ctx
            .active_workspace
            .read()
            .ok()
            .and_then(|g| g.clone());
        let active_center_session = self
            .ctx
            .active_center_session
            .read()
            .ok()
            .and_then(|g| g.clone());
        let hosts = self.ctx.remote.list_hosts();

        let ade_accent_fg = if is_dark {
            ColorRgba::from_rgb(0x60A5FA)
        } else {
            ColorRgba::from_rgb(0x1D4ED8)
        };
        let ade_accent_bg = if is_dark {
            ColorRgba::from_rgba(96, 165, 250, 36)
        } else {
            ColorRgba::from_rgba(29, 78, 216, 26)
        };
        let ade_accent_border = if is_dark {
            ColorRgba::from_rgba(96, 165, 250, 102)
        } else {
            ColorRgba::from_rgba(29, 78, 216, 82)
        };

        // 1. Top controls row (padding: 6px 8px, gap: 5px) — exact legacy-electron-v1.1.0 parity
        let controls_row = div()
            .w_full()
            .px(px(8.0))
            .py(px(6.0))
            .flex_shrink_0()
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .gap(px(5.0))
            .child(
                div()
                    .id("ade-add-folder-btn")
                    .cursor_pointer()
                    .flex_1()
                    .h(px(24.0))
                    .px(px(8.0))
                    .rounded(px(5.0))
                    .bg(rgba_color(ade_accent_bg))
                    .border_1()
                    .border_color(rgba_color(ade_accent_border))
                    .hover(|s| s.opacity(0.9))
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap(px(5.0))
                    .text_size(px(11.0))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(rgba_color(ade_accent_fg))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.open_folder_picker(cx);
                        }),
                    )
                    .child(codicon(icon::ADD, 13.0, hsla_color(ade_accent_fg)))
                    .child("Add Folder"),
            )
            .child(
                div()
                    .id("ade-open-cloud-studio")
                    .cursor_pointer()
                    .w(px(24.0))
                    .h(px(24.0))
                    .flex_shrink_0()
                    .rounded(px(5.0))
                    .border_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.ctx.open_cloud_hosts_tab();
                            cx.notify();
                        }),
                    )
                    .child(codicon(icon::CLOUD, 14.0, hsla_color(theme.cloud_pill_fg))),
            )
            .child(
                div()
                    .id("ade-refresh-btn")
                    .cursor_pointer()
                    .w(px(24.0))
                    .h(px(24.0))
                    .flex_shrink_0()
                    .rounded(px(5.0))
                    .border_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.refresh_tree();
                            let sessions = this.ctx.sessions.clone();
                            let ui_events = this.ctx.ui_events.clone();
                            this.ctx.tokio.spawn(async move {
                                let _ = sessions.discover_local_sessions(None).await;
                                let _ = ui_events.send(UiRefreshEvent::SessionChanged);
                            });
                            this.refresh_ade_sessions(cx);
                            cx.notify();
                        }),
                    )
                    .child(codicon(icon::REFRESH, 13.0, hsla_color(theme.text_muted))),
            );

        let mut scroll = div()
            .id("ade-sidebar-scroll")
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col();

        // 2. Expandable Workspace -> Worktrees & Sessions Tree (26px rows)
        if workspaces.is_empty() {
            scroll = scroll.child(
                div()
                    .px(px(14.0))
                    .py(px(12.0))
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        div()
                            .text_size(px(12.0))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_primary))
                            .child("No Workspaces"),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(rgba_color(theme.text_muted))
                            .child("Add a local or remote workspace folder to organize worktrees and AI sessions."),
                    ),
            );
        } else {
            for (ws_idx, ws) in workspaces.iter().enumerate() {
                let is_active_ws = active_ws_id.as_ref() == Some(&ws.id) || ws.active;
                let is_expanded = !self.ade_collapsed_workspaces.contains(&ws.id);
                let is_remote = !ws.root.is_local();
                let ws_os_kind = if is_remote {
                    hosts
                        .iter()
                        .find(|h| h.id == ws.root.host)
                        .map(|h| contract_os_to_icon_kind(h.os, &h.alias))
                        .unwrap_or(OsIconKind::Ubuntu)
                } else {
                    local_os_icon_kind()
                };

                let worktrees = self
                    .ade_worktrees
                    .get(&ws.id)
                    .cloned()
                    .unwrap_or_default();
                let ws_sessions: Vec<&SessionSummary> = self
                    .ade_sessions
                    .iter()
                    .filter(|s| session_belongs_to_workspace(&s.cwd, &ws.root.path))
                    .collect();

                let ws_id_toggle = ws.id.clone();
                let ws_id_select = ws.id.clone();
                let ws_cwd_new = ws.root.path.clone();
                let ws_host_new = ws.root.host.clone();

                let mut ws_row = div()
                    .id(SharedString::from(format!("ade-ws-{ws_idx}")))
                    .cursor_pointer()
                    .w_full()
                    .h(px(26.0))
                    .flex_shrink_0()
                    .pl(px(6.0))
                    .pr(px(6.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(4.0))
                    .bg(if is_active_ws {
                        rgba_color(theme.list_inactive_selection_bg)
                    } else {
                        gpui::rgba(0x0000_0000)
                    })
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _window, cx| {
                            if this.ade_collapsed_workspaces.contains(&ws_id_toggle) {
                                this.ade_collapsed_workspaces.remove(&ws_id_toggle);
                            } else {
                                this.ade_collapsed_workspaces.insert(ws_id_toggle.clone());
                            }
                            this.select_workspace(ws_id_select.clone(), cx);
                        }),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .overflow_hidden()
                            .child(codicon(
                                if is_expanded {
                                    icon::CHEVRON_DOWN
                                } else {
                                    icon::CHEVRON_RIGHT
                                },
                                14.0,
                                hsla_color(theme.text_muted),
                            ))
                            .child(color_svg_icon(os_icon_path(ws_os_kind, is_dark), 16.0))
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .text_size(px(12.5))
                                    .font_weight(if is_active_ws {
                                        gpui::FontWeight::SEMIBOLD
                                    } else {
                                        gpui::FontWeight::MEDIUM
                                    })
                                    .text_color(rgba_color(theme.text_primary))
                                    .overflow_hidden()
                                    .child(SharedString::from(ws.name.clone())),
                            ),
                    );

                let mut badges = div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(3.0));

                if is_remote {
                    badges = badges.child(
                        div()
                            .h(px(16.0))
                            .px(px(5.0))
                            .rounded(px(Radii::PILL))
                            .bg(rgba_color(theme.cloud_pill_bg))
                            .border_1()
                            .border_color(rgba_color(theme.cloud_pill_border))
                            .flex()
                            .items_center()
                            .text_size(px(9.5))
                            .text_color(rgba_color(theme.cloud_pill_fg))
                            .child(SharedString::from(ws.root.host.as_str().to_owned())),
                    );
                }

                if worktrees.len() > 1 {
                    badges = badges.child(
                        div()
                            .h(px(16.0))
                            .px(px(5.0))
                            .rounded(px(Radii::PILL))
                            .bg(rgba_color(theme.surface_2))
                            .flex()
                            .items_center()
                            .text_size(px(9.5))
                            .text_color(rgba_color(ade_accent_fg))
                            .child(SharedString::from(format!("{} wt", worktrees.len()))),
                    );
                }

                if !ws_sessions.is_empty() {
                    badges = badges.child(
                        div()
                            .h(px(16.0))
                            .min_w(px(16.0))
                            .px(px(4.0))
                            .rounded(px(Radii::PILL))
                            .bg(rgba_color(theme.surface_2))
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_size(px(9.5))
                            .text_color(rgba_color(theme.text_muted))
                            .child(SharedString::from(ws_sessions.len().to_string())),
                    );
                }

                badges = badges.child(
                    div()
                        .id(SharedString::from(format!("ade-ws-new-session-{ws_idx}")))
                        .cursor_pointer()
                        .w(px(20.0))
                        .h(px(20.0))
                        .rounded(px(4.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _window, cx| {
                                cx.stop_propagation();
                                this.create_new_session_in_workspace(
                                    ws_cwd_new.clone(),
                                    ws_host_new.clone(),
                                    cx,
                                );
                            }),
                        )
                        .child(codicon(icon::ADD, 13.0, hsla_color(theme.text_muted))),
                );

                ws_row = ws_row.child(badges);
                scroll = scroll.child(ws_row);

                if !is_expanded {
                    continue;
                }

                // Child Group 1: Git Worktrees (skip single main worktree if only 1 exists to keep deck clean,
                // or show all when >= 1 worktrees exist)
                for (wt_idx, wt) in worktrees.iter().enumerate() {
                    let wt_branch = wt
                        .branch
                        .clone()
                        .unwrap_or_else(|| "detached".to_owned());
                    let wt_path = wt.path.clone();
                    let wt_title = format!("wt:{wt_branch}");

                    scroll = scroll.child(
                        div()
                            .id(SharedString::from(format!("ade-wt-{ws_idx}-{wt_idx}")))
                            .cursor_pointer()
                            .w_full()
                            .h(px(24.0))
                            .flex_shrink_0()
                            .pl(px(24.0))
                            .pr(px(8.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(6.0))
                            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _ev, _window, cx| {
                                    if let Ok(mut reg) = this.ctx.terminals.write() {
                                        let req = SpawnTerminalRequest {
                                            host: HostId::local(),
                                            cwd: Some(wt_path.clone()),
                                            title: Some(wt_title.clone()),
                                            ..Default::default()
                                        };
                                        let _ = reg.spawn(req);
                                    }
                                    if let Ok(mut layout) = this.ctx.layout.write() {
                                        layout.active_memory_mut().bottom_open = true;
                                    }
                                    this.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
                                    this.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                                    cx.notify();
                                }),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .overflow_hidden()
                                    .child(codicon(
                                        icon::GIT_BRANCH,
                                        13.0,
                                        hsla_color(ade_accent_fg),
                                    ))
                                    .child(
                                        div()
                                            .min_w_0()
                                            .flex_1()
                                            .text_size(px(11.5))
                                            .text_color(rgba_color(theme.text_muted))
                                            .overflow_hidden()
                                            .child(SharedString::from(wt_branch)),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .text_size(px(9.5))
                                    .text_color(rgba_color(theme.text_muted))
                                    .child("wt"),
                            ),
                    );
                }

                // Child Group 2: Real Discovered & Active AI Sessions for this workspace
                for (sess_idx, sess) in ws_sessions.iter().take(25).enumerate() {
                    let sid = sess.id.clone();
                    let is_active_sess = active_center_session.as_ref() == Some(&sess.id);
                    let rel_time = format_relative_time(sess.updated_at_ms);

                    scroll = scroll.child(
                        div()
                            .id(SharedString::from(format!(
                                "ade-session-{ws_idx}-{sess_idx}"
                            )))
                            .cursor_pointer()
                            .w_full()
                            .h(px(26.0))
                            .flex_shrink_0()
                            .pl(px(24.0))
                            .pr(px(8.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(6.0))
                            .bg(if is_active_sess {
                                rgba_color(theme.list_active_selection_bg)
                            } else {
                                gpui::rgba(0x0000_0000)
                            })
                            .hover(|s| {
                                if is_active_sess {
                                    s.bg(rgba_color(theme.list_active_selection_bg))
                                } else {
                                    s.bg(rgba_color(theme.list_hover_bg))
                                }
                            })
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _ev, _window, cx| {
                                    this.ctx.open_session_in_center(sid.clone());
                                    cx.notify();
                                }),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .overflow_hidden()
                                    .child(color_svg_icon(
                                        engine_icon_path(sess.engine, is_dark),
                                        15.0,
                                    ))
                                    .child(
                                        div()
                                            .min_w_0()
                                            .flex_1()
                                            .text_size(px(12.0))
                                            .text_color(if is_active_sess {
                                                rgba_color(theme.list_active_selection_fg)
                                            } else {
                                                rgba_color(theme.text_primary)
                                            })
                                            .overflow_hidden()
                                            .child(SharedString::from(sess.title.clone())),
                                    ),
                            )
                            .when(!rel_time.is_empty(), |el| {
                                el.child(
                                    div()
                                        .flex_shrink_0()
                                        .text_size(px(10.0))
                                        .text_color(if is_active_sess {
                                            rgba_color(theme.list_active_selection_fg)
                                        } else {
                                            rgba_color(theme.text_muted)
                                        })
                                        .child(SharedString::from(rel_time)),
                                )
                            }),
                    );
                }
            }
        }

        // 3. CLOUD HOSTS section header (22px)
        scroll = scroll.child(
            div()
                .w_full()
                .h(px(TREE_ROW_HEIGHT_PX))
                .mt(px(8.0))
                .flex_shrink_0()
                .px(px(10.0))
                .border_t_1()
                .border_color(rgba_color(theme.border_subtle))
                .flex()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .text_size(px(11.0))
                        .font_weight(gpui::FontWeight::BOLD)
                        .text_color(rgba_color(theme.text_primary))
                        .child("CLOUD HOSTS"),
                )
                .child(
                    div()
                        .text_size(px(10.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child(SharedString::from(hosts.len().to_string())),
                ),
        );

        // 4. Compact 26px Cloud Host rows with verbatim full-color OS icons
        if hosts.is_empty() {
            scroll = scroll.child(
                div()
                    .px(px(14.0))
                    .py(px(6.0))
                    .text_size(px(12.0))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No cloud hosts configured."),
            );
        } else {
            let active_host_id = self
                .ctx
                .active_host
                .read()
                .map(|h| h.clone())
                .unwrap_or_default();

            for (idx, host) in hosts.iter().enumerate() {
                let host_id = host.id.clone();
                let host_spec = host.clone();
                let is_active_host = active_host_id == host.id;
                let display_name = if !host.alias.is_empty() {
                    host.alias.clone()
                } else if !host.name.is_empty() {
                    host.name.clone()
                } else {
                    host.hostname.clone()
                };
                let hint = format!("{} {} {}", host.alias, host.name, host.hostname);
                let os_kind = contract_os_to_icon_kind(host.os, &hint);

                scroll = scroll.child(
                    div()
                        .id(SharedString::from(format!("ade-host-{idx}")))
                        .cursor_pointer()
                        .w_full()
                        .h(px(26.0))
                        .flex_shrink_0()
                        .px(px(10.0))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .bg(if is_active_host {
                            rgba_color(theme.list_inactive_selection_bg)
                        } else {
                            gpui::rgba(0x0000_0000)
                        })
                        .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _window, cx| {
                                if let Ok(mut ah) = this.ctx.active_host.write() {
                                    *ah = host_id.clone();
                                }
                                this.ctx.open_cloud_hosts_tab();
                                cx.notify();
                            }),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .overflow_hidden()
                                .child(color_svg_icon(os_icon_path(os_kind, is_dark), 16.0))
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .text_size(px(12.5))
                                        .text_color(rgba_color(theme.text_primary))
                                        .overflow_hidden()
                                        .child(SharedString::from(display_name)),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .flex_shrink_0()
                                .child(
                                    div()
                                        .w(px(6.0))
                                        .h(px(6.0))
                                        .rounded(px(Radii::PILL))
                                        .bg(if is_active_host {
                                            rgba_color(theme.success)
                                        } else {
                                            rgba_color(theme.text_muted)
                                        }),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("ade-host-ssh-{idx}")))
                                        .cursor_pointer()
                                        .w(px(20.0))
                                        .h(px(20.0))
                                        .rounded(px(3.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .hover(|s| {
                                            s.bg(rgba_color(theme.command_center_hover_bg))
                                        })
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(move |this, _ev, _window, cx| {
                                                cx.stop_propagation();
                                                if let Ok(mut ah) = this.ctx.active_host.write() {
                                                    *ah = host_spec.id.clone();
                                                }
                                                if let Ok(mut reg) = this.ctx.terminals.write() {
                                                    reg.register_host_spec(host_spec.clone());
                                                    let req = SpawnTerminalRequest {
                                                        host: host_spec.id.clone(),
                                                        title: Some(host_spec.alias.clone()),
                                                        ..Default::default()
                                                    };
                                                    let _ = reg.spawn(req);
                                                }
                                                if let Ok(mut layout) = this.ctx.layout.write() {
                                                    layout.active_memory_mut().bottom_open = true;
                                                }
                                                this.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
                                                this.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                                                cx.notify();
                                            }),
                                        )
                                        .child(codicon(
                                            icon::TERMINAL,
                                            13.0,
                                            hsla_color(theme.text_muted),
                                        )),
                                ),
                        ),
                );
            }
        }

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(controls_row)
            .child(scroll)
    }
}
