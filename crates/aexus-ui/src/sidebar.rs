//! Left Primary Side Bar (`260px` default, `sideBar.background`).
//!
//! - **IDE Mode**: Switches cleanly by `ctx.active_activity`:
//!   - `Explorer`: 35px borderless `EXPLORER` header + 22px collapsible workspace section +
//!     dense 22px file tree rows with Codicon SVGs & Git status badges.
//!   - `Search`: 35px `SEARCH` header + real interactive query input (`aexus_fs::search_workspace_async`)
//!     + dense 22px match rows that open matching files.
//!   - `SourceControl`: 35px `SOURCE CONTROL` header + 22px `CHANGES` section with count badge
//!     + 22px changed file rows from `aexus_review::collect_git_diff`.
//! - **ADE Mode (`WORKSPACES` Deck)**:
//!   - 35px `WORKSPACES` header, compact 26px flat workspace rows, and `CLOUD HOSTS` section
//!     with 26px flat host rows using OS silhouette SVGs.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use aexus_contract::{
    DiffScope, FileEntry, GitFileStatus, OsKind, SearchMatch, WorkbenchMode, WorkspaceId,
};
use aexus_design::geometry::{PANEL_HEADER_HEIGHT_PX, TREE_ROW_HEIGHT_PX};
use aexus_design::{ColorRgba, Radii, ThemeTokens};
use aexus_fs::{WorktreeManager, list_directory_with_git, search_workspace_async};
use aexus_review::{FileChangeKind, FileDiff, collect_git_diff};
use aexus_terminal::SpawnTerminalRequest;
use gpui::prelude::*;
use gpui::{
    Context, FocusHandle, Focusable, KeyDownEvent, MouseButton, SharedString, Window, div, px,
};

use crate::assets::{codicon, icon};
use crate::context::{IdeActivityView, UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, rgba_color, ui_font};

#[derive(Clone, Debug)]
struct TreeRow {
    entry: FileEntry,
    depth: usize,
    expanded: bool,
}

