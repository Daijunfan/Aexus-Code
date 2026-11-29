//! Left dual-mode Sidebar (IDE File Tree + Sessions Switcher / ADE Workspaces + Cloud Hosts).

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use aexus_contract::{
    CenterViewKind, FileEntry, GitFileStatus, SessionSummary, WorkbenchMode, WorkspaceId,
};
use aexus_design::{OsIconKind, Radii, Spacing, ThemeTokens, TypeScale};
use aexus_fs::{WorktreeManager, list_directory_with_git};
use aexus_terminal::SpawnTerminalRequest;
use gpui::prelude::*;
use gpui::{Context, FocusHandle, Focusable, MouseButton, SharedString, Window, div, px};

use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{rgba_color, ui_font};

#[derive(Clone, Debug)]
struct TreeRow {
    entry: FileEntry,
    depth: usize,
    expanded: bool,
}

pub struct SidebarView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    expanded_dirs: HashSet<String>,
    dir_cache: HashMap<String, Vec<FileEntry>>,
    cached_workspace_root: Option<String>,
    cached_sessions: Vec<SessionSummary>,
    cached_worktrees_count: usize,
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
            expanded_dirs: HashSet::new(),
            dir_cache: HashMap::new(),
            cached_workspace_root: None,
            cached_sessions: Vec::new(),
            cached_worktrees_count: 0,
        };
        view.refresh_tree();
        view.refresh_sessions_async(cx);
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

    pub fn refresh_sessions_async(&self, cx: &mut Context<Self>) {
        let sessions = self.ctx.sessions.clone();
        let tokio = self.ctx.tokio.clone();
        cx.spawn(async move |this, cx| {
            let list = tokio.spawn(async move { sessions.list(None, None).await }).await;
            if let Ok(list) = list {
                let _ = this.update(cx, |view, cx| {
                    view.cached_sessions = list;
                    cx.notify();
                });
            }
        })
        .detach();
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
        self.ctx.notify_ui(UiRefreshEvent::WorkspaceChanged);
        cx.notify();
    }
}

fn git_badge(status: GitFileStatus, theme: &ThemeTokens) -> (&'static str, gpui::Rgba) {
    match status {
        GitFileStatus::Modified => ("M", rgba_color(theme.warn)),
        GitFileStatus::Added => ("A", rgba_color(theme.success)),
        GitFileStatus::Deleted => ("D", rgba_color(theme.danger)),
        GitFileStatus::Renamed => ("R", rgba_color(theme.info)),
        GitFileStatus::Untracked => ("?", rgba_color(theme.success)),
        GitFileStatus::Conflicted => ("!", rgba_color(theme.danger)),
        GitFileStatus::Ignored => ("·", rgba_color(theme.text_muted)),
    }
}

impl Render for SidebarView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let mode = self
            .ctx
            .layout
            .read()
            .map(|l| l.mode)
            .unwrap_or(WorkbenchMode::Ide);

        let content = match mode {
            WorkbenchMode::Ide => self.render_ide_sidebar(&theme, cx).into_any_element(),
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
    fn render_ide_sidebar(&self, theme: &ThemeTokens, cx: &mut Context<Self>) -> impl IntoElement {
        let ws_name = self
            .ctx
            .current_workspace()
            .map(|w| w.name)
            .unwrap_or_else(|| "Workspace".to_owned());
        let root_path = self.cached_workspace_root.clone().unwrap_or_default();
        let rows = self.flatten_tree();

        // Top Explorer header
        let header = div()
            .flex()
            .items_center()
            .justify_between()
            .px(px(10.0))
            .py(px(7.0))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .child(
                div()
                    .text_size(px(TypeScale::TEXT_2XS))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(rgba_color(theme.text_muted))
                    .child(SharedString::from(format!("EXPLORER · {}", ws_name.to_uppercase()))),
            )
            .child(
                div()
                    .id("sidebar-refresh-tree")
                    .cursor_pointer()
                    .px(px(5.0))
                    .py(px(1.0))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.hover_bg)))
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(rgba_color(theme.text_muted))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.refresh_tree();
                            this.refresh_sessions_async(cx);
                            cx.notify();
                        }),
                    )
                    .child("↻"),
            );

        // File tree list
        let mut tree = div()
            .id("sidebar-file-tree")
            .flex_1()
            .overflow_y_scroll()
            .py(px(4.0))
            .flex()
            .flex_col();

        if rows.is_empty() {
            tree = tree.child(
                div()
                    .px(px(12.0))
                    .py(px(10.0))
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No files indexed in active workspace."),
            );
        } else {
            for (idx, row) in rows.into_iter().enumerate() {
                let indent = 8.0 + (row.depth as f32) * 14.0;
                let rel_path = row.entry.path.clone();
                let name = row.entry.name.clone();
                let is_dir = row.entry.is_dir;
                let full_path = PathBuf::from(&root_path).join(&rel_path);
                let full_path_str = full_path.to_string_lossy().into_owned();
                let icon = if is_dir {
                    if row.expanded { "▾" } else { "▸" }
                } else {
                    "·"
                };

                let mut item = div()
                    .id(SharedString::from(format!("tree-row-{idx}")))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .justify_between()
                    .h(px(24.0))
                    .pl(px(indent))
                    .pr(px(6.0))
                    .hover(|s| s.bg(rgba_color(theme.hover_bg)))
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
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .overflow_hidden()
                            .child(
                                div()
                                    .w(px(10.0))
                                    .text_size(px(TypeScale::TEXT_2XS))
                                    .text_color(rgba_color(theme.text_muted))
                                    .child(icon),
                            )
                            .child(
                                div()
                                    .text_size(px(TypeScale::TEXT_XS))
                                    .text_color(if is_dir {
                                        rgba_color(theme.text_strong)
                                    } else {
                                        rgba_color(theme.text_primary)
                                    })
                                    .child(SharedString::from(name.clone())),
                            ),
                    );

                let mut right_meta = div().flex().items_center().gap(px(4.0));
                if let Some(gs) = row.entry.git_status {
                    let (ch, col) = git_badge(gs, theme);
                    right_meta = right_meta.child(
                        div()
                            .text_size(px(TypeScale::TEXT_2XS))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(col)
                            .child(ch),
                    );
                }

                if !is_dir {
                    let chip_path = full_path_str.clone();
                    let chip_label = name.clone();
                    right_meta = right_meta.child(
                        div()
                            .id(SharedString::from(format!("tree-chip-{idx}")))
                            .cursor_pointer()
                            .px(px(4.0))
                            .py(px(1.0))
                            .rounded(px(Radii::XS))
                            .bg(rgba_color(theme.surface_sunken))
                            .hover(|s| s.bg(rgba_color(theme.surface_2)))
                            .text_size(px(TypeScale::TEXT_2XS))
                            .text_color(rgba_color(theme.accent))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _ev, _window, cx| {
                                    cx.stop_propagation();
                                    this.ctx.attach_path_to_active_session(
                                        chip_path.clone(),
                                        chip_label.clone(),
                                    );
                                }),
                            )
                            .child("+Chip"),
                    );
                }

                item = item.child(right_meta);
                tree = tree.child(item);
            }
        }

        // Compact IDE Sessions quick switcher at bottom
        let mut sessions_box = div()
            .flex()
            .flex_col()
            .border_t_1()
            .border_color(rgba_color(theme.border_subtle))
            .bg(rgba_color(theme.surface_1))
            .max_h(px(170.0))
            .child(
                div()
                    .px(px(10.0))
                    .py(px(5.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_2XS))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_muted))
                            .child("IDE SESSIONS"),
                    )
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_2XS))
                            .text_color(rgba_color(theme.text_muted))
                            .child(SharedString::from(self.cached_sessions.len().to_string())),
                    ),
            );

        let mut sess_list = div()
            .id("sidebar-sessions-scroll")
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .pb(px(4.0));

        if self.cached_sessions.is_empty() {
            sess_list = sess_list.child(
                div()
                    .px(px(10.0))
                    .py(px(4.0))
                    .text_size(px(TypeScale::TEXT_2XS))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No active AI sessions"),
            );
        } else {
            for (idx, sess) in self.cached_sessions.iter().take(6).enumerate() {
                let engine_name = sess.engine.display_name();
                let title = sess.title.clone();
                sess_list = sess_list.child(
                    div()
                        .id(SharedString::from(format!("sidebar-sess-{idx}")))
                        .cursor_pointer()
                        .px(px(10.0))
                        .py(px(4.0))
                        .hover(|s| s.bg(rgba_color(theme.hover_bg)))
                        .flex()
                        .items_center()
                        .justify_between()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _ev, _window, cx| {
                                if let Ok(mut layout) = this.ctx.layout.write() {
                                    layout.active_memory_mut().right_open = true;
                                }
                                this.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                                this.ctx.notify_ui(UiRefreshEvent::SessionChanged);
                                cx.notify();
                            }),
                        )
                        .child(
                            div()
                                .text_size(px(TypeScale::TEXT_XS))
                                .text_color(rgba_color(theme.text_primary))
                                .overflow_hidden()
                                .child(SharedString::from(title)),
                        )
                        .child(
                            div()
                                .px(px(5.0))
                                .rounded(px(Radii::PILL))
                                .bg(rgba_color(theme.surface_2))
                                .text_size(px(TypeScale::TEXT_2XS))
                                .text_color(rgba_color(theme.accent))
                                .child(engine_name),
                        ),
                );
            }
        }
        sessions_box = sessions_box.child(sess_list);

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(header)
            .child(tree)
            .child(sessions_box)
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
        let appearance = theme.appearance;

        // ADE top action bar
        let action_bar = div()
            .flex()
            .items_center()
            .justify_between()
            .px(px(8.0))
            .py(px(6.0))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .child(
                div()
                    .text_size(px(TypeScale::TEXT_2XS))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(rgba_color(theme.accent))
                    .child("ADE WORKSPACE DECK"),
            )
            .child(
                div()
                    .id("ade-open-cloud-studio")
                    .cursor_pointer()
                    .px(px(6.0))
                    .py(px(2.0))
                    .rounded(px(Radii::SM))
                    .bg(rgba_color(theme.cloud_pill_bg))
                    .border_1()
                    .border_color(rgba_color(theme.cloud_pill_border))
                    .text_size(px(TypeScale::TEXT_2XS))
                    .text_color(rgba_color(theme.cloud_pill_fg))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.ctx.set_center_view(CenterViewKind::CloudHosts);
                            this.ctx.notify_ui(UiRefreshEvent::OpenCloudHostsView);
                            cx.notify();
                        }),
                    )
                    .child("Studio"),
            );

        let mut scroll = div()
            .id("ade-sidebar-scroll")
            .flex_1()
            .overflow_y_scroll()
            .p(px(Spacing::MD))
            .flex()
            .flex_col()
            .gap(px(Spacing::LG));

        // Project Workspaces section
        let mut ws_section = div().flex().flex_col().gap(px(4.0)).child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .px(px(4.0))
                .child(
                    div()
                        .text_size(px(TypeScale::TEXT_2XS))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(rgba_color(theme.text_muted))
                        .child("PROJECT WORKSPACES"),
                )
                .child(
                    div()
                        .text_size(px(TypeScale::TEXT_2XS))
                        .text_color(rgba_color(theme.text_muted))
                        .child(SharedString::from(format!(
                            "{} · {} wt",
                            workspaces.len(),
                            self.cached_worktrees_count
                        ))),
                ),
        );

        if workspaces.is_empty() {
            ws_section = ws_section.child(
                div()
                    .px(px(8.0))
                    .py(px(6.0))
                    .rounded(px(Radii::MD))
                    .bg(rgba_color(theme.surface_1))
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No workspaces registered."),
            );
        } else {
            for (idx, ws) in workspaces.iter().enumerate() {
                let is_active = active_ws_id.as_ref() == Some(&ws.id) || ws.active;
                let ws_id = ws.id.clone();
                let os_icon = if ws.root.is_local() {
                    OsIconKind::resolve(std::env::consts::OS, None).descriptor()
                } else {
                    OsIconKind::Linux.descriptor()
                };
                ws_section = ws_section.child(
                    div()
                        .id(SharedString::from(format!("ade-ws-{idx}")))
                        .cursor_pointer()
                        .px(px(8.0))
                        .py(px(6.0))
                        .rounded(px(Radii::MD))
                        .bg(if is_active {
                            rgba_color(theme.selection_bg)
                        } else {
                            rgba_color(theme.surface_1)
                        })
                        .border_1()
                        .border_color(if is_active {
                            rgba_color(theme.accent)
                        } else {
                            rgba_color(theme.border_subtle)
                        })
                        .flex()
                        .items_center()
                        .justify_between()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _window, cx| {
                                this.select_workspace(ws_id.clone(), cx);
                            }),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .overflow_hidden()
                                .child(
                                    div()
                                        .px(px(4.0))
                                        .py(px(1.0))
                                        .rounded(px(Radii::XS))
                                        .bg(rgba_color(os_icon.badge_bg(appearance)))
                                        .text_size(px(TypeScale::TEXT_2XS))
                                        .text_color(rgba_color(os_icon.brand_color(appearance)))
                                        .child(os_icon.short_badge),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .overflow_hidden()
                                        .child(
                                            div()
                                                .text_size(px(TypeScale::TEXT_XS))
                                                .font_weight(gpui::FontWeight::MEDIUM)
                                                .text_color(rgba_color(theme.text_strong))
                                                .child(SharedString::from(ws.name.clone())),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(TypeScale::TEXT_2XS))
                                                .text_color(rgba_color(theme.text_muted))
                                                .child(SharedString::from(ws.root.path.clone())),
                                        ),
                                ),
                        ),
                );
            }
        }

        // Cloud Hosts section
        let mut hosts_section = div().flex().flex_col().gap(px(4.0)).child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .px(px(4.0))
                .child(
                    div()
                        .text_size(px(TypeScale::TEXT_2XS))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(rgba_color(theme.text_muted))
                        .child("CLOUD HOSTS"),
                )
                .child(
                    div()
                        .text_size(px(TypeScale::TEXT_2XS))
                        .text_color(rgba_color(theme.cloud_pill_fg))
                        .child(SharedString::from(hosts.len().to_string())),
                ),
        );

        if hosts.is_empty() {
            hosts_section = hosts_section.child(
                div()
                    .px(px(8.0))
                    .py(px(6.0))
                    .rounded(px(Radii::MD))
                    .bg(rgba_color(theme.surface_1))
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No cloud hosts configured."),
            );
        } else {
            for (idx, host) in hosts.iter().enumerate() {
                let os_desc = OsIconKind::resolve(host.os.as_str(), None).descriptor();
                let host_id = host.id.clone();
                let host_spec = host.clone();
                let display_name = if host.name.is_empty() {
                    host.alias.clone()
                } else {
                    host.name.clone()
                };
                let subtitle = match &host.user {
                    Some(u) => format!("{u}@{}", host.hostname),
                    None => host.hostname.clone(),
                };
                hosts_section = hosts_section.child(
                    div()
                        .id(SharedString::from(format!("ade-host-{idx}")))
                        .cursor_pointer()
                        .px(px(8.0))
                        .py(px(6.0))
                        .rounded(px(Radii::MD))
                        .bg(rgba_color(theme.surface_1))
                        .border_1()
                        .border_color(rgba_color(theme.border_subtle))
                        .hover(|s| s.border_color(rgba_color(theme.accent)))
                        .flex()
                        .items_center()
                        .justify_between()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _window, cx| {
                                if let Ok(mut ah) = this.ctx.active_host.write() {
                                    *ah = host_id.clone();
                                }
                                this.ctx.set_center_view(CenterViewKind::CloudHosts);
                                this.ctx.notify_ui(UiRefreshEvent::OpenCloudHostsView);
                                cx.notify();
                            }),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .overflow_hidden()
                                .child(
                                    div()
                                        .px(px(4.0))
                                        .py(px(1.0))
                                        .rounded(px(Radii::XS))
                                        .bg(rgba_color(os_desc.badge_bg(appearance)))
                                        .border_1()
                                        .border_color(rgba_color(os_desc.badge_border(appearance)))
                                        .text_size(px(TypeScale::TEXT_2XS))
                                        .text_color(rgba_color(os_desc.brand_color(appearance)))
                                        .child(os_desc.short_badge),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .overflow_hidden()
                                        .child(
                                            div()
                                                .text_size(px(TypeScale::TEXT_XS))
                                                .font_weight(gpui::FontWeight::MEDIUM)
                                                .text_color(rgba_color(theme.text_strong))
                                                .child(SharedString::from(display_name)),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(TypeScale::TEXT_2XS))
                                                .text_color(rgba_color(theme.text_muted))
                                                .child(SharedString::from(subtitle)),
                                        ),
                                ),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("ade-host-ssh-{idx}")))
                                .cursor_pointer()
                                .px(px(5.0))
                                .py(px(2.0))
                                .rounded(px(Radii::XS))
                                .bg(rgba_color(theme.surface_2))
                                .text_size(px(TypeScale::TEXT_2XS))
                                .text_color(rgba_color(theme.accent))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _ev, _window, cx| {
                                        cx.stop_propagation();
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
                                .child("SSH"),
                        ),
                );
            }
        }

        scroll = scroll.child(ws_section).child(hosts_section);

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(action_bar)
            .child(scroll)
    }
}