pub struct SidebarView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    search_focus_handle: FocusHandle,
    workspace_section_expanded: bool,
    changes_section_expanded: bool,
    expanded_dirs: HashSet<String>,
    dir_cache: HashMap<String, Vec<FileEntry>>,
    cached_workspace_root: Option<String>,
    cached_worktrees_count: usize,
    search_query: String,
    search_results: Vec<SearchMatch>,
    search_generation: u64,
    scm_diffs: Vec<FileDiff>,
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
            workspace_section_expanded: true,
            changes_section_expanded: true,
            expanded_dirs: HashSet::new(),
            dir_cache: HashMap::new(),
            cached_workspace_root: None,
            cached_worktrees_count: 0,
            search_query: String::new(),
            search_results: Vec::new(),
            search_generation: 0,
            scm_diffs: Vec::new(),
        };
        view.refresh_tree();
        view.refresh_scm();
        view
    }

    /// Re-scans the active workspace root directory and refreshes cached worktree count.
    pub fn refresh_tree(&mut self) {
        let Some(ws) = self.ctx.current_workspace() else {
            self.dir_cache.clear();
            self.cached_workspace_root = None;
            self.cached_worktrees_count = 0;
            return;
        };
        let root_str = ws.root.path.clone();
        if self.cached_workspace_root.as_deref() != Some(root_str.as_str()) {
            self.expanded_dirs.clear();
            self.dir_cache.clear();
            self.cached_workspace_root = Some(root_str.clone());
        }
        if ws.root.is_local() {
            if let Ok(entries) = list_directory_with_git(&root_str, None, 1, true) {
                self.dir_cache.insert(String::new(), entries);
            }
            let expanded: Vec<String> = self.expanded_dirs.iter().cloned().collect();
            for rel in expanded {
                if let Ok(entries) = list_directory_with_git(&root_str, Some(&rel), 1, true) {
                    self.dir_cache.insert(rel, entries);
                }
            }
            self.cached_worktrees_count = WorktreeManager::new(&root_str)
                .list_worktrees()
                .map(|v| v.len())
                .unwrap_or(0);
        }
    }

    /// Refreshes the cached Source Control changed files list via `aexus_review::collect_git_diff`.
    pub fn refresh_scm(&mut self) {
        let Some(ws) = self.ctx.current_workspace() else {
            self.scm_diffs.clear();
            return;
        };
        if ws.root.is_local() {
            self.scm_diffs = collect_git_diff(&ws.root.path, DiffScope::All).unwrap_or_default();
        } else {
            self.scm_diffs.clear();
        }
    }

    fn collapse_all_dirs(&mut self, cx: &mut Context<Self>) {
        self.expanded_dirs.clear();
        cx.notify();
    }

    fn toggle_dir(&mut self, rel_path: &str, cx: &mut Context<Self>) {
        if self.expanded_dirs.contains(rel_path) {
            self.expanded_dirs.remove(rel_path);
        } else {
            self.expanded_dirs.insert(rel_path.to_owned());
            if let Some(root) = &self.cached_workspace_root
                && let Ok(entries) = list_directory_with_git(root, Some(rel_path), 1, true)
            {
                self.dir_cache.insert(rel_path.to_owned(), entries);
            }
        }
        cx.notify();
    }

    fn flatten_tree(&self) -> Vec<TreeRow> {
        let mut out = Vec::new();
        self.collect_rows("", 0, &mut out);
        out
    }

    fn collect_rows(&self, rel_dir: &str, depth: usize, out: &mut Vec<TreeRow>) {
        let Some(entries) = self.dir_cache.get(rel_dir) else {
            return;
        };
        for entry in entries {
            let expanded = entry.is_dir && self.expanded_dirs.contains(&entry.path);
            out.push(TreeRow {
                entry: entry.clone(),
                depth,
                expanded,
            });
            if expanded {
                self.collect_rows(&entry.path, depth + 1, out);
            }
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

    fn trigger_search(&mut self, cx: &mut Context<Self>) {
        self.search_generation = self.search_generation.wrapping_add(1);
        let search_gen = self.search_generation;
        let query = self.search_query.trim().to_owned();
        if query.is_empty() {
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
        let root = PathBuf::from(&ws.root.path);
        let tokio = self.ctx.tokio.clone();
        cx.spawn(async move |this, cx| {
            let res = tokio
                .spawn(async move { search_workspace_async(root, query, false, 100).await })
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
        match key {
            "backspace" => {
                self.search_query.pop();
                self.trigger_search(cx);
            }
            "escape" => {
                self.search_query.clear();
                self.search_results.clear();
                cx.notify();
            }
            "enter" => {
                self.trigger_search(cx);
            }
            _ => {
                if !ev.keystroke.modifiers.platform
                    && !ev.keystroke.modifiers.control
                    && let Some(ch) = &ev.keystroke.key_char
                    && !ch.chars().any(char::is_control)
                {
                    self.search_query.push_str(ch);
                    self.trigger_search(cx);
                }
            }
        }
    }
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

fn os_icon_path(os: OsKind) -> &'static str {
    match os {
        OsKind::MacOs => icon::OS_MACOS,
        OsKind::Windows => icon::OS_WINDOWS,
        OsKind::Linux | OsKind::Ubuntu | OsKind::Debian | OsKind::Kali | OsKind::Unknown => {
            icon::OS_LINUX
        }
    }
}

fn file_icon_path(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".rs")
        || lower.ends_with(".ts")
        || lower.ends_with(".tsx")
        || lower.ends_with(".js")
        || lower.ends_with(".jsx")
        || lower.ends_with(".py")
        || lower.ends_with(".go")
        || lower.ends_with(".c")
        || lower.ends_with(".cpp")
        || lower.ends_with(".h")
        || lower.ends_with(".java")
        || lower.ends_with(".json")
        || lower.ends_with(".toml")
        || lower.ends_with(".yaml")
        || lower.ends_with(".yml")
        || lower.ends_with(".sh")
        || lower.ends_with(".css")
        || lower.ends_with(".html")
    {
        icon::FILE_CODE
    } else {
        icon::FILE
    }
}

impl Render for SidebarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let mode = self
            .ctx
            .layout
            .read()
            .map(|l| l.mode)
            .unwrap_or(WorkbenchMode::Ide);

        let content = match mode {
            WorkbenchMode::Ide => {
                let activity = self
                    .ctx
                    .active_activity
                    .read()
                    .map(|a| *a)
                    .unwrap_or(IdeActivityView::Explorer);
                match activity {
                    IdeActivityView::Explorer => {
                        self.render_explorer(&theme, cx).into_any_element()
                    }
                    IdeActivityView::Search => {
                        self.render_search(&theme, window, cx).into_any_element()
                    }
                    IdeActivityView::SourceControl => {
                        self.render_source_control(&theme, cx).into_any_element()
                    }
                }
            }
            WorkbenchMode::Ade => self.render_ade_sidebar(&theme, cx).into_any_element(),
        };

        div()
            .id("aexus-left-sidebar")
            .track_focus(&self.focus_handle)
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
    fn render_explorer(&self, theme: &ThemeTokens, cx: &mut Context<Self>) -> impl IntoElement {
        let ws_name = self
            .ctx
            .current_workspace()
            .map(|w| w.name)
            .unwrap_or_else(|| "Workspace".to_owned());
        let root_path = self.cached_workspace_root.clone().unwrap_or_default();
        let active_doc_path = self.ctx.docs.active_document().and_then(|id| {
            self.ctx
                .docs
                .list_tabs()
                .into_iter()
                .find(|t| t.document_id == id)
                .map(|t| t.resource.path)
        });
        let rows = if self.workspace_section_expanded {
            self.flatten_tree()
        } else {
            Vec::new()
        };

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
            );

        // 2. Collapsible 22px bold uppercase workspace section header
        let section_header = div()
            .id("explorer-workspace-section")
            .cursor_pointer()
            .w_full()
            .h(px(TREE_ROW_HEIGHT_PX))
            .flex_shrink_0()
            .pl(px(4.0))
            .pr(px(6.0))
            .flex()
            .items_center()
            .justify_between()
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, _window, cx| {
                    this.workspace_section_expanded = !this.workspace_section_expanded;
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
                        if self.workspace_section_expanded {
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
                            .child(SharedString::from(ws_name.to_uppercase())),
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
                            .id("sidebar-refresh-tree")
                            .cursor_pointer()
                            .w(px(20.0))
                            .h(px(20.0))
                            .rounded(px(3.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    cx.stop_propagation();
                                    this.refresh_tree();
                                    this.refresh_scm();
                                    cx.notify();
                                }),
                            )
                            .child(codicon(icon::REFRESH, 14.0, hsla_color(theme.text_muted))),
                    )
                    .child(
                        div()
                            .id("sidebar-collapse-all")
                            .cursor_pointer()
                            .w(px(20.0))
                            .h(px(20.0))
                            .rounded(px(3.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    cx.stop_propagation();
                                    this.collapse_all_dirs(cx);
                                }),
                            )
                            .child(codicon(
                                icon::COLLAPSE_ALL,
                                14.0,
                                hsla_color(theme.text_muted),
                            )),
                    ),
            );

        // 3. Dense 22px file tree rows
        let mut tree = div()
            .id("sidebar-file-tree")
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col();

        if self.workspace_section_expanded && rows.is_empty() {
            tree = tree.child(
                div()
                    .px(px(20.0))
                    .py(px(8.0))
                    .text_size(px(12.0))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No files in workspace."),
            );
        } else {
            for (idx, row) in rows.into_iter().enumerate() {
                let indent = 8.0 + (row.depth as f32) * 16.0;
                let rel_path = row.entry.path.clone();
                let name = row.entry.name.clone();
                let is_dir = row.entry.is_dir;
                let full_path = PathBuf::from(&root_path).join(&rel_path);
                let full_path_str = full_path.to_string_lossy().into_owned();
                let is_selected = !is_dir
                    && active_doc_path.as_deref() == Some(full_path_str.as_str());

                let text_color = if is_selected {
                    rgba_color(theme.list_active_selection_fg)
                } else {
                    rgba_color(theme.text_primary)
                };
                let icon_color = if is_selected {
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
                            16.0,
                            icon_color,
                        ))
                        .child(codicon(
                            if row.expanded {
                                icon::FOLDER_OPENED
                            } else {
                                icon::FOLDER
                            },
                            16.0,
                            icon_color,
                        ));
                } else {
                    left_group = left_group
                        .child(div().w(px(16.0)).flex_shrink_0())
                        .child(codicon(file_icon_path(&name), 16.0, icon_color));
                }

                left_group = left_group.child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .text_size(px(13.0))
                        .text_color(text_color)
                        .overflow_hidden()
                        .child(SharedString::from(name)),
                );

                let mut item = div()
                    .id(SharedString::from(format!("tree-row-{idx}")))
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
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _window, cx| {
                            if is_dir {
                                this.toggle_dir(&rel_path, cx);
                            } else {
                                let _ = this.ctx.open_file(&full_path);
                                cx.notify();
                            }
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
            }
        }

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(part_header)
            .child(section_header)
            .child(tree)
    }

    fn render_search(
        &self,
        theme: &ThemeTokens,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let search_focused = self.search_focus_handle.is_focused(window);
        let root_path = self.cached_workspace_root.clone().unwrap_or_default();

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

        let query_text = if self.search_query.is_empty() {
            "Search".to_owned()
        } else {
            self.search_query.clone()
        };

        let search_input = div()
            .id("sidebar-search-input")
            .track_focus(&self.search_focus_handle)
            .on_key_down(cx.listener(Self::handle_search_key_down))
            .cursor_text()
            .mx(px(12.0))
            .mb(px(8.0))
            .h(px(26.0))
            .px(px(8.0))
            .rounded(px(2.0))
            .bg(rgba_color(theme.input_bg))
            .border_1()
            .border_color(if search_focused {
                rgba_color(theme.border_focus)
            } else {
                rgba_color(theme.input_border)
            })
            .flex()
            .items_center()
            .gap(px(6.0))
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
                    .text_size(px(13.0))
                    .text_color(if self.search_query.is_empty() {
                        rgba_color(theme.input_placeholder)
                    } else {
                        rgba_color(theme.text_primary)
                    })
                    .overflow_hidden()
                    .child(SharedString::from(query_text)),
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
            results_list = results_list.child(
                div()
                    .px(px(14.0))
                    .pb(px(4.0))
                    .text_size(px(11.0))
                    .text_color(rgba_color(theme.text_muted))
                    .child(SharedString::from(format!(
                        "{} results",
                        self.search_results.len()
                    ))),
            );

            for (idx, m) in self.search_results.iter().enumerate() {
                let path = PathBuf::from(&m.resource.path);
                let rel_label = m
                    .resource
                    .path
                    .strip_prefix(&root_path)
                    .map(|s| s.trim_start_matches('/'))
                    .unwrap_or(&m.resource.path)
                    .to_owned();
                let line_num = m.line;
                let snippet = m.line_text.trim().to_owned();

                results_list = results_list.child(
                    div()
                        .id(SharedString::from(format!("search-match-{idx}")))
                        .cursor_pointer()
                        .w_full()
                        .h(px(TREE_ROW_HEIGHT_PX))
                        .flex_shrink_0()
                        .px(px(12.0))
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _window, cx| {
                                let _ = this.ctx.open_file(&path);
                                cx.notify();
                            }),
                        )
                        .child(codicon(
                            icon::FILE_CODE,
                            14.0,
                            hsla_color(theme.text_muted),
                        ))
                        .child(
                            div()
                                .text_size(px(12.0))
                                .text_color(rgba_color(theme.text_primary))
                                .overflow_hidden()
                                .child(SharedString::from(format!("{rel_label}:{line_num}"))),
                        )
                        .child(
                            div()
                                .flex_1()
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
            .child(results_list)
    }

    fn render_source_control(
        &self,
        theme: &ThemeTokens,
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
                    .child(SharedString::from(self.scm_diffs.len().to_string())),
            );

        let mut list = div()
            .id("scm-changes-list")
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col();

        if self.changes_section_expanded {
            if self.scm_diffs.is_empty() {
                list = list.child(
                    div()
                        .px(px(20.0))
                        .py(px(8.0))
                        .text_size(px(12.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child("No pending changes."),
                );
            } else {
                for (idx, diff) in self.scm_diffs.iter().enumerate() {
                    let file_path = diff.resource.path.clone();
                    let file_name = file_path
                        .rsplit('/')
                        .next()
                        .unwrap_or(&file_path)
                        .to_owned();
                    let (badge, col) = diff_kind_badge(diff.change_kind, theme);

                    list = list.child(
                        div()
                            .id(SharedString::from(format!("scm-file-{idx}")))
                            .cursor_pointer()
                            .w_full()
                            .h(px(TREE_ROW_HEIGHT_PX))
                            .flex_shrink_0()
                            .pl(px(18.0))
                            .pr(px(8.0))
                            .flex()
                            .items_center()
                            .justify_between()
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
                                    .child(codicon(
                                        file_icon_path(&file_name),
                                        16.0,
                                        hsla_color(theme.text_muted),
                                    ))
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
                                    .pl(px(6.0))
                                    .text_size(px(11.0))
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(rgba_color(col))
                                    .child(badge),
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
            .child(changes_header)
            .child(list)
    }

    fn render_ade_sidebar(&self, theme: &ThemeTokens, cx: &mut Context<Self>) -> impl IntoElement {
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
        let hosts = self.ctx.remote.list_hosts();

        // 1. Borderless 35px WORKSPACES header
        let header = div()
            .w_full()
            .h(px(PANEL_HEADER_HEIGHT_PX))
            .flex_shrink_0()
            .pl(px(14.0))
            .pr(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(px(11.0))
                    .text_color(rgba_color(theme.text_primary))
                    .child("WORKSPACES"),
            )
            .child(
                div()
                    .id("ade-open-cloud-studio")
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
                            this.ctx.open_cloud_hosts_tab();
                            cx.notify();
                        }),
                    )
                    .child(codicon(icon::CLOUD, 15.0, hsla_color(theme.cloud_pill_fg))),
            );

        let mut scroll = div()
            .id("ade-sidebar-scroll")
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col();

        // 2. Flat 26px workspace rows
        if workspaces.is_empty() {
            scroll = scroll.child(
                div()
                    .px(px(14.0))
                    .py(px(6.0))
                    .text_size(px(12.0))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No workspaces open."),
            );
        } else {
            for (idx, ws) in workspaces.iter().enumerate() {
                let is_active = active_ws_id.as_ref() == Some(&ws.id) || ws.active;
                let ws_id = ws.id.clone();
                let is_remote = !ws.root.is_local();

                let mut row = div()
                    .id(SharedString::from(format!("ade-ws-{idx}")))
                    .cursor_pointer()
                    .w_full()
                    .h(px(26.0))
                    .flex_shrink_0()
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(6.0))
                    .bg(if is_active {
                        rgba_color(theme.list_active_selection_bg)
                    } else {
                        gpui::rgba(0x0000_0000)
                    })
                    .hover(|s| {
                        if is_active {
                            s.bg(rgba_color(theme.list_active_selection_bg))
                        } else {
                            s.bg(rgba_color(theme.list_hover_bg))
                        }
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _window, cx| {
                            this.select_workspace(ws_id.clone(), cx);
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
                                if is_active {
                                    icon::FOLDER_OPENED
                                } else {
                                    icon::FOLDER
                                },
                                15.0,
                                if is_active {
                                    hsla_color(theme.list_active_selection_fg)
                                } else {
                                    hsla_color(theme.text_muted)
                                },
                            ))
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .text_size(px(13.0))
                                    .font_weight(if is_active {
                                        gpui::FontWeight::SEMIBOLD
                                    } else {
                                        gpui::FontWeight::NORMAL
                                    })
                                    .text_color(if is_active {
                                        rgba_color(theme.list_active_selection_fg)
                                    } else {
                                        rgba_color(theme.text_primary)
                                    })
                                    .overflow_hidden()
                                    .child(SharedString::from(ws.name.clone())),
                            ),
                    );

                if is_remote {
                    row = row.child(
                        div()
                            .flex_shrink_0()
                            .h(px(16.0))
                            .px(px(5.0))
                            .rounded(px(Radii::PILL))
                            .bg(rgba_color(theme.cloud_pill_bg))
                            .border_1()
                            .border_color(rgba_color(theme.cloud_pill_border))
                            .flex()
                            .items_center()
                            .text_size(px(10.0))
                            .text_color(rgba_color(theme.cloud_pill_fg))
                            .child("cloud"),
                    );
                } else if is_active && self.cached_worktrees_count > 1 {
                    row = row.child(
                        div()
                            .flex_shrink_0()
                            .h(px(16.0))
                            .px(px(6.0))
                            .rounded(px(Radii::PILL))
                            .bg(rgba_color(theme.surface_2))
                            .flex()
                            .items_center()
                            .text_size(px(10.0))
                            .text_color(rgba_color(theme.accent))
                            .child(SharedString::from(format!(
                                "{} wt",
                                self.cached_worktrees_count
                            ))),
                    );
                }

                scroll = scroll.child(row);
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

        // 4. Compact 26px flat Cloud Host rows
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
                                .child(codicon(
                                    os_icon_path(host.os),
                                    15.0,
                                    hsla_color(theme.text_muted),
                                ))
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .text_size(px(13.0))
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
                                        .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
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
            .child(header)
            .child(scroll)
    }
}
